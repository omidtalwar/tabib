/** Drugs / Catalog — live list + create/edit/restock/soft-delete. */
import { watch, create, update, softDelete, recordAdjustment, commitRestock, newBatch, uuid, readAll, where, toDate, toIso, commitLocal } from "../repo.js";
import { el, table, cardGrid, searchInput, toolbar, badge, money, fmtDate, fmtDateGreg, stockStatus, expiryStatus, loading, formModal, modal, confirmDialog, toast, iconButton, ICON, filterSelect, periodPicker } from "../ui.js";
import { t } from "../i18n.js";

// Full therapeutic category list. Keep these strings identical to the Flutter
// app (lib/features/pharmacy/screens/drugs/add_edit_drug_screen.dart) so the
// `category` field stays consistent across web + mobile. Change log:
// Flutter app lib/pages/manage/DRUG_CATEGORIES.md.
const CATEGORIES = [
  "Analgesics & Antipyretics",
  "NSAIDs & Anti-inflammatory",
  "Opioid Analgesics",
  "Antibiotics",
  "Antivirals",
  "Antifungals",
  "Antiparasitic & Antimalarial",
  "Antitubercular",
  "Cardiovascular (Hypertension, Heart)",
  "Lipid-Lowering (Statins)",
  "Anticoagulants & Antiplatelets",
  "Respiratory (Asthma, COPD, Cough & Cold)",
  "Antihistamines & Anti-allergic",
  "Gastrointestinal (Antacids, PPIs, Antiemetics)",
  "Laxatives & Antidiarrheals",
  "Antidiabetics",
  "Thyroid & Hormonal",
  "Corticosteroids",
  "Contraceptives & Reproductive Health",
  "CNS & Psychiatric (Antidepressants, Antipsychotics)",
  "Anticonvulsants & Antiepileptics",
  "Sedatives & Anxiolytics",
  "Muscle Relaxants",
  "Vitamins, Minerals & Supplements",
  "Hematinics (Iron, B12, Folic Acid)",
  "Dermatological (Topical)",
  "Ophthalmic (Eye)",
  "ENT (Ear, Nose, Throat)",
  "Urological & Renal",
  "Vaccines & Immunologicals",
  "Oncology / Cytotoxic",
  "IV Fluids & Electrolytes",
  "Other / Miscellaneous",
];
const DEFAULT_CATEGORY = "Other / Miscellaneous";
// Dosage forms / units. Keep identical to the Flutter app (_kUnits in
// add_edit_drug_screen.dart) so the `unit` field matches across web + mobile.
const UNITS = [
  "Tablet", "Capsule", "Syrup", "Injection", "Cream", "Ointment", "Drops",
  "Inhaler", "Spray", "Gel", "Lotion", "Suppository", "Sachet", "Powder",
  "Solution", "Patch", "Other",
];

export default function render(outlet, ctx) {
  const pid = ctx.pharmacyId;
  let drugs = null, q = "", category = "", status = "";
  // List (table) or grid (cards) view — remembered across visits.
  let view = "list";
  try { view = localStorage.getItem("tabib_drugs_view") || "list"; } catch {}

  async function drugForm(existing) {
    const suppliers = await readAll(pid, "suppliers").catch(() => []);
    const supplierOpts = [{ value: "", label: t("drugs.supNone") }, ...suppliers.map((s) => ({ value: s.firestoreId || s.id, label: s.name || "Unnamed" }))];
    // Pre-open an optional section in edit mode when it already holds data.
    const hasMore = !!(existing && (existing.genericName || existing.brand || existing.barcode ||
      existing.unitPrice || existing.description ||
      (existing.reorderThreshold != null && existing.reorderThreshold !== 10)));
    const hasBatch = !!(existing && (existing.expiryDate || existing.batchNumber || existing.supplierId || existing.isControlled));
    const ok = await formModal({
      title: existing ? t("drugs.editTitle") : t("drugs.addTitle"),
      wide: true,
      values: existing ? { ...existing } : { unit: "Tablet", category: DEFAULT_CATEGORY, reorderThreshold: 10, isActive: true },
      fields: [
        // Essentials — always visible.
        { name: "name", label: t("drugs.fName"), required: true },
        { name: "category", label: t("drugs.fCategory"), type: "combo", options: CATEGORIES, placeholder: t("drugs.categoryPh") },
        { name: "unit", label: t("drugs.fUnit"), type: "select", options: UNITS, default: "Tablet" },
        { name: "stockQuantity", label: t("drugs.fStock"), type: "number", min: "0" },
        { name: "sellingPrice", label: t("drugs.fSellingPrice"), type: "number", step: "0.01", min: "0" },

        // Optional — revealed by a switch so the form stays short.
        { name: "_more", type: "section", label: t("drugs.secMore"), hint: t("common.optional"), default: hasMore,
          icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h10"/></svg>' },
        { name: "genericName", label: t("drugs.fGeneric"), section: "_more" },
        { name: "brand", label: t("drugs.fBrand"), section: "_more" },
        { name: "manufacturer", label: t("drugs.fManufacturer"), section: "_more" },
        { name: "strength", label: t("drugs.fStrength"), placeholder: t("drugs.fStrengthPh"), section: "_more" },
        { name: "barcode", label: t("drugs.fBarcode"), section: "_more" },
        { name: "unitPrice", label: t("drugs.fUnitPrice"), type: "number", step: "0.01", min: "0", section: "_more" },
        { name: "reorderThreshold", label: t("drugs.fReorder"), type: "number", min: "0", section: "_more" },
        { name: "maxStock", label: t("drugs.fMaxStock"), type: "number", min: "0", help: t("drugs.fMaxStockHelp"), section: "_more" },
        { name: "shelfLocation", label: t("drugs.fShelf"), placeholder: t("drugs.fShelfPh"), section: "_more" },
        { name: "description", label: t("drugs.fDescription"), type: "textarea", full: true, section: "_more" },

        { name: "_batch", type: "section", label: t("drugs.secBatch"), hint: t("common.optional"), default: hasBatch,
          icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>' },
        { name: "expiryDate", label: t("drugs.fExpiry"), type: "gdate", section: "_batch" },
        { name: "batchNumber", label: t("drugs.fBatch"), section: "_batch" },
        { name: "supplierId", label: t("drugs.fSupplier"), type: "select", options: supplierOpts, section: "_batch" },
        { name: "isControlled", label: t("drugs.fControlled"), type: "checkbox", help: t("drugs.fControlledHelp"), section: "_batch" },
      ],
      onSubmit: async (d) => {
        const payload = {
          name: d.name, genericName: d.genericName, brand: d.brand, category: d.category || DEFAULT_CATEGORY,
          manufacturer: d.manufacturer || "", strength: d.strength || "", shelfLocation: d.shelfLocation || "",
          barcode: d.barcode, unit: d.unit || "Tablet", description: d.description,
          stockQuantity: d.stockQuantity ?? 0, reorderThreshold: d.reorderThreshold ?? 10,
          maxStock: d.maxStock ?? 0,
          unitPrice: d.unitPrice ?? 0, sellingPrice: d.sellingPrice ?? 0,
          expiryDate: toIso(d.expiryDate), batchNumber: d.batchNumber,
          supplierId: d.supplierId || "", isControlled: !!d.isControlled,
          lastSyncedAt: new Date().toISOString(),
        };
        if (existing) await commitLocal(update(pid, "drugs", existing.firestoreId || existing.id, payload));
        // Stamp createdAt on new drugs so the "date added" filter can find them
        // (mirrors the app's DrugIsar.createdAt).
        else await commitLocal(create(pid, "drugs", { ...payload, isActive: true, createdAt: new Date().toISOString() }));
      },
    });
    if (ok) toast(existing ? t("drugs.updated") : t("drugs.added"), { type: "ok" });
  }

  async function restock(d) {
    const ok = await formModal({
      title: t("drugs.restockTitle", { name: d.name }),
      submitLabel: t("drugs.restockAdd"),
      values: { batchNumber: d.batchNumber, expiryDate: d.expiryDate },
      fields: [
        { name: "qty", label: t("drugs.restockQty"), type: "number", required: true, min: "1" },
        { name: "batchNumber", label: t("drugs.fBatch") },
        { name: "expiryDate", label: t("drugs.fExpiry"), type: "gdate" },
      ],
      onSubmit: async (v) => {
        // Create a real stock batch (so the app's FEFO sees the added stock)
        // and bump the drug's cached quantity — atomically.
        await commitLocal(commitRestock(pid, d.firestoreId || d.id, d.name, {
          quantity: Number(v.qty) || 0,
          costPrice: d.unitPrice,
          sellingPrice: d.sellingPrice,
          batchNumber: v.batchNumber,
          expiryDate: v.expiryDate || null,
          supplierId: d.supplierId,
        }));
      },
    });
    if (ok) toast(t("drugs.stockUpdated"), { type: "ok" });
  }

  function viewBatches(d) {
    modal((close) => {
      const host = el("div", { class: "p-5" }, loading());
      readAll(pid, "batches", [where("drugId", "==", d.firestoreId || d.id)]).then((list) => {
        const sorted = (list || []).slice()
          .sort((a, b) => (toDate(a.expiryDate)?.getTime() ?? Infinity) - (toDate(b.expiryDate)?.getTime() ?? Infinity));
        host.replaceChildren(
          el("div", { class: "mb-3 flex items-center justify-between" }, [
            el("p", { class: "font-semibold text-ink" }, t("batch.title", { name: d.name })),
            el("button", { class: "btn-ghost", onclick: close }, t("common.close")),
          ]),
          sorted.length ? table([
            { label: t("drugs.fBatch"), render: (b) => b.batchNumber || "—" },
            { label: t("drugs.colExpiry"), render: (b) => { const e = toDate(b.expiryDate); return e ? fmtDateGreg(e) : "—"; } },
            { label: t("batch.qty"), render: (b) => String(b.quantity ?? 0) },
            { label: t("drugs.fUnitPrice"), render: (b) => money(b.costPrice) },
          ], sorted, { empty: t("batch.empty") })
            : el("p", { class: "py-6 text-center text-sm text-soft" }, t("batch.empty")),
        );
      }).catch(() => host.replaceChildren(el("p", { class: "py-6 text-center text-sm text-soft" }, t("batch.empty"))));
      return host;
    }, { maxWidthPx: "560px" });
  }

  async function remove(d) {
    if (!(await confirmDialog(t("drugs.removeConfirm", { name: d.name }), { confirmLabel: t("common.remove"), danger: true }))) return;
    // Optimistically drop it from the visible list immediately so the delete
    // feels instant online AND offline; the live watch confirms it a moment later.
    const id = d.firestoreId || d.id;
    const prev = Array.isArray(drugs) ? drugs : null;
    if (prev) { drugs = prev.filter((x) => (x.firestoreId || x.id) !== id); paint(); }
    try {
      await commitLocal(softDelete(pid, "drugs", id));
      toast(t("drugs.removed"), { type: "ok" });
    } catch (e) {
      if (prev) { drugs = prev; paint(); }   // write failed → put it back
      // Trial lock → let the global handler prompt to activate; else show why.
      if (e && (e.code === "trial-expired" || e.message === "trial-expired")) throw e;
      toast((e && e.message) || t("common.couldntSave"), { type: "error" });
    }
  }

  async function adjust(d) {
    const ok = await formModal({
      title: t("adj.title", { name: d.name }),
      submitLabel: t("adj.save"),
      values: { type: "write_off", quantity: -1 },
      fields: [
        { name: "type", label: t("adj.type"), type: "select", options: [
          { value: "write_off", label: t("adj.typeWriteOff") },
          { value: "damage", label: t("adj.typeDamage") },
          { value: "expiry", label: t("adj.typeExpiry") },
          { value: "correction", label: t("adj.typeCorrection") },
          { value: "add", label: t("adj.typeAdd") },
        ] },
        { name: "quantity", label: t("adj.qty"), type: "number", required: true, help: t("adj.qtyHelp") },
        { name: "reason", label: t("adj.reason"), type: "textarea", full: true },
      ],
      onSubmit: async (v) => {
        const qty = Number(v.quantity) || 0;
        const drugId = d.firestoreId || d.id;
        // Keep batches in sync: additions create a batch, removals draw down
        // batches first-expiry-first-out (expired included, for write-offs).
        const drugBatches = await readAll(pid, "batches", [where("drugId", "==", drugId)]).catch(() => []);
        const opts = {};
        if (drugBatches.length) {
          if (qty > 0) {
            opts.newBatchDoc = newBatch(drugId, d.name, {
              quantity: qty, costPrice: d.unitPrice, sellingPrice: d.sellingPrice, batchNumber: "ADJ",
            });
          } else if (qty < 0) {
            let rem = -qty;
            const sorted = drugBatches.filter((b) => (Number(b.quantity) || 0) > 0)
              .sort((a, b) => (toDate(a.expiryDate)?.getTime() ?? Infinity) - (toDate(b.expiryDate)?.getTime() ?? Infinity));
            opts.batchOps = [];
            for (const b of sorted) {
              if (rem <= 0) break;
              const take = Math.min(Number(b.quantity) || 0, rem);
              if (take > 0) { opts.batchOps.push({ batchId: b.firestoreId || b.id, quantity: -take }); rem -= take; }
            }
          }
        }
        await commitLocal(recordAdjustment(pid, uuid(), {
          id: Date.now(), drugId, drugName: d.name,
          type: v.type, quantity: qty, reason: v.reason || "",
          date: new Date().toISOString(), recordedBy: ctx.session.email || "",
          createdAt: new Date().toISOString(), isDirty: false,
        }, opts));
      },
    });
    if (ok) toast(t("adj.recorded"), { type: "ok" });
  }

  const addBtn = el("button", { class: "btn-primary", onclick: () => drugForm(null) }, [
    el("span", { html: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>' }), t("drugs.add"),
  ]);
  const search = searchInput(t("drugs.searchPh"), (v) => { q = v; paint(); });
  const catFilter = filterSelect(
    [{ value: "", label: t("drugs.allCategories") }, ...CATEGORIES.map((c) => ({ value: c, label: c }))],
    "", (v) => { category = v; paint(); }, t("drugs.fCategory"));
  const statusFilter = filterSelect(
    [{ value: "", label: t("drugs.allStock") }, { value: "in", label: t("status.in") }, { value: "low", label: t("status.low") }, { value: "out", label: t("status.out") }, { value: "controlled", label: t("status.controlled") }],
    "", (v) => { status = v; paint(); }, t("drugs.colStock"));
  // Filter the catalog by when each drug was added (its createdAt). Default is
  // "All" so nothing is hidden until the user narrows it.
  const periodPick = periodPicker(() => paint());

  // List / grid view toggle.
  const ICON_LIST = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>';
  const ICON_GRID = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>';
  const viewToggle = el("div", { class: "view-toggle" });
  function renderToggle() {
    const btn = (v, icon, label) => el("button", {
      class: "view-btn" + (view === v ? " active" : ""), title: label, "aria-label": label,
      onclick: () => { if (view === v) return; view = v; try { localStorage.setItem("tabib_drugs_view", v); } catch {} renderToggle(); paint(); },
      html: icon,
    });
    viewToggle.replaceChildren(btn("list", ICON_LIST, t("drugs.viewList")), btn("grid", ICON_GRID, t("drugs.viewGrid")));
  }
  renderToggle();

  const controls = el("div", { class: "flex flex-wrap items-center gap-2" }, [search, catFilter, statusFilter, periodPick.node, viewToggle, addBtn]);
  const listHost = el("div", {}, loading());
  outlet.append(el("div", { class: "space-y-5" }, [toolbar(t("drugs.title"), controls), listHost]));

  // Row/card highlight by urgency: expired or out-of-stock → red (animated),
  // low stock or expiring-soon → amber. Empty string otherwise.
  function statusClass(d) {
    const ex = toDate(d.expiryDate) ? expiryStatus(d.expiryDate) : null;
    const sk = stockStatus(d).key;
    if ((ex && ex.key === "expired") || sk === "out") return "status-danger status-anim";
    if (sk === "low" || (ex && ex.key === "expiring")) return "status-warn";
    return "";
  }

  // One drug as a clean, centered card for the grid view.
  function drugCard(d) {
    const st = stockStatus(d);
    const kind = st.key === "out" ? "danger" : st.key === "low" ? "warn" : "ok";
    const ex = toDate(d.expiryDate) ? expiryStatus(d.expiryDate) : null;
    return el("div", { class: ("item-card " + statusClass(d)).trim() }, [
      el("div", { class: "item-card-title", title: d.name || "" }, d.name || "—"),
      el("div", { class: "item-card-sub" }, d.genericName || d.category || ""),
      el("div", { class: "item-card-price" }, money(d.sellingPrice)),
      el("div", { class: "item-card-badges" }, [
        el("span", { html: badge(`${st.label} · ${d.stockQuantity ?? 0}`, kind) }),
        d.isControlled ? el("span", { html: badge(t("status.controlled"), "warn") }) : null,
        ex && ex.key === "expired" ? el("span", { html: badge(t("status.expired"), "danger") }) : null,
      ]),
      el("div", { class: "item-card-actions" }, [
        iconButton(ICON.edit, t("common.edit"), () => drugForm(d), { color: "blue" }),
        iconButton(ICON.restock, t("drugs.restockAdd"), () => restock(d), { color: "teal" }),
        iconButton('<path d="M12 2 2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/>', t("batch.action"), () => viewBatches(d), { color: "teal" }),
        iconButton(ICON.remove, t("common.remove"), () => remove(d), { color: "red" }),
      ]),
    ]);
  }

  function stockCell(d) {
    const st = stockStatus(d);
    const kind = st.key === "out" ? "danger" : st.key === "low" ? "warn" : "ok";
    return el("span", {}, [el("span", { class: "font-semibold text-ink" }, String(d.stockQuantity ?? 0)),
      el("span", { class: "ms-2", html: badge(st.label, kind) })]);
  }
  function expiryCell(d) {
    const date = toDate(d.expiryDate);
    if (!date) return "—";
    const ex = expiryStatus(d.expiryDate);
    const wrap = el("span", {}, fmtDateGreg(date) + " ");
    if (ex.key === "expired") wrap.append(el("span", { html: badge(t("status.expired"), "danger") }));
    else if (ex.key === "expiring") wrap.append(el("span", { html: badge(ex.label, "warn") }));
    return wrap;
  }
  function actions(d) {
    return el("div", { class: "flex justify-end gap-1.5" }, [
      iconButton(ICON.edit, t("common.edit"), () => drugForm(d), { color: "blue" }),
      iconButton('<path d="M12 2 2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/>', t("batch.action"), () => viewBatches(d), { color: "teal" }),
      iconButton(ICON.restock, t("drugs.restockAdd"), () => restock(d), { color: "teal" }),
      iconButton('<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>', t("adj.action"), () => adjust(d), { color: "amber" }),
      iconButton(ICON.remove, t("common.remove"), () => remove(d), { color: "red" }),
    ]);
  }

  function paint() {
    if (!drugs) return;
    const rows = drugs.filter((d) => d.isActive !== false)
      .filter((d) => !q || [d.name, d.genericName, d.brand, d.barcode].some((x) => (x || "").toLowerCase().includes(q)))
      .filter((d) => !category || d.category === category)
      .filter((d) => periodPick.inRange(toDate(d.createdAt)))
      .filter((d) => {
        if (!status) return true;
        if (status === "controlled") return !!d.isControlled;
        const k = stockStatus(d).key;
        return status === "in" ? k === "ok" : k === status;
      })
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    if (view === "grid") {
      listHost.replaceChildren(cardGrid(rows, drugCard, { empty: t("drugs.empty"), emptyHint: t("drugs.emptyHint") }));
      return;
    }
    listHost.replaceChildren(table([
      { label: t("drugs.colName"), render: (d) => el("div", {}, [
          el("div", { class: "font-semibold text-ink" }, d.name || "—"),
          d.genericName ? el("div", { class: "text-xs text-soft" }, d.genericName) : null]) },
      { label: t("drugs.colCategory"), render: (d) => d.category || "—" },
      { label: t("drugs.colStock"), render: stockCell },
      { label: t("drugs.colPrice"), render: (d) => money(d.sellingPrice) },
      { label: t("drugs.colExpiry"), render: expiryCell },
      { label: t("drugs.colFlags"), html: true, render: (d) => d.isControlled ? badge(t("status.controlled"), "warn") : "" },
      { label: "", render: actions },
    ], rows, { empty: t("drugs.empty"), emptyHint: t("drugs.emptyHint"), rowClass: statusClass }));
  }

  const off = watch(pid, "drugs", { onData: (d) => { drugs = d; paint(); }, onError: () => { drugs = []; paint(); } });
  return off;
}
