/**
 * router.js — hash router. Routes look like #/p/{pharmacyId}/{page}/{rest...}.
 * The pharmacyId segment is COSMETIC; access is enforced by Firestore rules
 * against the user's claim. The router ignores any pharmacyId that doesn't match
 * the session and rewrites it, so the URL can't be used to reach another
 * pharmacy's data.
 *
 * Each page module lives in ./pages/{page}.js and exports:
 *     export default function render(outlet, ctx) { ... return cleanup? }
 * where ctx = { pharmacyId, session, params:[...], setTitle(fn) }.
 */

import { t } from "./i18n.js";

const PAGES = [
  "dashboard", "drugs", "inventory", "sales",
  "prescriptions", "patients", "suppliers", "purchases", "expenses", "reports", "support", "settings",
];
const DEFAULT_PAGE = "dashboard";

// Owner-only pages (financial / management). Staff (cashier) don't see these.
const STAFF_HIDDEN = new Set(["suppliers", "purchases", "expenses", "reports"]);
export function allowedFor(role) {
  return role === "admin" ? PAGES.slice() : PAGES.filter((p) => !STAFF_HIDDEN.has(p));
}

let _ctxBase = null;       // { session, pharmacyId }
let _outlet = null;
let _onNavigate = null;    // cb(page) for sidebar highlight + title
let _cleanup = null;
let _navSeq = 0;           // guards against a slow page painting over a newer one

// A shimmer skeleton shown the instant a page starts loading, so navigation
// never flashes blank (or, worse, the previous page's leftovers). Generic on
// purpose: a title bar + a grid of cards works as a placeholder for every page.
function skeleton() {
  const wrap = document.createElement("div");
  wrap.className = "space-y-5";
  wrap.innerHTML =
    '<div class="flex items-center justify-between gap-3">'
    + '<div class="sk sk-line" style="width:170px;height:22px"></div>'
    + '<div class="flex gap-2"><div class="sk sk-chip"></div><div class="sk sk-chip"></div></div>'
    + '</div>'
    + '<div class="sk-grid">'
    + Array.from({ length: 8 }).map(() => '<div class="sk sk-card"></div>').join("")
    + '</div>';
  return wrap;
}

export function startRouter({ outlet, session, pharmacyId, onNavigate }) {
  _outlet = outlet;
  _ctxBase = { session, pharmacyId: pharmacyId || session.pharmacyId };
  _onNavigate = onNavigate;
  window.addEventListener("hashchange", handle);
  handle();
}

export function navigate(page, ...rest) {
  const pid = _ctxBase.pharmacyId;
  location.hash = `#/p/${pid}/${page}${rest.length ? "/" + rest.join("/") : ""}`;
}

function parseHash() {
  // #/p/{pid}/{page}/{...rest}
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (parts[0] !== "p") return { page: DEFAULT_PAGE, params: [] };
  return { urlPid: parts[1], page: parts[2] || DEFAULT_PAGE, params: parts.slice(3) };
}

async function handle() {
  const { urlPid, page, params } = parseHash();
  const pid = _ctxBase.pharmacyId;

  // Normalize: enforce the active pharmacyId + a page this role may open.
  const allowed = allowedFor(_ctxBase.session.role);
  const safePage = allowed.includes(page) ? page : DEFAULT_PAGE;
  if (urlPid !== pid || !allowed.includes(page)) {
    location.replace(`#/p/${pid}/${safePage}`);
    return;
  }

  const seq = ++_navSeq;
  if (typeof _cleanup === "function") { try { _cleanup(); } catch {} _cleanup = null; }
  _outlet.replaceChildren(skeleton());   // instant shimmer feedback
  _onNavigate && _onNavigate(safePage);

  try {
    const mod = await import(`./pages/${safePage}.js`);
    if (seq !== _navSeq) return;          // a newer navigation superseded us
    _outlet.replaceChildren();            // clear the skeleton before the page mounts
    const ctx = { pharmacyId: pid, session: _ctxBase.session, params };
    const cleanup = await mod.default(_outlet, ctx);
    if (seq !== _navSeq) {                 // superseded while the page was mounting
      if (typeof cleanup === "function") { try { cleanup(); } catch {} }
      return;
    }
    _cleanup = cleanup;
  } catch (err) {
    if (seq !== _navSeq) return;
    console.error(`route(${safePage})`, err);
    _outlet.replaceChildren();
    const div = document.createElement("div");
    div.className = "card";
    div.innerHTML = `<p class="font-semibold text-danger">${t("app.pageFailed")}</p>
      <p class="mt-1 text-sm text-soft">${t("app.pageFailedHint")}</p>`;
    _outlet.append(div);
  }
}

export { PAGES };
