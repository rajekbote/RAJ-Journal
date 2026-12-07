// Login shared by both edge functions.
// The owner creates the password in the app with a one-time setup code. Only a salted hash is kept, in Netlify's private storage.
import { APP_NAME, SETUP_HASH } from "./app.js";
import { getStore } from "./blobs.js";

const DAYS = 365;
const ROUNDS = 20000;
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const random = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const KEY = "login-" + SETUP_HASH.slice(0, 16); // a new setup code starts a fresh password
let cached = null;

async function store(fn) {
  try { return await fn(getStore({ name: "app-login", consistency: "strong" })); }
  catch (e) {
    if (e && e.name === "BlobsConsistencyError") return fn(getStore("app-login"));
    throw e;
  }
}
// { salt, hash, secret }, or null while no password has been created. Storage errors are thrown, so the app stays locked.
async function record() {
  if (!cached) cached = await store((s) => s.get(KEY, { type: "json" }));
  return cached;
}
async function sign(secret, text) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}
async function hashPassword(pw, salt) {
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: ROUNDS }, key, 256));
}
function same(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function cookie(rec) {
  const exp = Date.now() + DAYS * 864e5;
  return `__Host-unlock=${exp}.${await sign(rec.secret, APP_NAME + "|" + exp)}; Path=/; Max-Age=${DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`;
}

export async function unlocked(request) {
  const m = (request.headers.get("cookie") || "").match(/(?:^|;\s*)__Host-unlock=(\d+)\.([0-9a-f]{64})(?:;|$)/);
  if (!m || Number(m[1]) < Date.now()) return false;
  const rec = await record();
  return Boolean(rec) && same(m[2], await sign(rec.secret, APP_NAME + "|" + m[1]));
}

// Returns { cookie } when accepted, or { error }.
export async function logIn(pw) {
  const rec = await record();
  if (!rec || !pw || !same(await hashPassword(pw, rec.salt), rec.hash)) return { error: "Wrong password. Please try again." };
  return { cookie: await cookie(rec) };
}
export async function setUp(code, pw, again) {
  if (await record()) return { error: "A password is already set. Please log in." };
  const given = hex(await crypto.subtle.digest("SHA-256", enc.encode(code.trim().toLowerCase())));
  if (!same(given, SETUP_HASH)) return { error: "That setup code is not right. Open your setup link again." };
  if (pw !== again) return { error: "The two passwords don't match." };
  if (pw.length < 10 || pw.length > 200) return { error: "Please use at least 10 characters." };
  const plain = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (plain(pw) === plain(APP_NAME)) return { error: "Please don't use the app name as the password." };
  const salt = random(16);
  const rec = { salt, hash: await hashPassword(pw, salt), secret: random(32) };
  const res = await store((s) => s.setJSON(KEY, rec, { onlyIfNew: true }));
  if (!res || res.modified !== true) return { error: "A password is already set. Please log in." };
  cached = rec;
  return { cookie: await cookie(rec) };
}

export async function page(error = "") {
  const ready = Boolean(await record());
  const user = `<input class="u" type="text" name="username" value="${APP_NAME}" autocomplete="username" tabindex="-1" aria-hidden="true" readonly>`;
  const login = `<form method="post" action="/__login">${user}
<label for="p">Enter password</label><input class="t" id="p" type="password" name="password" autocomplete="current-password" required autofocus>
<button type="submit">Unlock</button></form><p class="n">You only need to do this once on this device.</p>`;
  const setup = `<p class="s">Create your password</p><form method="post" action="/__login">${user}
<div id="cd"><label for="c">Setup code</label><input class="t" id="c" type="text" name="code" autocomplete="off" autocapitalize="none" spellcheck="false" required></div>
<label for="p">New password (10 or more characters)</label><input class="t" id="p" type="password" name="password" autocomplete="new-password" minlength="10" required>
<label for="q">Type it again</label><input class="t" id="q" type="password" name="again" autocomplete="new-password" minlength="10" required>
<button type="submit">Save and unlock</button></form>
<script>(function(){var k=location.hash.match(/^#setup=([a-z0-9-]+)$/i),c=document.getElementById("c");try{if(k)sessionStorage.setItem("setup",k[1]);var v=k?k[1]:sessionStorage.getItem("setup");if(v){c.value=v;document.getElementById("cd").style.display="none"}}catch(e){if(k)c.value=k[1]}})()</script>`;
  return html(`<h1>${APP_NAME}</h1>${error ? `<p class="e" role="alert">${error}</p>` : ""}${ready ? login : setup}`, 401);
}
export const trouble = () => html(`<h1>${APP_NAME}</h1><p class="e" role="alert">Login isn't available right now. Please try again in a minute.</p>`, 503);

function html(body, status) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow"><meta name="theme-color" content="#10141c"><title>${APP_NAME}</title><style>
*{box-sizing:border-box}html,body{min-height:100%;height:100%;margin:0}
body{display:grid;place-items:center;padding:24px;background:#10141c;color:#eef2f8;font:16px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:340px}h1{margin:0 0 24px;font-size:36px;line-height:1.1;font-weight:800;letter-spacing:-.5px;text-align:center}
label{display:block;margin:14px 0 8px;color:#a9b6c9}
.t{width:100%;padding:15px 16px;font-size:17px;color:#fff;background:#1a212d;border:1px solid #35415a;border-radius:12px}
.t:focus{outline:2px solid #4c9dff;outline-offset:1px}
button{width:100%;margin-top:18px;padding:15px;font-size:17px;font-weight:700;color:#fff;background:#1f6fe5;border:0;border-radius:12px}
.u{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}.s{margin:-10px 0 12px;text-align:center;font-size:18px;color:#c9d4e4}
.e{margin:0 0 16px;padding:11px 14px;border-radius:10px;background:#48191f;color:#ffc9cd}.n{margin:18px 0 0;text-align:center;font-size:14px;color:#8d9bb0}
</style></head><body><main>${body}</main></body></html>`, { status, headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow",
    "x-frame-options": "DENY", "referrer-policy": "no-referrer" } });
}
