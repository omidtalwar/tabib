/**
 * Trial / subscription status — client-side MVP.
 *
 * A pharmacy gets a free trial (TRIAL_DAYS) that is SEEDED on first boot as a
 * `trialEndsAt` timestamp on its pharmacies/{id} doc, so the window is fixed at
 * signup time. When the trial ends (checked against the device clock) the app
 * switches to READ-ONLY: reads still work from cache, but every write is blocked
 * centrally in repo.js (see setReadOnly/assertWritable). Firestore security rules
 * still protect the raw data server-side — this layer is UX, not the sole guard.
 *
 * Pharmacy-doc fields (all optional; their absence means "not yet seeded"):
 *   subscriptionStatus : "trial" | "active" | "expired"   — advisory label
 *   trialStartAt       : ISO string  — when the trial began
 *   trialEndsAt        : ISO string  — when read-only kicks in
 *   paidUntil          : ISO string  — set when the pharmacy pays; overrides trial
 *
 * These fields live on the pharmacy doc, so they are already covered by backup /
 * restore. Keep them in sync with the Flutter app's pharmacy model.
 */
import { updatePharmacy, toDate } from "./repo.js";

// Trial length in days. The window is stored per-pharmacy as trialEndsAt, so
// changing this only affects pharmacies seeded AFTER the change.
export const TRIAL_DAYS = 7;
const DAY = 86400000;

/**
 * Resolve a pharmacy doc + the device clock into a status:
 *   { state, daysLeft, endsAt }
 *   state: "active"   — paid / explicitly active (no lockout)
 *          "trial"    — inside the trial window
 *          "expired"  — trial window passed → read-only
 *          "unseeded" — no trial fields yet → caller should seed
 */
export function trialStatus(doc = {}) {
  const now = Date.now();
  const paidUntil = toDate(doc.paidUntil);
  if (doc.subscriptionStatus === "active" || (paidUntil && paidUntil.getTime() > now)) {
    return { state: "active", daysLeft: paidUntil ? Math.ceil((paidUntil.getTime() - now) / DAY) : Infinity, endsAt: paidUntil };
  }
  const endsAt = toDate(doc.trialEndsAt);
  if (!endsAt) return { state: "unseeded", daysLeft: TRIAL_DAYS, endsAt: null };
  const daysLeft = Math.ceil((endsAt.getTime() - now) / DAY);
  return { state: daysLeft > 0 ? "trial" : "expired", daysLeft, endsAt };
}

/** True when the given status must lock the app to read-only. */
export function isExpired(status) {
  return status.state === "expired";
}

/**
 * Seed the trial window if the pharmacy has no trial/subscription yet. Returns
 * the resulting status. Safe to call on every boot — it only writes the first
 * time (when state is "unseeded"). Offline, the write is queued by the Firestore
 * cache and the local snapshot reflects it immediately, so the trial still
 * starts now and syncs on reconnect.
 */
export async function ensureTrial(pid, doc = {}) {
  const status = trialStatus(doc);
  if (status.state !== "unseeded") return status;
  const start = new Date();
  const ends = new Date(start.getTime() + TRIAL_DAYS * DAY);
  try {
    await updatePharmacy(pid, {
      subscriptionStatus: "trial",
      trialStartAt: start.toISOString(),
      trialEndsAt: ends.toISOString(),
    });
  } catch (e) {
    // Best-effort: if the seed write fails we still treat this boot as a fresh
    // trial; the next boot will retry the seed.
    console.warn("trial: seed failed", e);
  }
  return { state: "trial", daysLeft: TRIAL_DAYS, endsAt: ends };
}
