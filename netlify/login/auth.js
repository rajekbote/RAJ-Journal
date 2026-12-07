// Shared by both edge functions. The owner chose a simple default password.
// To use a stronger one, set SITE_PASSWORD in Netlify and redeploy; it replaces the default.
import { APP_NAME } from "./app-name.js";

const COOKIE = "__Host-unlock";
const DAYS = 365;
const enc = new TextEncoder();
const password = () => Netlify.env.get("SITE_PASSWORD") || "raj";
const tidy = (t) => password() === "raj" ? String(t).trim().toLowerCase() : String(t); // Raj, raj or RAJ

async function sign(secret, text) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function same(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Compares fixed-length hashes, so timing reveals nothing about the password.
export async function passwordOk(given) {
  const real = password();
  if (!real) return false;
  const k = crypto.randomUUID();
  return same(await sign(k, tidy(given)), await sign(k, real));
}

// The cookie holds an expiry and a signature made with the password. Changing the password signs everyone out.
export async function makeCookie() {
  const exp = Date.now() + DAYS * 864e5;
  const value = exp + "." + (await sign(password(), APP_NAME + "|" + exp));
  return `${COOKIE}=${value}; Path=/; Max-Age=${DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`;
}
export async function unlocked(request) {
  const real = password();
  if (!real) return false;
  const m = (request.headers.get("cookie") || "").match(/(?:^|;\s*)__Host-unlock=(\d+)\.([0-9a-f]{64})(?:;|$)/);
  if (!m || Number(m[1]) < Date.now()) return false;
  return same(m[2], await sign(real, APP_NAME + "|" + m[1]));
}

export function loginPage(error = "") {
  const ready = Boolean(password());
  const msg = ready ? error : "No password has been set for this app yet.";
  const form = `<form method="post" action="/__login">
<input class="u" type="text" name="username" value="${APP_NAME}" autocomplete="username" tabindex="-1" aria-hidden="true" readonly>
<label for="p">Enter password</label>
<input id="p" type="password" name="password" autocomplete="current-password" required autofocus>
<button type="submit">Unlock</button></form>
<p class="n">You only need to do this once on this device.</p>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow"><meta name="theme-color" content="#10141c">
<title>${APP_NAME}</title><style>
*{box-sizing:border-box}html,body{height:100%;margin:0}
body{display:grid;place-items:center;padding:24px;background:#10141c;color:#eef2f8;font:16px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:340px}
h1{margin:0 0 28px;font-size:36px;line-height:1.1;font-weight:800;letter-spacing:-.5px;text-align:center}
label{display:block;margin:0 0 8px;color:#a9b6c9}
input#p{width:100%;padding:15px 16px;font-size:17px;color:#fff;background:#1a212d;border:1px solid #35415a;border-radius:12px}
input#p:focus{outline:2px solid #4c9dff;outline-offset:1px}
button{width:100%;margin-top:14px;padding:15px;font-size:17px;font-weight:700;color:#fff;background:#1f6fe5;border:0;border-radius:12px}
.u{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}
.e{margin:0 0 16px;padding:11px 14px;border-radius:10px;background:#48191f;color:#ffc9cd}
.n{margin:18px 0 0;text-align:center;font-size:14px;color:#8d9bb0}
</style></head><body><main><h1>${APP_NAME}</h1>${msg ? `<p class="e" role="alert">${msg}</p>` : ""}${ready ? form : ""}</main></body></html>`;
  return new Response(html, { status: 401, headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow",
    "x-frame-options": "DENY", "referrer-policy": "no-referrer" } });
}
