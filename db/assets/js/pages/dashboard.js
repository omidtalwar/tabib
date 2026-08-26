/**
 * Dashboard — "what needs my attention today?" Live (onSnapshot) over drugs,
 * sales and expenses: greeting + summary, KPI cards with day-over-day trend +
 * sparklines, a clickable alert strip, two charts, three lists, quick actions.
 * Every card/alert deep-links to the relevant page.
 */
import { watch, toDate } from "../repo.js";
import { el, money, fmtDate, fmtDateGreg, daysUntil, sparkline, barChart, loading, filterSelect, shamsiDate } from "../ui.js";
import { t } from "../i18n.js";

export default function render(outlet, ctx) {
  const pid = ctx.pharmacyId;
  const state = { drugs: null, sales: null, expenses: null, returns: null, payments: null };
  const go = (page) => { location.hash = `#/p/${pid}/${page}`; };

  // Period the summary/KPIs/charts are scoped to. Point-in-time figures (stock
  // value, cash drawer, expiry/low-stock alerts) ignore this — they're "right now".
  let period = "today";        // today | yesterday | week | month | lastMonth | year | custom
  let fromPick = null, toPick = null;

  const root = el("div", { class: "space-y-5" }, loading());
  outlet.append(root);

  /* ---------- helpers ---------- */
  const num = (x) => Number(x) || 0;
  const items = (s) => { try { return JSON.parse(s.itemsJson || "[]"); } catch { return []; } };
  const startOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const drugMap = () => Object.fromEntries((state.drugs || []).map((d) => [d.firestoreId || d.id, d]));

  function salesStats(list, dm) {
    let revenue = 0, profit = 0, cash = 0;
    for (const s of list) {
      revenue += num(s.total);
      if ((s.paymentMethod || "") === "cash") cash += num(s.total);
      // Gross profit = net sales (excl. tax) − cost of goods sold. We use
      // (total − tax), NOT the raw line subtotals, so any discount AND insurance
      // coverage are deducted from profit exactly as they are from revenue —
      // otherwise a discounted sale overstates profit.
      let cogs = 0;
      for (const it of items(s)) { const dr = dm[it.drugId]; cogs += (dr ? num(dr.unitPrice) : 0) * num(it.quantity); }
      profit += (num(s.total) - num(s.taxAmount)) - cogs;
    }
    return { revenue, profit, cash, count: list.length };
  }
  // Returns reverse revenue/profit/units — netted into every sales figure so
  // totals, profit and charts stay consistent after a refund.
  function returnStats(list, dm) {
    let revenue = 0, profit = 0, units = 0;
    for (const r of list) {
      revenue += num(r.total);
      for (const it of items(r)) { const q = num(it.quantity), rev = num(it.unitPrice) * q; units += q; const dr = dm[it.drugId]; profit += rev - (dr ? num(dr.unitPrice) : 0) * q; }
    }
    return { revenue, profit, units };
  }
  const pct = (now, prev) => (prev > 0 ? Math.round(((now - prev) / prev) * 100) : (now > 0 ? 100 : 0));

  // Selected period → { from, to }. `to` is "now" for the live presets so the
  // comparison window (prevRange) lines up like-for-like on time of day.
  function range() {
    const now = new Date();
    let from, to = now;
    if (period === "yesterday") {
      from = startOf(now); from.setDate(from.getDate() - 1);
      to = new Date(startOf(now).getTime() - 1); // 23:59:59.999 of yesterday
    }
    else if (period === "week") { from = startOf(now); from.setDate(from.getDate() - 6); }
    else if (period === "month") from = new Date(now.getFullYear(), now.getMonth(), 1);
    else if (period === "lastMonth") {
      from = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      to = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999); // last day of prev month
    }
    else if (period === "year") from = new Date(now.getFullYear(), 0, 1);
    else if (period === "custom") {
      const f = fromPick && fromPick.value(); const tv = toPick && toPick.value();
      from = f ? new Date(f) : startOf(now);
      to = tv ? new Date(new Date(tv).setHours(23, 59, 59, 999)) : to;
    } else from = startOf(now); // today
    return { from, to };
  }
  // The equivalent window immediately before `from`, so KPI trends read as
  // "vs previous day/week/month/range".
  function prevRange({ from, to }) {
    const shiftDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() - n); return x; };
    if (period === "today" || period === "yesterday") return { from: shiftDays(from, 1), to: shiftDays(to, 1) };
    if (period === "week") return { from: shiftDays(from, 7), to: shiftDays(to, 7) };
    if (period === "month" || period === "lastMonth") {
      return {
        from: new Date(from.getFullYear(), from.getMonth() - 1, 1),
        to: new Date(to.getFullYear(), to.getMonth() - 1, Math.min(to.getDate(), 28), to.getHours(), to.getMinutes(), to.getSeconds()),
      };
    }
    if (period === "year") {
      return {
        from: new Date(from.getFullYear() - 1, 0, 1),
        to: new Date(to.getFullYear() - 1, to.getMonth(), Math.min(to.getDate(), 28), to.getHours(), to.getMinutes(), to.getSeconds()),
      };
    }
    const span = to - from; // custom: shift back by its own length
    return { from: new Date(from.getTime() - span), to: new Date(from.getTime()) };
  }
  const within = (d, from, to) => d && d >= from && d <= to;

  // Period picker + custom Shamsi date range. Re-renders on change via draw().
  function controls() {
    const presets = [
      { value: "today", label: t("rep.presetToday") },
      { value: "yesterday", label: t("rep.presetYesterday") },
      { value: "week", label: t("rep.presetWeek") },
      { value: "month", label: t("rep.presetMonth") },
      { value: "lastMonth", label: t("rep.presetLastMonth") },
      { value: "year", label: t("rep.presetYear") },
      { value: "custom", label: t("rep.presetCustom") },
    ];
    const sel = filterSelect(presets, period, (v) => { period = v; draw(); }, t("dash.period"));
    const kids = [sel];
    if (period === "custom") {
      fromPick = shamsiDate(fromPick && fromPick.value());
      toPick = shamsiDate(toPick && toPick.value());
      kids.push(el("div", { class: "flex flex-wrap items-center gap-2" }, [
        el("span", { class: "text-xs text-soft" }, t("rep.from")), fromPick.node,
        el("span", { class: "text-xs text-soft" }, t("rep.to")), toPick.node,
        el("button", { class: "btn-ghost", onclick: () => draw() }, t("common.apply")),
      ]));
    }
    return el("div", { class: "flex flex-wrap items-center gap-2" }, kids);
  }

  function kpiCard({ label, value, change, goodWhenUp = true, spark, sparkColor, trendKey = "dash.vsYest", accent }) {
    const up = change > 0, flat = change === 0;
    const good = goodWhenUp ? up : !up;
    const arrow = flat ? "" : up ? "▲" : "▼";
    const trend = change == null ? null : el("span", {
      class: "inline-flex items-center gap-1 text-xs font-semibold " + (flat ? "text-soft" : good ? "text-ok" : "text-danger"),
    }, `${arrow} ${Math.abs(change)}% ${t(trendKey)}`);
    // A colored left accent stripe ties each KPI to the app's section palette.
    return el("div", { class: "kpi", style: accent ? `border-inline-start:4px solid ${accent}` : "" }, [
      el("span", { class: "kpi-label" }, label),
      el("div", { class: "flex items-end justify-between gap-2" }, [
        el("span", { class: "kpi-value" }, value),
        spark ? sparkline(spark, { color: sparkColor || "#0EA59B" }) : null,
      ]),
      trend,
    ]);
  }

  function alertPill(count, label, kind, page) {
    const dot = { red: "bg-danger", orange: "bg-warn", amber: "bg-warn", purple: "bg-[#7C5CFC]", green: "bg-ok" }[kind] || "bg-soft";
    const b = el("button", {
      class: "inline-flex items-center gap-2 rounded-full border border-line bg-white px-3 py-1.5 text-sm font-semibold text-ink transition hover:border-brand-400 hover:bg-brand-50",
      onclick: () => go(page),
    }, [
      el("span", { class: `h-2.5 w-2.5 flex-none rounded-full ${dot}` }),
      el("span", { class: "tabular-nums" }, String(count)),
      el("span", { class: "text-soft" }, label),
    ]);
    return b;
  }

  function listCard(title, rows, { empty, action } = {}) {
    return el("div", { class: "card" }, [
      el("div", { class: "mb-2 flex items-center justify-between" }, [
        el("p", { class: "font-semibold text-ink" }, title),
        action ? el("button", { class: "text-xs font-semibold text-brand-700 hover:text-brand-800", onclick: action.onClick }, action.label) : null,
      ]),
      rows && rows.length ? el("div", { class: "divide-y divide-line" }, rows) : el("p", { class: "py-6 text-center text-sm text-soft" }, empty || "Nothing yet."),
    ]);
  }
  const rowEl = (left, right, sub) => el("div", { class: "flex items-center justify-between gap-3 py-2" }, [
    el("div", { class: "min-w-0" }, [el("p", { class: "truncate text-sm font-medium text-ink" }, left), sub ? el("p", { class: "truncate text-xs text-soft" }, sub) : null]),
    el("span", { class: "flex-none text-sm font-semibold text-ink" }, right),
  ]);

  function quickBtn(label, page, path, color) {
    return el("button", { class: "btn-primary", style: `background:${color}`, onclick: () => go(page) }, [
      el("span", { html: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${path}</svg>` }), label,
    ]);
  }

  /* ---------- draw ---------- */
  function draw() {
    if (!state.drugs || !state.sales || !state.expenses || !state.returns || !state.payments) return;
    const dm = drugMap();
    const now = new Date();
    const today0 = startOf(now);

    // The selected reporting window and the one before it (for trend arrows).
    const cur = range();
    const prev = prevRange(cur);

    // Net returns out of revenue/profit so the numbers stay correct after refunds.
    const salesIn = (from, to) => state.sales.filter((s) => within(toDate(s.createdAt), from, to));
    const retIn = (from, to) => state.returns.filter((r) => within(toDate(r.date), from, to));
    const periodFigures = ({ from, to }) => {
      const s = salesStats(salesIn(from, to), dm);
      const r = returnStats(retIn(from, to), dm);
      return { revenue: s.revenue - r.revenue, profit: s.profit - r.profit, count: s.count };
    };
    const curF = periodFigures(cur);
    const prevF = periodFigures(prev);
    const curRevenue = curF.revenue, curProfit = curF.profit;
    const prevRevenue = prevF.revenue, prevProfit = prevF.profit;

    // Expenses for the period vs the previous one.
    const expSum = (pred) => state.expenses.filter((e) => e.isActive !== false && pred(e)).reduce((a, e) => a + num(e.amount), 0);
    const expInRange = (from, to) => expSum((e) => within(toDate(e.date), from, to));
    const expCur = expInRange(cur.from, cur.to);
    const expPrev = expInRange(prev.from, prev.to);

    // Cash drawer (net): all cash sales − all cash expenses
    const cashSalesAll = state.sales.reduce((a, s) => a + ((s.paymentMethod || "") === "cash" ? num(s.total) : 0), 0);
    const cashExpAll = state.expenses.filter((e) => e.isActive !== false && (e.paymentMethod || "") === "cash").reduce((a, e) => a + num(e.amount), 0);
    const cashDrawer = cashSalesAll - cashExpAll;

    // Stock value (cost) + alerts
    const active = state.drugs.filter((d) => d.isActive !== false);
    const stockValue = active.reduce((a, d) => a + num(d.stockQuantity) * num(d.unitPrice), 0);
    const low = active.filter((d) => num(d.stockQuantity) > 0 && num(d.stockQuantity) <= num(d.reorderThreshold));
    const out = active.filter((d) => num(d.stockQuantity) <= 0);
    const withDays = active.map((d) => ({ d, n: daysUntil(toDate(d.expiryDate)) })).filter((x) => x.n != null);
    const expiring = withDays.filter((x) => x.n >= 0 && x.n <= 30).sort((a, b) => a.n - b.n);
    const expired = withDays.filter((x) => x.n < 0);
    const expWeek = withDays.filter((x) => x.n >= 0 && x.n <= 7).length;
    const creditPaid = state.payments.reduce((a, p) => a + num(p.amount), 0);
    const creditOutstanding = state.sales.reduce((a, s) => a + ((s.paymentMethod || "") === "credit" ? num(s.total) : 0), 0) - creditPaid;

    // 7-day sparklines / trend chart
    const days7 = [], chart7 = [];
    for (let i = 6; i >= 0; i--) {
      const d0 = new Date(today0); d0.setDate(d0.getDate() - i);
      const d1 = new Date(d0); d1.setDate(d1.getDate() + 1);
      const dayS = state.sales.filter((s) => { const t = toDate(s.createdAt); return t && t >= d0 && t < d1; });
      const st = salesStats(dayS, dm);
      const dr = returnStats(state.returns.filter((r) => { const t = toDate(r.date); return t && t >= d0 && t < d1; }), dm);
      days7.push({ revenue: st.revenue - dr.revenue, profit: st.profit - dr.profit });
      chart7.push({ label: fmtDate(d0).slice(5), value: Math.round(st.revenue - dr.revenue) });
    }
    const expDays7 = [];
    for (let i = 6; i >= 0; i--) {
      const d0 = new Date(today0); d0.setDate(d0.getDate() - i);
      const d1 = new Date(d0); d1.setDate(d1.getDate() + 1);
      expDays7.push(expSum((e) => { const t = toDate(e.date); return t && t >= d0 && t < d1; }));
    }

    // Top products in the selected period, by qty.
    const prodQty = {};
    for (const s of salesIn(cur.from, cur.to)) for (const it of items(s)) prodQty[it.drugName || "—"] = (prodQty[it.drugName || "—"] || 0) + num(it.quantity);
    const topProducts = Object.entries(prodQty).sort((a, b) => b[1] - a[1]).slice(0, 6);

    // Sales chart across the selected period: daily buckets (capped ~31 bars).
    // A single-day period ("Today") has nothing to plot as one bar, so it falls
    // back to the last-7-days view for context.
    const singleDay = startOf(cur.from).getTime() === startOf(cur.to).getTime();
    let periodChart;
    if (singleDay) {
      periodChart = chart7;
    } else {
      const buckets = [];
      const b0 = startOf(cur.from);
      for (let d = new Date(b0); d <= cur.to && buckets.length < 31; d.setDate(d.getDate() + 1)) {
        const d0 = new Date(d), d1 = new Date(d0); d1.setDate(d1.getDate() + 1);
        const st = salesStats(state.sales.filter((s) => { const dt = toDate(s.createdAt); return dt && dt >= d0 && dt < d1; }), dm);
        const dr = returnStats(state.returns.filter((r) => { const dt = toDate(r.date); return dt && dt >= d0 && dt < d1; }), dm);
        buckets.push({ label: fmtDate(d0).slice(5), value: Math.round(st.revenue - dr.revenue) });
      }
      periodChart = buckets;
    }
    const chartTitle = singleDay ? t("dash.sales7") : t("dash.salesTrend");

    /* ----- build sections ----- */
    const name = (ctx.session.displayName || (ctx.session.email || "").split("@")[0] || "there").split(" ")[0];
    const greet = now.getHours() < 12 ? t("dash.greetMorning") : now.getHours() < 17 ? t("dash.greetAfternoon") : t("dash.greetEvening");
    const summaryBits = [];
    if (expWeek) summaryBits.push(t("dash.bitExpiring", { n: expWeek }));
    if (out.length) summaryBits.push(t("dash.bitOut", { n: out.length }));
    if (low.length) summaryBits.push(t("dash.bitLow", { n: low.length }));
    const summaryLine = summaryBits.length ? t("dash.youHave", { x: summaryBits.join(" · ") }) : t("dash.allHealthy");

    // Period labels: "today" keeps the familiar "Today's …"; other periods use
    // neutral labels + a date-range subtitle so the numbers read unambiguously.
    const isToday = period === "today";
    const rangeLabel = isToday ? t("dash.today") : `${fmtDate(cur.from)} — ${fmtDate(cur.to)}`;
    const lblSales = isToday ? t("dash.kpiSales") : t("dash.kpiSalesG");
    const lblProfit = isToday ? t("dash.kpiProfit") : t("dash.kpiProfitG");
    const lblExpenses = isToday ? t("dash.kpiExpenses") : t("dash.kpiExpensesG");
    const trendKey = isToday ? "dash.vsYest" : "dash.vsPrev";

    const greeting = el("div", { class: "flex flex-wrap items-start justify-between gap-3" }, [
      el("div", {}, [
        el("h1", { class: "text-xl font-bold text-ink" }, `${greet}, ${name[0].toUpperCase() + name.slice(1)}`),
        el("p", { class: "mt-0.5 text-sm text-soft" }, summaryLine),
      ]),
      el("div", { class: "flex flex-col items-end gap-1" }, [
        controls(),
        el("span", { class: "text-xs text-soft" }, rangeLabel),
      ]),
    ]);

    // Owners see financial figures (profit, cash, stock value, expenses);
    // cashiers (staff) see only their operational numbers.
    const isAdmin = ctx.session.role === "admin";
    const kpis = el("div", { class: "grid grid-cols-2 gap-3 lg:grid-cols-6" }, [
      kpiCard({ label: lblSales, value: money(curRevenue), change: pct(curRevenue, prevRevenue), trendKey, spark: days7.map((x) => x.revenue), sparkColor: "#0EA59B", accent: "#0EA59B" }),
      isAdmin ? kpiCard({ label: lblProfit, value: money(curProfit), change: pct(curProfit, prevProfit), trendKey, spark: days7.map((x) => x.profit), sparkColor: "#1F9D55", accent: "#1F9D55" }) : null,
      kpiCard({ label: t("dash.kpiInvoices"), value: String(curF.count), change: pct(curF.count, prevF.count), trendKey, accent: "#2F6FED" }),
      isAdmin ? kpiCard({ label: t("dash.kpiCash"), value: money(cashDrawer), accent: "#F0A92C" }) : null,
      isAdmin ? kpiCard({ label: t("dash.kpiStock"), value: money(stockValue), accent: "#7C5CFC" }) : null,
      isAdmin ? kpiCard({ label: lblExpenses, value: money(expCur), change: pct(expCur, expPrev), trendKey, goodWhenUp: false, spark: expDays7, sparkColor: "#E8554E", accent: "#E8554E" }) : null,
    ]);

    const alerts = el("div", { class: "flex flex-wrap items-center gap-2" }, [
      el("span", { class: "text-xs font-semibold uppercase tracking-wide text-soft" }, t("dash.needsAttention")),
      alertPill(expiring.length, t("dash.alertExpiring"), "orange", "inventory"),
      alertPill(low.length, t("dash.alertLow"), "amber", "inventory"),
      alertPill(out.length, t("dash.alertOut"), "red", "inventory"),
      alertPill(expired.length, t("dash.alertExpired"), "red", "inventory"),
      isAdmin && creditOutstanding > 0 ? alertPill(Math.round(creditOutstanding), t("dash.alertCredit"), "purple", "reports") : null,
    ]);

    const charts = el("div", { class: "grid gap-5 lg:grid-cols-2" }, [
      el("div", { class: "card" }, [el("p", { class: "mb-3 font-semibold text-ink" }, chartTitle), barChart(periodChart)]),
      el("div", { class: "card" }, [el("p", { class: "mb-3 font-semibold text-ink" }, isToday ? t("dash.topProducts") : t("dash.topProductsG")),
        topProducts.length ? barChart(topProducts.map(([l, v]) => ({ label: l.slice(0, 8), value: v })), { color: "#7C5CFC" }) : el("p", { class: "text-sm text-soft" }, t("dash.noSalesRange"))]),
    ]);

    const recent = [...state.sales].sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0)).slice(0, 6)
      .map((s) => rowEl(s.patientName || t("dash.walkIn"), money(s.total), `${s.receiptNumber || ""} · ${s.staffName || ""}`.replace(/^ · | · $/g, "")));
    const topList = topProducts.slice(0, 6).map(([n, q]) => rowEl(n, t("dash.sold", { n: q })));
    const expSoon = expiring.slice(0, 6).map((x) => rowEl(x.d.name || "—", `${x.n}d`, fmtDateGreg(toDate(x.d.expiryDate))));

    const lists = el("div", { class: "grid gap-5 lg:grid-cols-3" }, [
      listCard(t("dash.recentSales"), recent, { empty: t("dash.noSales"), action: { label: t("dash.viewAll"), onClick: () => go("sales") } }),
      listCard(isToday ? t("dash.topSelling") : t("dash.topSellingG"), topList, { empty: t("dash.noSalesRange") }),
      listCard(t("dash.expiringSoon"), expSoon, { empty: t("dash.nothingExpiring"), action: { label: t("nav.inventory"), onClick: () => go("inventory") } }),
    ]);

    const quick = el("div", { class: "card flex flex-wrap gap-2" }, [
      quickBtn(t("dash.quickNewSale"), "sales", '<path d="M12 5v14M5 12h14"/>', "#0EA59B"),
      quickBtn(t("dash.quickAddStock"), "drugs", '<path d="M3 7l9-4 9 4v10l-9 4-9-4z"/><path d="M3 7l9 4 9-4M12 11v10"/>', "#2F6FED"),
      isAdmin ? quickBtn(t("dash.quickAddExpense"), "expenses", '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/>', "#E8554E") : null,
      isAdmin ? quickBtn(t("dash.quickReports"), "reports", '<path d="M5 20V10M12 20V4M19 20v-7"/>', "#6C7B7A") : null,
    ].filter(Boolean));

    root.replaceChildren(...[greeting, kpis, alerts, isAdmin ? charts : null, lists, quick].filter(Boolean));
  }

  const offD = watch(pid, "drugs", { onData: (d) => { state.drugs = d; draw(); }, onError: () => { state.drugs = []; draw(); } });
  const offS = watch(pid, "sales", { onData: (d) => { state.sales = d; draw(); }, onError: () => { state.sales = []; draw(); } });
  const offE = watch(pid, "expenses", { onData: (d) => { state.expenses = d; draw(); }, onError: () => { state.expenses = []; draw(); } });
  const offR = watch(pid, "returns", { onData: (d) => { state.returns = d; draw(); }, onError: () => { state.returns = []; draw(); } });
  const offP = watch(pid, "customer_payments", { onData: (d) => { state.payments = d; draw(); }, onError: () => { state.payments = []; draw(); } });
  return () => { offD(); offS(); offE(); offR(); offP(); };
}
