/**
 * repo.js — generic Firestore access for one pharmacy.
 *
 * All data lives under pharmacies/{pharmacyId}/{sub}. These helpers are
 * field-shape AGNOSTIC on purpose: the per-collection field names live in the
 * page modules and must mirror the app's *_model.dart (see docs/REFERENCE.md).
 * What this layer owns: paths, real-time subscriptions, atomic writes, soft
 * delete, and defensive date coercion (Timestamp <-> ISO string).
 */

import { db, functions } from "./firebase.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js";
import {
  collection,
  doc,
  query,
  where,
  orderBy,
  limit as qlimit,
  onSnapshot,
  getDoc,
  getDocs,
  getDocsFromCache,
  addDoc,
  setDoc,
  updateDoc,
  serverTimestamp,
  runTransaction,
  writeBatch,
  increment,
  Timestamp,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

export { where, orderBy, qlimit as limit, serverTimestamp, increment, Timestamp };

/* ---------------- read-only gate (trial lockout) ----------------
 * When a pharmacy's trial has expired, the boot code calls setReadOnly(true) and
 * every data mutation below refuses to run — reads are untouched, so the app
 * stays fully browsable. This is the single choke point all writes flow through.
 * (The pharmacy-profile write, updatePharmacy, is intentionally NOT gated so the
 * trial can still be seeded and a paid status can be applied.) */
let _readOnly = false;
export function setReadOnly(on) { _readOnly = !!on; }
export function isReadOnly() { return _readOnly; }
/** Thrown by every write when the app is locked read-only by an expired trial. */
export class TrialLockError extends Error {
  constructor() { super("trial-expired"); this.name = "TrialLockError"; this.code = "trial-expired"; }
}
function assertWritable() { if (_readOnly) throw new TrialLockError(); }

/* ---------------- paths ---------------- */

export function colRef(pharmacyId, sub) {
  if (!pharmacyId) throw new Error("colRef: pharmacyId required");
  return collection(db, "pharmacies", pharmacyId, sub);
}

export function docRef(pharmacyId, sub, id) {
  return doc(db, "pharmacies", pharmacyId, sub, id);
}

export function pharmacyRef(pharmacyId) {
  return doc(db, "pharmacies", pharmacyId);
}

/** Call a deployed Cloud Function (callable) and return its data. */
export function callFn(name, data) {
  return httpsCallable(functions, name)(data).then((r) => r.data);
}

/* ---------------- multi-pharmacy (owner switcher) ---------------- */

/** List pharmacies owned by a user → [{ id, name }]. Rules allow owners to list. */
export async function listOwnedPharmacies(uid) {
  const snap = await getDocsResilient(query(collection(db, "pharmacies"), where("ownerUid", "==", uid)));
  return snap.docs.map((d) => ({ id: d.id, name: d.data().name || d.data().pharmacyName || d.id }));
}

const ACTIVE_KEY = "tabib_active_pharmacy";
export function getActivePharmacy() {
  try { return localStorage.getItem(ACTIVE_KEY); } catch { return null; }
}
export function setActivePharmacy(id) {
  try { localStorage.setItem(ACTIVE_KEY, id); } catch {}
}

/* ---------------- date coercion (REFERENCE §5.3) ----------------
 * The app historically wrote ISO strings; new writes should be Timestamps.
 * Read defensively, write Timestamps. */

/** Coerce a Firestore value (Timestamp | ISO string | Date | millis) to a JS Date, or null. */
export function toDate(value) {
  if (value == null) return null;
  if (value instanceof Timestamp) return value.toDate();
  if (value instanceof Date) return value;
  if (typeof value === "number") return new Date(value);
  if (typeof value === "string") {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }
  // Plain object that looks like a Timestamp ({seconds, nanoseconds}).
  if (typeof value === "object" && typeof value.seconds === "number") {
    return new Date(value.seconds * 1000);
  }
  return null;
}

/**
 * Coerce a JS Date | ISO string | millis to an ISO-8601 string for writing.
 * IMPORTANT: the Flutter app stores pharmacy dates as ISO strings (Isar
 * toMap → DateTime.toIso8601String()), NOT Firestore Timestamps, and reads them
 * back with DateTime.tryParse(value as String). Writing a Firestore Timestamp
 * here would make the app throw on read. So the portal writes ISO strings too.
 */
export function toIso(value) {
  const d = toDate(value);
  return d ? d.toISOString() : null;
}

/** Human-readable auto batch number, mirrors the app's PurchaseRepository. */
function genBatchNumber() {
  const n = new Date();
  const p = (x) => String(x).padStart(2, "0");
  const tail = String(Date.now() % 10000).padStart(4, "0");
  return `B${n.getFullYear()}${p(n.getMonth() + 1)}${p(n.getDate())}-${tail}`;
}

/**
 * Build a stock-batch document that mirrors the app's BatchIsar.toMap() shape.
 * A drug's stockQuantity is the SUM of its batches; sales consume batches
 * first-expiry-first-out. Keeping the web writing real `batches` docs is what
 * stops the app (which derives stock from batches) from overwriting web stock.
 */
export function newBatch(drugId, drugName, opts = {}) {
  const nowIso = new Date().toISOString();
  const id = opts.firestoreId || uuid();
  const qty = Math.abs(Number(opts.quantity) || 0);
  return {
    id: opts.id ?? Date.now(),
    firestoreId: id,
    drugId,
    drugName: drugName || "",
    batchNumber: opts.batchNumber || genBatchNumber(),
    manufactureDate: opts.manufactureDate ? toIso(opts.manufactureDate) : null,
    expiryDate: opts.expiryDate ? toIso(opts.expiryDate) : null,
    quantity: qty,
    initialQuantity: qty,
    costPrice: Number(opts.costPrice) || 0,
    sellingPrice: Number(opts.sellingPrice) || 0,
    supplierId: opts.supplierId || "",
    purchaseOrderId: opts.purchaseOrderId || "",
    receivedDate: nowIso,
    createdAt: nowIso,
    lastSyncedAt: nowIso,
    isDirty: false,
  };
}

/**
 * First-expiry-first-out allocation over a drug's batches for a needed quantity.
 * `batches` = the cached batch docs for one drug. Returns
 * [{ batchId, batchNumber, quantity, costPrice }] consuming soonest-expiry
 * (unexpired) batches first. Mirrors BatchRepository.deductFEFO. Best-effort:
 * if there aren't enough unexpired units it allocates what it can.
 */
export function fefoAllocate(batches, needed) {
  let remaining = Math.abs(Number(needed) || 0);
  const out = [];
  const now = Date.now();
  const sellable = (batches || [])
    .filter((b) => (Number(b.quantity) || 0) > 0)
    .filter((b) => { const e = toDate(b.expiryDate); return !e || e.getTime() >= now; })
    .sort((a, a2) => {
      const ea = toDate(a.expiryDate), eb = toDate(a2.expiryDate);
      if (!ea && !eb) return 0;
      if (!ea) return 1;
      if (!eb) return -1;
      return ea - eb;
    });
  for (const b of sellable) {
    if (remaining <= 0) break;
    const take = Math.min(Number(b.quantity) || 0, remaining);
    if (take <= 0) continue;
    out.push({ batchId: b.firestoreId || b.id, batchNumber: b.batchNumber || "", quantity: take, costPrice: Number(b.costPrice) || 0 });
    remaining -= take;
  }
  return out;
}

/** RFC4122 v4 id — matches the app's Uuid().v4() document ids. */
export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
    (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)
  );
}

/* ---------------- reads ---------------- */

/**
 * Subscribe to a collection in real time.
 *   watch(pharmacyId, "drugs", { constraints:[where("isActive","==",true)], onData, onError })
 * Returns an unsubscribe fn. Each doc is { id, ...data }.
 */
export function watch(pharmacyId, sub, { constraints = [], onData, onError } = {}) {
  const q = constraints.length
    ? query(colRef(pharmacyId, sub), ...constraints)
    : colRef(pharmacyId, sub);
  return onSnapshot(
    q,
    // Spread data FIRST, then id — the stored numeric `id` field (the app's Isar
    // id) must NOT clobber the real Firestore document id, or writes that target
    // `firestoreId || id` (delete/edit/restock) hit the wrong path and no-op.
    (snap) => onData && onData(snap.docs.map((d) => ({ ...d.data(), id: d.id }))),
    (err) => (onError ? onError(err) : console.error(`watch(${sub})`, err))
  );
}

/** Read the pharmacy profile doc (pharmacies/{id}) → its data, or {}. */
export async function readPharmacy(pharmacyId) {
  const s = await getDoc(pharmacyRef(pharmacyId));
  return s.exists() ? s.data() : {};
}

/** Merge-patch the pharmacy profile doc (e.g. shared taxRate). */
export function updatePharmacy(pharmacyId, patch) {
  return setDoc(pharmacyRef(pharmacyId), patch, { merge: true });
}

/**
 * One-shot getDocs that NEVER blocks the UI when the network is down or flaky.
 *
 * Plain getDocs() tries the server first; offline it usually falls back to the
 * cache, but on a *flaky* connection (browser thinks it's online, but requests
 * hang) it can stall for a long time. So we race the server read against a short
 * timeout and, on timeout OR any error, serve whatever is in the local
 * IndexedDB cache. The persistent cache means this returns real data offline —
 * only a truly empty cache yields an empty result.
 */
async function getDocsResilient(q, { timeoutMs = 3500 } = {}) {
  try {
    const snap = await Promise.race([
      getDocs(q),
      new Promise((_, reject) => setTimeout(() => reject(new Error("getDocs-timeout")), timeoutMs)),
    ]);
    return snap;
  } catch (_e) {
    // Offline / slow / unavailable → read straight from cache. If the cache is
    // empty this still resolves (with zero docs) rather than throwing.
    return getDocsFromCache(q);
  }
}

/** One-shot read of a collection (e.g. for reports). Offline-safe (cache fallback). */
export async function readAll(pharmacyId, sub, constraints = []) {
  const q = constraints.length
    ? query(colRef(pharmacyId, sub), ...constraints)
    : colRef(pharmacyId, sub);
  const snap = await getDocsResilient(q);
  // See watch(): id last so the stored numeric `id` can't shadow the doc id.
  return snap.docs.map((d) => ({ ...d.data(), id: d.id }));
}

/**
 * True if ANY document in `sub` stores `field` as a Firestore Timestamp instead
 * of an ISO string. Firestore orders by type first, so a Timestamp operand only
 * matches Timestamp-typed values — if this finds one, a *string* range query
 * (used to load just a date window) would silently skip those docs. Callers use
 * this to decide when they MUST fall back to a full read for correctness.
 * Fails safe: returns true on any error (e.g. offline) so speed never trumps
 * completeness on financial data.
 */
export async function hasTimestampField(pharmacyId, sub, field = "createdAt") {
  try {
    const snap = await getDocs(query(colRef(pharmacyId, sub), where(field, ">=", Timestamp.fromMillis(0)), qlimit(1)));
    return !snap.empty;
  } catch {
    return true;
  }
}

// Every collection under a pharmacy — used to warm the offline cache.
const ALL_COLLECTIONS = [
  "drugs", "batches", "suppliers", "patients", "sales", "purchases", "returns",
  "stock_adjustments", "customer_payments", "prescriptions", "expenses", "staff",
];

/**
 * Warm the local cache for OFFLINE use: fetch the pharmacy doc + every collection
 * FROM THE SERVER so all data is available after the network is cut. Per-collection
 * failures are ignored (e.g. a role that can't read one). Call this while online,
 * BEFORE disabling the network. onProgress(done, total, collection).
 */
export async function prefetchOffline(pharmacyId, onProgress = () => {}) {
  try { await getDoc(pharmacyRef(pharmacyId)); } catch {}
  let done = 0;
  for (const c of ALL_COLLECTIONS) {
    try { await getDocs(colRef(pharmacyId, c)); } catch (e) { /* ignore per-collection */ }
    onProgress(++done, ALL_COLLECTIONS.length, c);
  }
}

/* ---------------- writes ----------------
 * Documents mirror the app's Isar toMap() wire shape: an explicit string doc id
 * that is ALSO stored in a `firestoreId` field, a local int `id`, ISO date
 * strings, and an `isDirty` flag. Page modules build the per-collection map
 * (mirroring *_isar.dart); this layer just adds id plumbing and writes it.
 * Dates must already be ISO strings — use toIso() when building `data`. */

/**
 * Settle a Firestore write by its LOCAL completion, not the server round-trip.
 *
 * IMPORTANT Firestore behaviour: offline, a write Promise (setDoc / updateDoc /
 * batch.commit / runTransaction…) stays PENDING until the device reconnects —
 * even though the change is already applied to the local cache and queued for
 * sync. Awaiting it directly freezes the UI (spinner never stops, no success
 * toast) while the data is actually saved. So we race the write against a short
 * timeout and report "queued" if it doesn't ack quickly.
 *
 * - Resolves { synced: true }  → the write reached the server (online).
 * - Resolves { synced: false } → still pending after timeout (offline/slow);
 *                                it's saved locally and will sync on reconnect.
 * - Rejects                    → the write FAILED fast (e.g. permission/rules);
 *                                callers should surface this as an error.
 *
 * @param {Promise} promise a Firestore write promise
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<{ synced: boolean }>}
 */
export function commitLocal(promise, { timeoutMs = 1500 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve({ synced: false }); }
    }, timeoutMs);
    promise.then(
      () => { if (!settled) { settled = true; clearTimeout(timer); resolve({ synced: true }); } },
      (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } }
    );
  });
}

/**
 * Create a doc with a generated uuid id. Returns the id. Stamps the matching
 * `firestoreId` field; `isDirty:false` because a direct web write is already
 * "synced" (the app's queue uses isDirty for its own pending state).
 */
export async function create(pharmacyId, sub, data) {
  assertWritable();
  const id = data.firestoreId || uuid();
  await setDoc(docRef(pharmacyId, sub, id), {
    id: data.id ?? Date.now(),
    ...data,
    firestoreId: id,
    isDirty: false,
  });
  return id;
}

/** Create/replace a doc at a known id (keeps firestoreId in sync). */
export function put(pharmacyId, sub, id, data, { merge = true } = {}) {
  assertWritable();
  return setDoc(docRef(pharmacyId, sub, id), { ...data, firestoreId: id }, { merge });
}

/** Patch fields on a doc. Caller passes ISO strings for any dates. */
export function update(pharmacyId, sub, id, patch) {
  assertWritable();
  return updateDoc(docRef(pharmacyId, sub, id), patch);
}

/** Soft delete — never hard delete (set isActive=false). Drugs only. */
export function softDelete(pharmacyId, sub, id) {
  assertWritable();
  return updateDoc(docRef(pharmacyId, sub, id), { isActive: false });
}

/** Atomic stock change via FieldValue.increment (e.g. restock). */
export function adjustStock(pharmacyId, drugId, delta, extra = {}) {
  assertWritable();
  return updateDoc(docRef(pharmacyId, "drugs", drugId), {
    stockQuantity: increment(delta),
    ...extra,
  });
}

/**
 * Run an atomic transaction. Used by POS so the sale write AND every line-item
 * stock decrement commit together, with oversell protection (REFERENCE §5.6).
 * `fn` receives the Firestore `transaction` object and helper refs.
 * NOTE: transactions require connectivity (they round-trip). For offline POS we
 * use commitSale() instead.
 */
export function txn(fn) {
  assertWritable();
  return runTransaction(db, (transaction) => fn(transaction, { docRef, colRef, pharmacyRef }));
}

/**
 * Commit a sale + decrement each line's drug stock as ONE atomic writeBatch.
 * A writeBatch is all-or-nothing AND works offline (queued, replayed atomically),
 * so sales can be entered offline. Oversell is checked against cached stock in
 * the page before calling this (a batch can't read). Stock uses FieldValue
 * .increment so concurrent decrements from app/web compose correctly.
 *   items: [{ drugId, quantity }, ...]
 */
export function commitSale(pharmacyId, saleId, salePayload, items, batchOps = []) {
  assertWritable();
  const b = writeBatch(db);
  b.set(docRef(pharmacyId, "sales", saleId), { ...salePayload, firestoreId: saleId });
  const now = new Date().toISOString();
  for (const it of items) {
    if (!it.drugId) continue;
    b.update(docRef(pharmacyId, "drugs", it.drugId), {
      stockQuantity: increment(-Math.abs(it.quantity || 0)),
      lastSyncedAt: now,
    });
  }
  // Decrement the FEFO-allocated batches so the app's per-batch stock matches.
  for (const op of batchOps) {
    if (!op.batchId || !op.quantity) continue;
    b.update(docRef(pharmacyId, "batches", op.batchId), {
      quantity: increment(-Math.abs(op.quantity)),
      lastSyncedAt: now,
    });
  }
  return b.commit();
}

/**
 * Commit a purchase (goods received): write the purchase doc AND add each line's
 * quantity to the drug's stock, refreshing its cost price (and batch/expiry if
 * given). Atomic writeBatch, offline-capable. items: [{drugId, quantity, costPrice, batchNumber?, expiryDate?}].
 */
export function commitPurchase(pharmacyId, purchaseId, payload, items) {
  assertWritable();
  const b = writeBatch(db);
  b.set(docRef(pharmacyId, "purchases", purchaseId), { ...payload, firestoreId: purchaseId });
  const now = new Date().toISOString();
  for (const it of items) {
    if (!it.drugId) continue;
    const qty = Math.abs(Number(it.quantity) || 0);
    // Create a real stock batch (so the app's FEFO can consume this stock).
    const batch = newBatch(it.drugId, it.drugName, {
      batchNumber: it.batchNumber, expiryDate: it.expiryDate, manufactureDate: it.manufactureDate,
      quantity: qty, costPrice: it.costPrice, sellingPrice: it.sellingPrice,
      supplierId: payload.supplierId, purchaseOrderId: purchaseId,
    });
    b.set(docRef(pharmacyId, "batches", batch.firestoreId), batch);
    // Cached aggregate + latest price on the drug.
    const patch = { stockQuantity: increment(qty), lastSyncedAt: now };
    if (it.costPrice != null && it.costPrice !== "") patch.unitPrice = Number(it.costPrice) || 0;
    if (it.batchNumber) patch.batchNumber = it.batchNumber;
    if (it.expiryDate) patch.expiryDate = toIso(it.expiryDate);
    b.update(docRef(pharmacyId, "drugs", it.drugId), patch);
  }
  return b.commit();
}

/**
 * Restock one drug from the catalog: create a batch AND bump the cached drug
 * stock, atomically. opts: { quantity, costPrice?, batchNumber?, expiryDate?,
 * supplierId? }.
 */
export function commitRestock(pharmacyId, drugId, drugName, opts) {
  assertWritable();
  const b = writeBatch(db);
  const batch = newBatch(drugId, drugName, opts);
  b.set(docRef(pharmacyId, "batches", batch.firestoreId), batch);
  const patch = { stockQuantity: increment(batch.quantity), lastSyncedAt: new Date().toISOString() };
  if (opts.costPrice != null && opts.costPrice !== "") patch.unitPrice = Number(opts.costPrice) || 0;
  if (opts.batchNumber) patch.batchNumber = opts.batchNumber;
  if (opts.expiryDate) patch.expiryDate = toIso(opts.expiryDate);
  b.update(docRef(pharmacyId, "drugs", drugId), patch);
  return b.commit();
}

/**
 * Record a stock adjustment (write-off / correction): logs it + applies a signed
 * delta to the drug. Also keeps batches in sync: `newBatchDoc` (for additions)
 * is created, and `batchOps` (signed per-batch deltas, for FEFO removals)
 * are applied.
 */
export function recordAdjustment(pharmacyId, adjId, payload, { batchOps = [], newBatchDoc = null } = {}) {
  assertWritable();
  const b = writeBatch(db);
  const now = new Date().toISOString();
  b.set(docRef(pharmacyId, "stock_adjustments", adjId), { ...payload, firestoreId: adjId });
  b.update(docRef(pharmacyId, "drugs", payload.drugId), {
    stockQuantity: increment(Number(payload.quantity) || 0),
    lastSyncedAt: now,
  });
  if (newBatchDoc) b.set(docRef(pharmacyId, "batches", newBatchDoc.firestoreId), newBatchDoc);
  for (const op of batchOps) {
    if (!op.batchId || !op.quantity) continue;
    b.update(docRef(pharmacyId, "batches", op.batchId), {
      quantity: increment(Number(op.quantity) || 0),
      lastSyncedAt: now,
    });
  }
  return b.commit();
}

/** Process a return: write the return doc, restock returned items, mark the sale returned. */
export function commitReturn(pharmacyId, returnId, payload, items, batchOps = []) {
  assertWritable();
  const b = writeBatch(db);
  b.set(docRef(pharmacyId, "returns", returnId), { ...payload, firestoreId: returnId });
  const now = new Date().toISOString();
  for (const it of items) {
    if (!it.drugId || !it.quantity) continue;
    b.update(docRef(pharmacyId, "drugs", it.drugId), { stockQuantity: increment(Math.abs(it.quantity)), lastSyncedAt: now });
  }
  // Restock the exact source batches the sale drew from, when known.
  for (const op of batchOps) {
    if (!op.batchId || !op.quantity) continue;
    b.update(docRef(pharmacyId, "batches", op.batchId), { quantity: increment(Math.abs(op.quantity)), lastSyncedAt: now });
  }
  if (payload.saleId) {
    b.update(docRef(pharmacyId, "sales", payload.saleId), {
      returned: true,
      // Accumulate refunded money so the app's netTotal (total − returnedTotal)
      // matches a return recorded from the web.
      returnedTotal: increment(Number(payload.total) || 0),
      updatedAt: now,
    });
  }
  return b.commit();
}
