/** Sales — history + POS (atomic, offline-capable sale via commitSale). */
import { watch, commitSale, commitReturn, update, create, uuid, toDate, commitLocal, readPharmacy, fefoAllocate, where, hasTimestampField } from "../repo.js";
import { el, table, searchInput, toolbar, money, fmtDate, badge, loading, toast, confirmDialog, formModal, printContent, iconButton, esc, withButtonLoading, periodPicker } from "../ui.js";
import { t } from "../i18n.js";

const PAYMENTS = ["cash", "card", "insurance", "credit"];

export default function render(outlet, ctx) {
  const pid = ctx.pharmacyId;
  let sales = null, drugs = [], batches = [];
  let mode = "history";
  let drugQuery = "", renderDrugResults = () => {};
  const cart = [];
  let patientName = "", paymentMethod = "cash", discountPercent = 0, insuranceCoverage = 0, amountPaid = "";
  // Flat sales-tax rate (%), shared with the app via pharmacies/{id}.taxRate.
  let taxRate = 0;

  // Windowed sales-history loading: the live subscription's unsubscribe handle,
  // and whether sales store their date as a Firestore Timestamp. If they do, a
  // string range query would silently skip them, so we must full-read instead.
  // Defaults true (safe) until hasTimestampField() resolves.
  let offSales = null, salesUsesTs = true;

  // Dispense handoff from the prescriptions page: open POS pre-filled.
  let pendingDispense = null, dispenseRxId = null;
  try { const raw = localStorage.getItem("tabib_dispense"); if (raw) { pendingDispense = JSON.parse(raw); localStorage.removeItem("tabib_dispense"); } } catch {}
  if (pendingDispense) { mode = "pos"; patientName = pendingDispense.patientName || ""; dispenseRxId = pendingDispense.prescriptionId || null; }

  const root = el("div", { class: "space-y-5" });
  outlet.append(root);

  // Date filter for the history list. Created once so it keeps its state across
  // repaints; only re-renders the list (in history mode) when it changes.
  const periodPick = periodPicker(() => subscribeSales());

  function totals() {
    const subtotal = cart.reduce((a, c) => a + c.unitPrice * c.quantity, 0);
    const discountAmount = subtotal * (Number(discountPercent) || 0) / 100;
    const taxAmount = Math.max(0, subtotal - discountAmount) * (Number(taxRate) || 0) / 100;
    const total = Math.max(0, subtotal - discountAmount - (Number(insuranceCoverage) || 0) + taxAmount);
    return { subtotal, discountAmount, taxAmount, total };
  }

  async function confirmSale() {
    if (!cart.length) return;
    for (const c of cart) {
      const d = drugs.find((x) => (x.firestoreId || x.id) === c.drugId);
      const stock = d ? (d.stockQuantity ?? 0) : 0;
      if (c.quantity > stock) return toast(t("sales.notEnough", { name: c.drugName, n: stock }), { type: "error" });
    }
    const controlled = cart.filter((c) => { const d = drugs.find((x) => (x.firestoreId || x.id) === c.drugId); return d && d.isControlled; });
    if (controlled.length && !(await confirmDialog(t("sales.controlledWarn", { names: controlled.map((c) => c.drugName).join(", ") }), { confirmLabel: t("sales.sell") }))) return;

    const { subtotal, discountAmount, taxAmount, total } = totals();
    const paid = Math.max(0, Math.min(total, Number(amountPaid === "" ? total : amountPaid) || 0));
    const balanceDue = Math.max(0, total - paid);
    const salePaymentMethod = balanceDue > 0 ? "credit" : paymentMethod;
    if (balanceDue > 0 && !patientName.trim()) {
      toast(t("sales.creditNeedsPatient"), { type: "warn" });
      return;
    }
    // Build line items + FEFO batch allocations (so the app's per-batch stock
    // stays in sync). Drugs with no batches fall back to a plain stock decrement.
    const items = [];
    const batchOps = [];
    for (const c of cart) {
      const item = { drugId: c.drugId, drugName: c.drugName, quantity: c.quantity, unitPrice: c.unitPrice, subtotal: c.unitPrice * c.quantity };
      const drugBatches = batches.filter((b) => b.drugId === c.drugId);
      if (drugBatches.length) {
        const allocs = fefoAllocate(drugBatches, c.quantity);
        if (allocs.length) {
          item.batches = allocs.map((a) => ({ batchId: a.batchId, batchNumber: a.batchNumber, quantity: a.quantity, costPrice: a.costPrice }));
          for (const a of allocs) batchOps.push({ batchId: a.batchId, quantity: a.quantity });
        }
      }
      items.push(item);
    }
    const saleId = uuid();
    const payload = {
      id: Date.now(), prescriptionId: "", patientId: "", patientName,
      itemsJson: JSON.stringify(items),
      subtotal, discountPercent: Number(discountPercent) || 0, discountAmount,
      insuranceCoverage: Number(insuranceCoverage) || 0,
      taxRate: Number(taxRate) || 0, taxAmount, total,
      paymentMethod: salePaymentMethod, amountPaid: paid, balanceDue,
      creditStatus: balanceDue > 0 ? (paid > 0 ? "partial" : "unpaid") : "paid",
      staffName: ctx.session.email || "",
      // Receipt number ties in the sale's uuid tail so two sales made in the
      // same millisecond — or offline on two different devices — can never share
      // a receipt number (a Date.now()-only key collides in both cases).
      createdAt: new Date().toISOString(), receiptNumber: `RCP-${Date.now()}-${saleId.slice(0, 4).toUpperCase()}`, isDirty: false,
    };
    try {
      // commitLocal: offline the write is saved + queued but its Promise won't
      // resolve until reconnect, so don't block the UI on the server ack.
      const { synced } = await commitLocal(commitSale(pid, saleId, payload, items, batchOps));
      if (balanceDue > 0 && paid > 0) {
        commitLocal(create(pid, "customer_payments", {
          id: Date.now(), patientName: patientName.trim(), amount: paid, paymentMethod,
          note: t("sales.partialPaymentNote", { receipt: payload.receiptNumber }),
          date: new Date().toISOString(), recordedBy: ctx.session.email || "", createdAt: new Date().toISOString(), isDirty: false,
        })).catch(() => {});
      }
      // Mark the prescription dispensed — fire-and-forget so it can't hang offline.
      if (dispenseRxId) { update(pid, "prescriptions", dispenseRxId, { status: "dispensed", dispensedAt: new Date().toISOString(), dispensedBy: ctx.session.email || "" }).catch(() => {}); dispenseRxId = null; }
      toast(balanceDue > 0 ? t("sales.recordedCredit", { total: money(total), paid: money(paid), due: money(balanceDue) }) : (synced ? t("sales.recorded", { total: money(total) }) : t("sales.recordedOffline", { total: money(total) })), { type: "ok" });
      printReceipt({ ...payload, firestoreId: saleId });
      cart.length = 0; patientName = ""; discountPercent = 0; insuranceCoverage = 0; amountPaid = "";
      mode = "history"; paint();
    } catch (e) {
      toast(e.message || t("sales.couldnt"), { type: "error" });
    }
  }

  function printReceipt(s) {
    let items = []; try { items = JSON.parse(s.itemsJson || "[]"); } catch {}
    const rows = items.map((it) => `<tr><td>${esc(it.drugName)}</td><td>${esc(it.quantity)}</td><td>${esc(money(it.unitPrice))}</td><td>${esc(money(it.subtotal))}</td></tr>`).join("");
    printContent(t("rcp.title"), `<h1>${t("rcp.title")} ${esc(s.receiptNumber || "")}</h1>
      <div class="sub">${t("rcp.date")}: ${esc(fmtDate(toDate(s.createdAt)))} · ${t("rcp.cashier")}: ${esc(s.staffName || "")}${s.patientName ? " · " + t("rcp.patient") + ": " + esc(s.patientName) : ""}</div>
      <table><tr><th>${t("rcp.item")}</th><th>${t("rcp.qty")}</th><th>${t("rcp.price")}</th><th>${t("rcp.amount")}</th></tr>${rows}</table>
      <div class="kpis" style="margin-top:10px">
        <span class="kpi"><b>${esc(money(s.subtotal))}</b><span>${t("rcp.subtotal")}</span></span>
        <span class="kpi"><b>${esc(money((s.discountAmount || 0) + (s.insuranceCoverage || 0)))}</b><span>${t("rcp.discount")}</span></span>
        ${(s.taxAmount || 0) > 0 ? `<span class="kpi"><b>${esc(money(s.taxAmount))}</b><span>${t("rcp.tax")}</span></span>` : ""}
        <span class="kpi"><b>${esc(money(s.total))}</b><span>${t("rcp.total")}</span></span>
        <span class="kpi"><b>${esc(money(s.amountPaid ?? s.total))}</b><span>${t("rcp.paid")}</span></span>
        <span class="kpi"><b>${esc(money(s.balanceDue || 0))}</b><span>${t("rcp.due")}</span></span>
      </div>
      <p style="margin-top:16px;text-align:center">${t("rcp.thanks")}</p>`);
  }

  async function returnSale(s) {
    if (s.returned) { toast(t("ret.already"), { type: "warn" }); return; }
    let items = []; try { items = JSON.parse(s.itemsJson || "[]"); } catch {}
    const ok = await formModal({
      title: t("ret.title", { receipt: s.receiptNumber || "" }),
      submitLabel: t("ret.confirm"),
      fields: [
        ...items.map((it, i) => ({ name: "q" + i, label: `${it.drugName} (×${it.quantity})`, type: "number", min: "0", placeholder: "0" })),
        { name: "reason", label: t("ret.reason"), full: true },
      ],
      onSubmit: async (v) => {
        const retItems = items.map((it, i) => ({ drugId: it.drugId, drugName: it.drugName, quantity: Math.min(Number(v["q" + i]) || 0, it.quantity), unitPrice: it.unitPrice })).filter((x) => x.quantity > 0);
        if (!retItems.length) throw new Error(t("ret.none"));
        const totalRet = retItems.reduce((a, x) => a + x.unitPrice * x.quantity, 0);
        // Restock the exact source batches the sale drew from (FEFO order),
        // matching BatchRepository.restock. Falls back to drug-stock-only when
        // the original sale had no batch allocations.
        const batchOps = [];
        for (const ri of retItems) {
          const orig = items.find((it) => it.drugId === ri.drugId);
          let rem = ri.quantity;
          for (const bAlloc of (orig && orig.batches) || []) {
            if (rem <= 0) break;
            const give = Math.min(Number(bAlloc.quantity) || 0, rem);
            if (give > 0) { batchOps.push({ batchId: bAlloc.batchId, quantity: give }); rem -= give; }
          }
        }
        // commitLocal so an offline return doesn't freeze the modal on "Saving…".
        await commitLocal(commitReturn(pid, uuid(), {
          id: Date.now(), saleId: s.firestoreId || s.id, receiptNumber: s.receiptNumber || "",
          itemsJson: JSON.stringify(retItems), total: totalRet, reason: v.reason || "",
          date: new Date().toISOString(), recordedBy: ctx.session.email || "",
          createdAt: new Date().toISOString(), isDirty: false,
        }, retItems, batchOps));
      },
    });
    if (ok) toast(t("ret.recorded"), { type: "ok" });
  }

  function posView() {
    const results = el("div", { class: "mt-2 grid gap-1" });
    // Re-renders the dropdown for the current query — called on keystroke AND
    // whenever the drugs data arrives (so offline/late cache loads still show).
    renderDrugResults = () => {
      results.replaceChildren();
      if (!drugQuery) return;
      drugs.filter((d) => d.isActive !== false && (d.name || "").toLowerCase().includes(drugQuery)).slice(0, 8)
        .forEach((d) => results.append(el("button", {
          class: "flex items-center justify-between rounded-lg border border-line px-3 py-2 text-sm hover:bg-brand-50 text-start",
          onclick: () => addToCart(d),
        }, [
          el("span", {}, [el("span", { class: "font-semibold text-ink" }, d.name), el("span", { class: "ms-2 text-soft" }, money(d.sellingPrice))]),
          el("span", { class: "text-xs text-soft" }, `${t("sales.stock")} ${d.stockQuantity ?? 0}`),
        ])));
    };
    const search = searchInput(t("sales.posSearch"), (v) => { drugQuery = v; renderDrugResults(); });

    const cartHost = el("div", {});
    const totalsHost = el("div", {});

    function addToCart(d) {
      const id = d.firestoreId || d.id;
      const existing = cart.find((c) => c.drugId === id);
      if (existing) existing.quantity += 1;
      else cart.push({ drugId: id, drugName: d.name, unitPrice: Number(d.sellingPrice) || 0, quantity: 1, stock: d.stockQuantity ?? 0 });
      drawCart();
    }
    function drawCart() {
      if (!cart.length) { cartHost.replaceChildren(el("p", { class: "text-sm text-soft py-6 text-center" }, t("sales.cartEmpty"))); totalsHost.replaceChildren(); return; }
      cartHost.replaceChildren(el("table", { class: "table" }, [
        el("thead", {}, el("tr", {}, [t("sales.cDrug"), t("sales.cQty"), t("sales.cPrice"), t("sales.cSubtotal"), ""].map((h) => el("th", {}, h)))),
        el("tbody", {}, cart.map((c, i) => el("tr", {}, [
          el("td", {}, c.drugName),
          el("td", {}, el("input", { type: "number", min: "0.5", step: "0.5", value: String(c.quantity), class: "field w-20 py-1",
            onchange: (e) => { c.quantity = Math.max(0.5, Number(e.target.value) || 0.5); drawCart(); } })),
          el("td", {}, el("input", { type: "number", min: "0", step: "0.01", value: String(c.unitPrice), class: "field w-20 py-1",
            onchange: (e) => { c.unitPrice = Math.max(0, Number(e.target.value) || 0); drawCart(); } })),
          el("td", {}, money(c.unitPrice * c.quantity)),
          el("td", {}, el("button", { class: "btn-ghost px-2 py-1 text-xs", onclick: () => { cart.splice(i, 1); drawCart(); } }, "✕")),
        ]))),
      ]));
      const tt = totals();
      // Amount the patient actually hands over. Blank = pays the full total.
      // Anything less leaves a balance due (the sale is recorded on credit).
      const amtInput = el("input", {
        class: "field", type: "number", min: "0", step: "0.01",
        placeholder: tt.total.toFixed(2),
        value: amountPaid === "" ? "" : String(amountPaid),
        oninput: (e) => { amountPaid = e.target.value; refreshDue(); },
      });
      const dueRow = el("div", {});
      const quickPay = el("div", { class: "flex gap-1.5" }, [
        el("button", { class: "btn-ghost flex-1 py-1 text-xs", onclick: () => { amountPaid = tt.total.toFixed(2); amtInput.value = amountPaid; refreshDue(); } }, t("sales.payFull")),
        el("button", { class: "btn-ghost flex-1 py-1 text-xs", onclick: () => { amountPaid = (tt.total / 2).toFixed(2); amtInput.value = amountPaid; refreshDue(); } }, t("sales.payHalf")),
        el("button", { class: "btn-ghost flex-1 py-1 text-xs", onclick: () => { amountPaid = "0"; amtInput.value = "0"; refreshDue(); } }, t("sales.payNone")),
      ]);
      function refreshDue() {
        const entered = amountPaid === "" ? tt.total : (Number(amountPaid) || 0);
        const paid = Math.max(0, Math.min(tt.total, entered));
        const due = Math.max(0, tt.total - paid);
        const change = Math.max(0, entered - tt.total);
        if (due > 0) {
          dueRow.className = "flex justify-between pt-1 text-sm font-bold text-danger";
          dueRow.replaceChildren(el("span", {}, t("sales.balanceDue")), el("span", {}, money(due)));
        } else if (change > 0) {
          dueRow.className = "flex justify-between pt-1 text-sm font-bold text-ok";
          dueRow.replaceChildren(el("span", {}, t("sales.change")), el("span", {}, money(change)));
        } else {
          dueRow.className = "flex justify-between pt-1 text-sm font-semibold text-ok";
          dueRow.replaceChildren(el("span", {}, t("sales.fullyPaid")), el("span", {}, "✓"));
        }
      }
      refreshDue();
      totalsHost.replaceChildren(el("div", { class: "mt-4 grid gap-3 sm:grid-cols-2" }, [
        el("div", { class: "grid gap-2" }, [
          labeled(t("sales.patientOpt"), el("input", { class: "field", value: patientName, oninput: (e) => patientName = e.target.value })),
          labeled(t("sales.payment"), select(PAYMENTS, paymentMethod, (v) => paymentMethod = v)),
          labeled(t("sales.discountPct"), el("input", { class: "field", type: "number", min: "0", value: String(discountPercent), oninput: (e) => { discountPercent = e.target.value; drawCart(); } })),
          labeled(t("sales.insurance"), el("input", { class: "field", type: "number", min: "0", value: String(insuranceCoverage), oninput: (e) => { insuranceCoverage = e.target.value; drawCart(); } })),
        ]),
        el("div", { class: "rounded-xl bg-brand-50 p-4 space-y-1.5 text-sm" }, [
          row(t("sales.subtotal"), money(tt.subtotal)),
          row(t("sales.discount"), "− " + money(tt.discountAmount)),
          row(t("sales.insuranceRow"), "− " + money(Number(insuranceCoverage) || 0)),
          tt.taxAmount > 0 ? row(t("sales.tax", { pct: taxRate }), "+ " + money(tt.taxAmount)) : null,
          el("div", { class: "flex justify-between border-t border-brand-200 pt-2 text-base font-bold text-ink" }, [el("span", {}, t("sales.total")), el("span", {}, money(tt.total))]),
          labeled(t("sales.amountPaid"), amtInput),
          quickPay,
          dueRow,
          el("button", { class: "btn-primary w-full mt-2", onclick: (e) => withButtonLoading(e.currentTarget, confirmSale) }, t("sales.confirm")),
        ]),
      ]));
    }
    drawCart();

    return el("div", { class: "card" }, [
      el("p", { class: "font-semibold text-ink" }, t("sales.posTitle")),
      search, results, el("div", { class: "mt-4 overflow-x-auto" }, cartHost), totalsHost,
    ]);
  }

  function historyView() {
    const rows = (sales || []).slice()
      .filter((s) => periodPick.inRange(toDate(s.createdAt)))
      .sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0));
    // Small summary for the selected period: count + revenue total.
    const periodTotal = rows.reduce((a, s) => a + (Number(s.total) || 0), 0);
    const summary = el("div", { class: "flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-soft" }, [
      el("span", {}, t("sales.summaryCount", { n: rows.length })),
      el("span", { class: "font-semibold text-ink" }, t("sales.summaryTotal", { total: money(periodTotal) })),
    ]);
    return el("div", { class: "space-y-3" }, [summary, table([
      { label: t("sales.colReceipt"), render: (s) => s.receiptNumber || (s.firestoreId || "").slice(0, 8) || "—" },
      { label: t("sales.colPatient"), render: (s) => s.patientName || "—" },
      { label: t("sales.colItems"), render: (s) => {
        let its = []; try { its = JSON.parse(s.itemsJson || "[]"); } catch {}
        if (!its.length) return "—";
        return el("div", { style: "max-width:18rem" }, its.map((it) =>
          el("p", { class: "truncate text-sm text-ink", title: it.drugName || "" },
            `${it.drugName || "—"} × ${Number(it.quantity) || 1}`)));
      } },
      { label: t("sales.colPayment"), render: (s) => s.paymentMethod || "—" },
      { label: t("sales.colTotal"), render: (s) => money(s.total) },
      { label: t("sales.colWhen"), render: (s) => fmtDate(toDate(s.createdAt)) },
      { label: "", render: (s) => el("div", { class: "flex justify-end gap-1.5" }, [
        iconButton('<path d="M6 9V3h12v6M6 18H4v-5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v5h-2M8 14h8v7H8z"/>', t("rcp.print"), () => printReceipt(s), { color: "blue" }),
        s.returned ? el("span", { class: "self-center", html: badge(t("ret.returned"), "muted") }) : iconButton('<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 5 5v3"/>', t("ret.action"), () => returnSale(s), { color: "red" }),
      ]) },
    ], rows, { empty: t("sales.empty"), emptyHint: t("sales.emptyHint"), pageSize: 100 })]);
  }

  function paint() {
    const newSaleBtn = el("button", { class: "btn-primary", onclick: () => { mode = "pos"; paint(); } }, "+ " + t("sales.newSale"));
    const backBtn = el("button", { class: "btn-ghost", onclick: () => { mode = "history"; paint(); } }, t("sales.back"));
    // In history mode the toolbar carries the period filter + New sale button.
    const right = mode === "pos" ? backBtn : el("div", { class: "flex flex-wrap items-center gap-2" }, [periodPick.node, newSaleBtn]);
    root.replaceChildren(
      toolbar(mode === "pos" ? t("sales.posTitle") : t("sales.title"), right),
      mode === "pos" ? posView() : (sales == null ? loading() : historyView())
    );
  }

  // Date constraints for the sales subscription. Empty (full read) when the
  // range is unbounded ("All time" or a custom range with no start) OR the dates
  // are Timestamps — in both cases historyView()'s inRange() still filters the
  // visible list client-side, so nothing is ever shown that shouldn't be.
  function salesConstraints() {
    const p = periodPick.preset;
    if (p === "all" || salesUsesTs) return [];
    const { from, to } = periodPick.range();
    if (!from) return [];
    return [where("createdAt", ">=", from.toISOString()), where("createdAt", "<=", to.toISOString())];
  }

  // (Re)subscribe to sales for the current period. Unsubscribing the previous
  // listener first means a slower earlier window can't overwrite a newer one.
  function subscribeSales() {
    if (offSales) offSales();
    sales = null;
    if (mode === "history") paint();          // show the spinner while the window loads
    offSales = watch(pid, "sales", {
      constraints: salesConstraints(),
      onData: (d) => { sales = d; if (mode === "history") paint(); },
      onError: () => { sales = []; if (mode === "history") paint(); },
    });
  }

  function labeled(label, node) { return el("label", { class: "block" }, [el("span", { class: "label" }, label), node]); }
  function row(l, r) { return el("div", { class: "flex justify-between text-soft" }, [el("span", {}, l), el("span", {}, r)]); }
  function select(opts, val, on) {
    return el("select", { class: "field", onchange: (e) => on(e.target.value) }, opts.map((o) => {
      const opt = el("option", { value: o }, o); if (o === val) opt.selected = true; return opt;
    }));
  }

  paint();
  // Load the shared tax rate; repaint the POS totals if it's already open.
  readPharmacy(pid).then((p) => {
    taxRate = Number(p.taxRate) || 0;
    if (taxRate > 0 && mode === "pos") paint();
  }).catch(() => {});
  const offDrugs = watch(pid, "drugs", {
    onData: (d) => {
      drugs = d;
      if (pendingDispense) {
        for (const it of pendingDispense.items || []) {
          const dr = drugs.find((x) => (x.firestoreId || x.id) === it.drugId);
          if (!dr) continue;
          cart.push({ drugId: it.drugId, drugName: it.drugName || dr.name, unitPrice: Number(dr.sellingPrice) || 0, quantity: Number(it.quantity) || 1, stock: dr.stockQuantity ?? 0 });
        }
        pendingDispense = null;
        if (mode === "pos") paint();
      }
      renderDrugResults(); // refresh the open POS dropdown when data arrives
    },
    onError: () => { drugs = []; },
  });
  const offBatches = watch(pid, "batches", { onData: (d) => { batches = d; }, onError: () => { batches = []; } });

  // Detect once whether sales dates are Timestamps (must full-read) before we
  // start windowing. Resolving in the background is safe: the default period is
  // "All time", whose subscription is a full read either way, so the initial
  // load is correct even before this settles.
  hasTimestampField(pid, "sales", "createdAt").then((v) => { salesUsesTs = v; }).catch(() => { salesUsesTs = true; });
  subscribeSales();

  return () => { offDrugs(); if (offSales) offSales(); offBatches(); };
}
