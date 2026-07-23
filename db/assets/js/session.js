/**
 * Auth session + claims. The signed-in user's pharmacy and role come from the
 * ID token's custom claims ({ pharmacyId, role }), set server-side by the
 * setPharmacyClaim / createPharmacyStaff Cloud Functions. The URL never grants
 * access — Firestore rules enforce the claim.
 */

import { auth } from "./firebase.js";
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
  setPersistence,
  browserLocalPersistence,
  browserSessionPersistence,
  sendPasswordResetEmail,
  GoogleAuthProvider,
  signInWithPopup,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";

/** @typedef {{ uid:string, email:string|null, pharmacyId:string|null, role:string|null }} Session */

let _session = null;
const _listeners = new Set();

/**
 * Offline claims cache. Firebase ID tokens expire after ~1 hour; once expired,
 * getIdTokenResult() must hit the network to refresh and THROWS offline
 * (auth/network-request-failed). That used to kill the offline boot with the
 * "connect to the internet" screen. So on every successful token read we stash
 * the claims we need (pharmacyId, role) keyed by uid, and fall back to them when
 * a refresh fails offline — letting the app open offline indefinitely. (Offline
 * reads come from the local cache and don't check rules; queued writes validate
 * on reconnect, when the token refreshes for real.)
 */
const CLAIMS_KEY = "tabib_claims";
function readCachedClaims(uid) {
  try {
    const all = JSON.parse(localStorage.getItem(CLAIMS_KEY) || "{}");
    return all[uid] || null;
  } catch { return null; }
}
function writeCachedClaims(uid, claims) {
  try {
    const all = JSON.parse(localStorage.getItem(CLAIMS_KEY) || "{}");
    all[uid] = { pharmacyId: claims.pharmacyId ?? null, role: claims.role ?? null };
    localStorage.setItem(CLAIMS_KEY, JSON.stringify(all));
  } catch {}
}

/** Subscribe to session changes. Returns an unsubscribe fn. Fires immediately. */
export function onSession(cb) {
  _listeners.add(cb);
  cb(_session);
  return () => _listeners.delete(cb);
}

export function currentSession() {
  return _session;
}

function emit() {
  for (const cb of _listeners) cb(_session);
}

/** Sign in. `remember` = LOCAL persistence, else SESSION (cleared on tab close). */
export async function login(email, password, remember = true) {
  await setPersistence(
    auth,
    remember ? browserLocalPersistence : browserSessionPersistence
  );
  await signInWithEmailAndPassword(auth, email, password);
  // onAuthStateChanged will refresh _session with claims.
}

/**
 * Sign in with Google via POPUP. Recommended when authDomain differs from the
 * app's domain (tabib-01.firebaseapp.com vs www.tabib.af): popup keeps the
 * session on the app origin and avoids the cross-site storage that breaks
 * signInWithRedirect (especially in incognito). The COOP header
 * `same-origin-allow-popups` (db/.htaccess) lets the popup complete.
 */
export async function loginWithGoogle(remember = true) {
  await setPersistence(
    auth,
    remember ? browserLocalPersistence : browserSessionPersistence
  );
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  await signInWithPopup(auth, provider);
  // onAuthStateChanged refreshes _session with claims.
}

export async function logout() {
  await signOut(auth);
}

export function resetPassword(email) {
  return sendPasswordResetEmail(auth, email);
}

/** Force a fresh ID token (after claims change) and re-read the session. */
export async function refreshClaims() {
  if (!auth.currentUser) return null;
  const res = await auth.currentUser.getIdTokenResult(true);
  _session = toSession(auth.currentUser, res.claims);
  emit();
  return _session;
}

function toSession(user, claims) {
  return {
    uid: user.uid,
    email: user.email,
    photoURL: user.photoURL ?? null,
    displayName: user.displayName ?? null,
    pharmacyId: claims.pharmacyId ?? null,
    role: claims.role ?? null,
  };
}

// Single source of truth for auth state across the app.
onAuthStateChanged(auth, async (user) => {
  if (!user) {
    _session = null;
    emit();
    return;
  }
  let claims;
  try {
    const res = await user.getIdTokenResult();
    claims = res.claims;
    if (claims.pharmacyId) writeCachedClaims(user.uid, claims);
  } catch {
    // Offline with an expired token: keep working from the last-known claims
    // instead of throwing (which would leave the session unset).
    claims = readCachedClaims(user.uid) || {};
  }
  _session = toSession(user, claims);
  emit();
});

/**
 * Guard for protected pages: resolves to a Session that HAS a pharmacyId, or
 * redirects. Used by app.html before rendering the shell.
 *   - not signed in            -> redirect to login
 *   - signed in, no pharmacyId -> reject ("account not linked to a pharmacy")
 */
export async function requirePharmacySession({ loginUrl = "./index.html" } = {}) {
  // Wait for Firebase to finish restoring any persisted session. Without this,
  // auth.currentUser is transiently null at page load and we'd bounce to login
  // → login bounces back → redirect loop.
  await auth.authStateReady();

  const user = auth.currentUser;
  if (!user) {
    window.location.replace(loginUrl);
    return new Promise(() => {}); // never resolves; page is navigating away
  }

  // Force-refresh the ID token so a newly-granted custom claim (pharmacyId/role)
  // is picked up — but force-refresh needs the network. Offline (or on a flaky
  // network) it can HANG instead of failing fast, which would freeze the boot
  // splash forever. So race it against a short timeout and fall back to the
  // cached token, which is a local read and resolves instantly.
  let claims = null;
  try {
    const res = await Promise.race([
      user.getIdTokenResult(true),
      new Promise((_, reject) => setTimeout(() => reject(new Error("token-refresh-timeout")), 4000)),
    ]);
    claims = res.claims;
  } catch (e) {
    // Force-refresh failed/timed out. Try the still-cached token (no network if
    // it hasn't expired yet).
    try {
      const res = await user.getIdTokenResult();
      claims = res.claims;
    } catch (e2) {
      // Token EXPIRED and we're offline → the SDK can't refresh it. Fall back to
      // the claims cached on a previous successful boot so the app still opens
      // offline instead of dying on the "connect to the internet" screen.
      claims = readCachedClaims(user.uid);
    }
  }
  // Persist good claims for future offline boots; use the cache as a last resort.
  if (claims && claims.pharmacyId) writeCachedClaims(user.uid, claims);
  else claims = claims || readCachedClaims(user.uid) || {};
  const s = {
    uid: user.uid,
    email: user.email,
    photoURL: user.photoURL ?? null,
    displayName: user.displayName ?? null,
    pharmacyId: claims.pharmacyId ?? null,
    role: claims.role ?? null,
  };
  _session = s;
  return s.pharmacyId ? s : { ...s, unlinked: true };
}
