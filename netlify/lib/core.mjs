// RJ Trade Journal: private sync. Each journal is opened by a random code; only the code's hash is stored.
// The EA's code (RJ…) can only send data and show the six numbers. It can never read a journal.
// Each phone gets its own key: PH… for the owner's phones, VW… for people it is shared with (trades, balance and news only).
// Nothing joins by itself: after the first phone, every new phone, viewer or MT5 account waits until the owner allows it.
import { createHash, randomInt } from "node:crypto";

const ALPHA = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const MAX_JOURNALS = 30; // protects the hosting allowance
const MAX_BODY = 1_500_000;
const PAIR_MS = 86_400_000; // the six numbers shown on the chart last 24 hours and work once
const TRY_MS = 600_000;
const MAX_TRIES = 30, MAX_TRIES_IP = 10; // guesses allowed per 10 minutes, everyone together and per connection

export const tidyCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const isCode = (c) => /^(RJ|SH|PH|VW)[2-9A-HJKMNP-Z]{12}$/.test(c);
const hash = (c) => createHash("sha256").update("rjtj|" + c).digest("hex");
const makeCode = (p) => p + Array.from({ length: 12 }, () => ALPHA[randomInt(ALPHA.length)]).join("");
export const showCode = (c) => c.slice(0, 2) + "-" + c.slice(2).match(/.{4}/g).join("-");

// Everything that can be shown on someone else's phone is stripped of markup here.
const txt = (v, n = 60) => String(v ?? "").replace(/[<>&"'`\\\u0000-\u001f]/g, "").slice(0, n);
const num = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const dig = (v) => String(v ?? "").replace(/\D/g, "").slice(0, 20);
const ym = (utc) => new Date(utc * 1000).toISOString().slice(0, 7);

function cleanTrade(t, login) {
  const utc = Math.round(num(t.utc)), ticket = dig(t.ticket);
  if (!ticket || utc < 946684800 || utc > 4102444800) return null;
  const side = ["BUY", "SELL", "DEP", "WD"].includes(t.side) ? t.side : null;
  if (!side) return null;
  return { ticket, login, utc, openTime: Math.round(num(t.openTime)), symbol: txt(t.symbol, 24), side, volume: num(t.volume), open: num(t.open), close: num(t.close),
    profit: num(t.profit), swap: num(t.swap), commission: num(t.commission), net: num(t.net), magic: Math.round(num(t.magic)), comment: txt(t.comment, 40), pos: dig(t.pos) };
}
function cleanNews(n) {
  const id = dig(n.id); if (!id) return null;
  return { id, utc: Math.round(num(n.utc)), cur: txt(n.cur, 4), imp: Math.max(0, Math.min(3, Math.round(num(n.imp)))), name: txt(n.name, 90), act: txt(n.act, 16), fc: txt(n.fc, 16), prev: txt(n.prev, 16), allDay: !!num(n.allDay), eff: Math.round(num(n.eff)) };
}

// older journals: turn sharing off, forget phones, and ask about the MT5 accounts if there is more than one
function upgrade(m) {
  if (m.v >= 2) return m;
  const logins = Object.keys(m.accounts || {});
  m.acc = {}; for (const l of logins) m.acc[l] = logins.length === 1 ? "ok" : "wait";
  m.v = 2; m.devices = {}; m.share = null; m.epoch = 1; delete m.linked;
  return m;
}
const owners = (m) => Object.values(m.devices).filter((d) => d.role === "own" && d.ok).length;
const pub = (h) => h.slice(0, 12);

// where and on what a phone connected from, for the device list (shown only to the owner)
function about(req) {
  let place = "";
  try { const g = JSON.parse(Buffer.from(req.headers.get("x-nf-geo") || "", "base64").toString()); place = [g.city, g.country?.code].filter(Boolean).join(", "); } catch {}
  const ua = req.headers.get("user-agent") || "";
  const os = /iPhone|iPad/.test(ua) ? "iOS " + ((ua.match(/OS (\d+[_\d]*)/) || [])[1] || "").replace(/_/g, ".") : /Android ([\d.]+)/.test(ua) ? "Android " + ua.match(/Android ([\d.]+)/)[1] : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "Mac" : "";
  const br = /Edg\//.test(ua) ? "Edge" : /CriOS|Chrome\//.test(ua) ? "Chrome" : /FxiOS|Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "";
  return { place: txt(place, 40), os: txt(os.trim(), 20), br };
}
const reply = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const fail = (error, status) => reply({ ok: false, error }, status);

export function makeHandler(store, now = () => Date.now(), opts = {}) {
  const ADMIN = String(opts.admin || "");
  const ADMIN_HASH = "d3a5d46b1f4300d2ef44318edd56e75bcc80ff99c110338058c1b093331af611"; // one-way fingerprint of the owner key (the key itself is not in the code)
  const isAdmin = (k) => !!k && ((ADMIN && String(k) === ADMIN) || hash(String(k)) === ADMIN_HASH);
  // Read, change and write back, retrying if something else wrote in between.
  async function edit(key, start, fn) {
    for (let i = 0; i < 8; i++) {
      const cur = await store.getWithMetadata(key, { type: "json" });
      const val = cur ? cur.data : start();
      if (val === null) return null;
      if (key.endsWith("/meta")) upgrade(val);
      const out = fn(val);
      if (out === false) return val;
      const r = await store.setJSON(key, val, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
      if (r.modified) return val;
      await new Promise((ok) => setTimeout(ok, 40 + Math.random() * 120));
    }
    throw new Error("busy");
  }
  const get = (key) => store.get(key, { type: "json" });

  // a terminal added to someone's app keeps its own code, which then points at that journal
  const idOf = async (code) => { const a = await get(`alias/${hash(code)}`); return a ? a.id : hash(code); };
  async function tryLimit(req) {
    const who = createHash("sha256").update("ip|" + (req.headers.get("x-nf-client-connection-ip") || "")).digest("hex").slice(0, 12);
    let ok = false;
    await edit("tries", () => ({ slot: 0, n: 0, ip: {} }), (t) => {
      const slot = Math.floor(now() / TRY_MS);
      if (t.slot !== slot) { t.slot = slot; t.n = 0; t.ip = {}; }
      ok = t.n < MAX_TRIES && (t.ip[who] || 0) < MAX_TRIES_IP;
      if (!ok) return false;
      t.n++; t.ip[who] = (t.ip[who] || 0) + 1;
    });
    return ok;
  }
  // six numbers -> the terminal's code, used once
  async function usePin(pin) {
    const key = `pair/${pin}`, p = await get(key);
    if (!p) return null;
    let won = false;
    await edit(key, () => null, (x) => { won = !x.used && x.exp > now(); if (!won) return false; x.used = true; });
    await store.delete(key);
    if (!won) return null;
    await edit(`${await idOf(p.code)}/meta`, () => null, (x) => { if (!x.pair || x.pair.pin !== pin) return false; x.pair = null; });
    return p.code;
  }
  const getMeta = async (id) => { const m = await get(`${id}/meta`); return m ? upgrade(m) : null; };
  // make a key for a phone. Returns [key, true if it must wait for the owner]
  async function addDevice(id, role, name, check, info = {}) {
    const key = makeCode(role === "own" ? "PH" : "VW"), h = hash(key);
    let wait = true, done = false, gone = [];
    const m = await edit(`${id}/meta`, () => null, (x) => {
      done = false; gone = [];
      if (check && !check(x)) return false;
      wait = role === "view";   // a code from your own MT5 panel connects straight away
      const pend = Object.entries(x.devices).filter(([, d]) => !d.ok).sort((a, b) => a[1].t - b[1].t);
      while (pend.length >= 5) { const [k] = pend.shift(); delete x.devices[k]; gone.push(k); }
      if (Object.keys(x.devices).length >= 20) return false;
      x.devices[h] = { name: txt(name, 30) || "Phone", role, ok: !wait, t: now(), seen: now(), ...info };
      x.pair = role === "own" ? null : x.pair; done = true;
    });
    if (!m || !done) return null;
    for (const k of gone) await store.delete(`dev/${k}`);
    await store.setJSON(`dev/${h}`, { id });
    return [showCode(key), wait];
  }
  async function saveTrades(id, list, keepOld) {
    const stamp = now(), by = {};
    for (const t of list) (by[ym(t.utc)] ||= []).push(t);
    const touched = {};
    for (const m of Object.keys(by)) {
      await edit(`${id}/t-${m}`, () => ({}), (map) => {
        let ch = false;
        for (const t of by[m]) {
          const o = map[t.ticket];
          if (o) {
            if (keepOld) continue;
            const { s, ...rest } = o;
            if (JSON.stringify(rest) === JSON.stringify(t)) continue;
          }
          map[t.ticket] = { ...t, s: stamp }; ch = true;
        }
        if (!ch) return false;
        touched[m] = stamp;
      });
    }
    return touched;
  }

  return async function handler(req) {
    try {
      const code = tidyCode(req.headers.get("x-code"));
      if (req.method === "POST") {
        const raw = await req.text();
        if (raw.length > MAX_BODY) return fail("too big", 413);
        let b; try { b = JSON.parse(raw); } catch { return fail("bad data", 400); }
        if (!b || typeof b !== "object") return fail("bad data", 400);

        // payment screenshot: stored under a long random id; the link goes to the owner by email
        if (b.type === "proof") {
          const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.img || ""));
          if (!m || m[2].length > 1_400_000) return fail("bad image", 400);
          const pid = Array.from({ length: 24 }, () => ALPHA[randomInt(ALPHA.length)]).join("");
          await store.setJSON(`proof/${pid}`, { type: m[1], d: m[2], t: now() });
          return reply({ ok: true, id: pid });
        }
        // owner tools for reviews (key kept in the hosting settings, never in the app)
        if (b.type === "admin") {
          if (!isAdmin(b.key)) return fail("not allowed", 403);
          const { blobs } = await store.list({ prefix: "review/" });
          if (b.rid) {
            const k = `review/${String(b.rid).replace(/[^a-f0-9]/g, "")}`;
            if (b.del) await store.delete(k); else await edit(k, () => null, (r) => { r.ok = !!b.ok; });
          }
          const all = [];
          for (const x of blobs) { const r = await get(x.key); if (r) all.push({ id: x.key.slice(7), ...r }); }
          return reply({ ok: true, reviews: all.sort((a, c) => c.t - a.t) });
        }
        if (b.type === "new") {
          let room = false;
          await edit("count", () => ({ n: 0 }), (c) => { room = c.n < MAX_JOURNALS; if (!room) return false; c.n++; });
          if (!room) return fail("journal is full", 403);
          const c = makeCode("RJ");
          await store.setJSON(`${hash(c)}/meta`, { created: now(), v: 2, months: {}, accounts: {}, acc: {}, devices: {}, epoch: 1, share: null }, { onlyIfNew: true });
          return reply({ ok: true, code: showCode(c) });
        }

        if (b.type === "redeem") { // a phone types the six numbers and gets the journal's code
          const pin = String(b.pin ?? "").replace(/\D/g, "");
          if (pin.length !== 6) return fail("wrong number", 404);
          if (!(await tryLimit(req))) return fail("too many tries", 429);
          const pc = await usePin(pin);
          if (!pc) return fail("wrong number", 404);
          const d = await addDevice(await idOf(pc), "own", b.name, null, about(req));
          return d ? reply({ ok: true, code: d[0], wait: d[1] }) : fail("wrong number", 404);
        }
        if (b.type === "ask") return fail("sharing is off", 401);   // sharing was removed
        if (b.type === "ask-old") {
          const sc = tidyCode(b.share); if (!/^SH/.test(sc) || !isCode(sc)) return fail("sharing is off", 401);
          const s = await get(`share/${hash(sc)}`); if (!s) return fail("sharing is off", 401);
          const d = await addDevice(s.id, "view", b.name, (m) => tidyCode(m.share) === sc);
          return d ? reply({ ok: true, code: d[0], wait: d[1] }) : fail("sharing is off", 401);
        }

        if (!isCode(code)) return fail("wrong code", 401);
        const ea = code.startsWith("RJ"), me = hash(code), dev = ea ? null : await get(`dev/${me}`);
        if (!ea && !dev) return fail("logged out", 401);
        const id = ea ? await idOf(code) : dev.id, metaKey = `${id}/meta`, meta = await getMeta(id);
        if (!meta) return fail(ea ? "wrong code" : "logged out", 401);
        if (ea !== ["sync", "news", "pair", "mine", "logout", "status", "devices", "kick", "limit", "live"].includes(b.type)) return fail("not allowed", 403);
        if (!ea) {
          const d = meta.devices[me];
          if (!d) return fail("logged out", 401);
          if (b.type === "leave") {
            await edit(metaKey, () => null, (m) => { delete m.devices[me]; });
            await store.delete(`dev/${me}`);
            return reply({ ok: true });
          }
          if (!d.ok) return fail("waiting", 403);
          if (d.role !== "own") return fail("not allowed", 403);
        }
        const dropDevices = async (test) => {
          let gone = [];
          await edit(metaKey, () => null, (m) => { gone = Object.keys(m.devices).filter((h) => test(h, m.devices[h])); for (const h of gone) delete m.devices[h]; if (!gone.length) return false; });
          for (const h of gone) await store.delete(`dev/${h}`);
        };
        const none = () => null;
        // app time limit (set on the MT5 panel): when it ends, sending stops and every phone is logged out
        const ended = meta.until > 0 && now() > meta.until;
        if (ended && Object.keys(meta.devices).length) await dropDevices(() => true);
        if (b.type === "limit") {
          const days = [5, 30, 60, 182, 0].includes(num(b.days)) ? num(b.days) : 0;
          const until = days ? now() + days * 86400000 : 0;
          await edit(metaKey, none, (m) => { m.until = until; });
          return reply({ ok: true, until: String(Math.round(until / 1000)) });
        }
        if (ended && ["sync", "news", "pair"].includes(b.type)) return fail("time ended", 403);

        if (b.type === "sync") {
          const a = b.acct || {}, login = dig(a.id);
          if (!login) return fail("bad data", 400);
          let st = meta.acc[login];
          if (!st) await edit(metaKey, none, (m) => { // a new MT5 account: only the first one joins by itself
            st = m.acc[login]; if (st) return false;
            const n = Object.keys(m.acc).length; st = n ? "wait" : "ok";
            if (n >= 20) return false;
            m.acc[login] = st; m.accounts[login] = { login, account: txt(a.label, 30), server: txt(a.server, 40) };
          });
          if (st !== "ok") return fail(st === "no" || st === "old" ? "removed" : "waiting", 403);
          const list = (Array.isArray(b.deals) ? b.deals : []).slice(0, 500).map((t) => cleanTrade(t, login)).filter(Boolean);
          const touched = list.length ? await saveTrades(id, list, false) : {};
          await edit(metaKey, none, (m) => {
            Object.assign(m.months, touched);
            if (m.acc[login] !== "ok") return;
            m.accounts[login] = { login, account: txt(a.label, 30), server: txt(a.server, 40), num: dig(a.num), nick: txt(a.nick, 40), currency: txt(a.currency, 6), balance: num(a.balance), equity: num(a.equity), floating: num(a.floating), lastSync: new Date(now()).toISOString() };
          });
          return reply({ ok: true, linked: owners(meta) > 0 });
        }
        if (b.type === "devices") { // MT5 panel: connected phones as  id|name|connected|last seen|place|os ; ...
          const clean = (v) => String(v ?? "").replace(/[|;"\\]/g, " ");
          const list = Object.entries(meta.devices).filter(([, d]) => d.ok).sort((a, b) => b[1].t - a[1].t)
            .map(([h, d]) => [pub(h), d.name, Math.round(d.t / 1000), Math.round((d.seen || d.t) / 1000), d.place || "", [d.os, d.br].filter(Boolean).join(" · ")].map(clean).join("|")).join(";");
          return reply({ ok: true, list, n: String(owners(meta)) });
        }
        if (b.type === "kick") { // MT5 panel: disconnect one phone
          if (meta.acc[dig(b.id)] !== "ok") return fail("not allowed", 403);
          await dropDevices((h) => pub(h) === String(b.dev || ""));
          return reply({ ok: true });
        }
        if (b.type === "live") { // open positions and floating, sent every few seconds while trades are open
          const a = b.acct || {}, l = dig(a.id);
          if (!l) return fail("bad data", 400);
          const st = meta.acc[l];
          if (st && st !== "ok") return fail(st === "no" || st === "old" ? "removed" : "waiting", 403);
          if (!st) return reply({ ok: true, skip: true });   // not synced yet
          const n2 = (v) => (Number.isFinite(+v) ? Math.round(+v * 100000) / 100000 : 0);
          const pos = (Array.isArray(b.pos) ? b.pos : []).slice(0, 200).map((p) => ({ t: dig(p.t), sym: txt(p.sym, 20), side: p.side === "SELL" ? "SELL" : "BUY", vol: n2(p.vol), open: n2(p.open), cur: n2(p.cur), sl: n2(p.sl), tp: n2(p.tp), pnl: n2(p.pnl), swap: n2(p.swap), time: num(p.time), magic: dig(p.magic) || "0", dg: Math.max(0, Math.min(8, num(p.dg))) }));
          await store.setJSON(`${id}/live-${l}`, { login: l, ts: now(), balance: n2(a.balance), equity: n2(a.equity), floating: n2(a.floating), margin: n2(a.margin), free: n2(a.free), level: n2(a.level), currency: txt(a.currency, 6), pos });
          return reply({ ok: true });
        }
        if (b.type === "status") { // for the MT5 panel: how many phones, viewers and waiting requests, and this account's name
          const ds = Object.values(meta.devices), l = dig(b.id), st = meta.acc[l] || "";
          let name = "";
          if (st === "ok") { const j = await get(`${id}/journal`); name = txt(j?.prefs?.am?.[l]?.n || meta.accounts[l]?.account || "", 30); }
          return reply({ ok: true, until: String(Math.round((meta.until || 0) / 1000)), phones: String(ds.filter((d) => d.ok && d.role === "own").length), viewers: String(ds.filter((d) => d.ok && d.role !== "own").length), waiting: String(ds.filter((d) => !d.ok).length + Object.values(meta.acc).filter((x) => x === "wait").length), st, name, linked: owners(meta) > 0 });
        }
        if (b.type === "mine") return reply({ ok: true, state: meta.acc[dig(b.id)] || "none", linked: owners(meta) > 0 });
        if (b.type === "logout") { // button on the MT5 panel
          if (meta.acc[dig(b.id)] !== "ok" && owners(meta)) return fail("not allowed", 403);
          await dropDevices(() => true);
          const old = meta.pair; await edit(metaKey, none, (m) => { m.share = null; m.pair = null; });
          if (old) await store.delete(`pair/${old.pin}`);
          return reply({ ok: true, linked: false });
        }
        if (b.type === "pair") { // the EA asks for six numbers to show. auto: only if no phone is connected yet; check: never makes new ones
          const show = (p, linked) => reply({ ok: true, pin: p ? p.pin : "", ttl: p ? String(Math.max(0, Math.round((p.exp - now()) / 1000))) : "0", linked });
          const linked = owners(meta) > 0;
          // an account the owner has not allowed never gets numbers, and an EA that does not say which account it is gets none while any is undecided
          const st = b.id ? meta.acc[dig(b.id)] || (Object.keys(meta.acc).length ? "wait" : "ok") : Object.values(meta.acc).every((x) => x === "ok") ? "ok" : "wait";
          if (st !== "ok") return show(null, linked);
          if (b.mode === "auto" && linked) return show(null, true);
          if (b.mode === "fresh" && meta.pair) { // New code: the old unused code stops working; connected phones stay connected
            await store.delete(`pair/${meta.pair.pin}`);
            await edit(metaKey, none, (m) => { m.pair = null; }); meta.pair = null;
          }
          if (meta.pair && meta.pair.exp > now() + (b.mode === "check" ? 0 : 30000)) return show(meta.pair, (owners(meta) > 0));
          if (b.mode === "check") return show(null, (owners(meta) > 0));
          const { blobs } = await store.list({ prefix: "pair/" });
          for (const x of blobs) { const p = await get(x.key); if (p && p.exp < now()) await store.delete(x.key); }
          for (let i = 0; i < 6; i++) {
            const pair = { pin: String(randomInt(1_000_000)).padStart(6, "0"), exp: now() + PAIR_MS };
            const r = await store.setJSON(`pair/${pair.pin}`, { code, exp: pair.exp }, { onlyIfNew: true });
            if (!r.modified) continue;
            await edit(metaKey, none, (m) => { m.pair = pair; });
            return show(pair, (owners(meta) > 0));
          }
          throw new Error("busy");
        }
        if (b.type === "import") { // the phone hands over history it already had
          const list = (Array.isArray(b.trades) ? b.trades : []).slice(0, 500).map((t) => cleanTrade(t, dig(t.login) || "1")).filter(Boolean);
          const touched = await saveTrades(id, list, true);
          await edit(metaKey, none, (m) => { Object.assign(m.months, touched); });
          return reply({ ok: true });
        }
        if (b.type === "news") {
          const list = (Array.isArray(b.news) ? b.news : []).slice(0, 400).map(cleanNews).filter(Boolean), stamp = now(), cut = stamp / 1000 - 120 * 86400;
          await edit(`${id}/news`, () => ({}), (map) => {
            let ch = false;
            for (const n of list) { const o = map[n.id]; if (o) { const { s, ...rest } = o; if (JSON.stringify(rest) === JSON.stringify(n)) continue; } map[n.id] = { ...n, s: stamp }; ch = true; }
            for (const k in map) if (map[k].utc < cut) { delete map[k]; ch = true; }
            return ch ? undefined : false;
          });
          return reply({ ok: true, linked: (owners(meta) > 0) });
        }
        if (b.type === "review") { // one review per journal; shown only after the owner approves it
          const stars = Math.max(1, Math.min(5, Math.round(num(b.stars))));
          const text = String(b.text || "").replace(/[<>]/g, "").trim().slice(0, 600);
          const name = txt(b.name, 40).trim() || "Trader";
          if (text.length < 3) return fail("bad data", 400);
          await store.setJSON(`review/${id.slice(0, 16)}`, { stars, name, text, t: now(), ok: false });
          return reply({ ok: true });
        }
        if (b.type === "journal") {
          const stamp = now();
          await edit(`${id}/journal`, () => ({ notes: {}, prefs: null }), (j) => {
            for (const n of (Array.isArray(b.notes) ? b.notes : []).slice(0, 2000)) {
              if (!/^[\w:.-]{1,40}$/.test(n.d || "") || n.d === "__proto__") continue;
              const o = j.notes[n.d], u = num(n.u) || stamp;
              if (o && o.u > u) continue;
              j.notes[n.d] = { d: n.d, text: String(n.text || "").slice(0, 5000), tags: Array.isArray(n.tags) ? n.tags.slice(0, 30).map((x) => String(x).slice(0, 40)) : [], check: n.check && typeof n.check === "object" ? n.check : {}, u, s: stamp };
            }
            if (b.prefs && typeof b.prefs === "object" && JSON.stringify(b.prefs).length < 50000 && (!j.prefs || num(b.prefs.u) >= j.prefs.u)) j.prefs = { ...b.prefs, u: num(b.prefs.u) };
          });
          return reply({ ok: true });
        }
        if (b.type === "addacct") { // the owner types the six numbers from another terminal
          const pin = String(b.pin ?? "").replace(/\D/g, "");
          if (pin.length !== 6) return fail("wrong number", 404);
          if (!(await tryLimit(req))) return fail("too many tries", 429);
          const pc = await usePin(pin);
          if (!pc) return fail("wrong number", 404);
          const src = await idOf(pc);
          if (src === id) return reply({ ok: true, same: true });
          const sm = await getMeta(src);
          if (!sm) return fail("wrong number", 404);
          if (Object.keys(sm.devices).length) return fail("other app", 403);   // that terminal already belongs to someone's app
          for (const m of Object.keys(sm.months)) {
            const map = (await get(`${src}/t-${m}`)) || {}, list = Object.values(map).map(({ s, ...t }) => t);
            const touched = await saveTrades(id, list, true);
            await edit(metaKey, none, (x) => { Object.assign(x.months, touched); });
          }
          const hs = [hash(pc), ...(sm.aliases || [])];
          for (const h of hs) await store.setJSON(`alias/${h}`, { id });
          let names = [];
          await edit(metaKey, none, (x) => {
            names = [];
            for (const l of Object.keys(sm.acc)) if (sm.acc[l] === "ok") { x.acc[l] = "ok"; x.accounts[l] = sm.accounts[l] || { login: l }; names.push(x.accounts[l].account || "Account"); }
            x.aliases = [...new Set([...(x.aliases || []), ...hs])]; x.epoch++;
          });
          if (sm.pair) await store.delete(`pair/${sm.pair.pin}`);
          const { blobs } = await store.list({ prefix: `${src}/` });
          for (const x of blobs) await store.delete(x.key);
          await edit("count", () => ({ n: 1 }), (c) => { c.n = Math.max(0, c.n - 1); });
          return reply({ ok: true, names });
        }
        if (b.type === "everyone") { // disconnect every phone and person, this one too
          await dropDevices(() => true);
          const old = meta.share, op = meta.pair;
          await edit(metaKey, none, (m) => { m.share = null; m.pair = null; });
          if (old) await store.delete(`share/${hash(tidyCode(old))}`);
          if (op) await store.delete(`pair/${op.pin}`);
          return reply({ ok: true });
        }
        if (b.type === "share") return fail("not allowed", 403);   // sharing was removed
        if (b.type === "share-old") {
          if (meta.share) return reply({ ok: true, share: meta.share });
          const c = showCode(makeCode("SH"));
          await store.setJSON(`share/${hash(tidyCode(c))}`, { id });
          await edit(metaKey, none, (m) => { m.share = c; });
          return reply({ ok: true, share: c });
        }
        if (b.type === "unshare") { // stops the code and logs out everyone who used it
          const old = meta.share;
          await edit(metaKey, none, (m) => { m.share = null; });
          if (old) await store.delete(`share/${hash(tidyCode(old))}`);
          await dropDevices((h, d) => d.role === "view");
          return reply({ ok: true, share: null });
        }
        if (b.type === "device") { // the owner allows or removes a phone or viewer
          if (b.allow) await edit(metaKey, none, (m) => { const h = Object.keys(m.devices).find((x) => pub(x) === b.id); if (!h || m.devices[h].ok) return false; m.devices[h].ok = true; });
          else await dropDevices((h) => h !== me && pub(h) === b.id);
          return reply({ ok: true });
        }
        if (b.type === "others") { // log out every other phone
          await dropDevices((h) => h !== me);
          await edit(metaKey, none, (m) => { m.share = null; });
          return reply({ ok: true });
        }
        if (b.type === "account") { // the owner allows or removes an MT5 account
          const l = dig(b.id); if (!meta.acc[l]) return fail("bad data", 400);
          await edit(metaKey, none, (m) => {
            m.acc[l] = b.allow ? "ok" : b.keep ? "old" : "no"; m.epoch++;
            if (!b.allow && !b.keep && m.accounts[l]) m.accounts[l] = { login: l, account: m.accounts[l].account, server: m.accounts[l].server };
          });
          if (!b.allow && !b.keep) for (const k of Object.keys(meta.months)) await edit(`${id}/t-${k}`, () => null, (map) => {
            let ch = false; for (const x in map) if (map[x].login === l) { delete map[x]; ch = true; } return ch ? undefined : false;
          });
          return reply({ ok: true });
        }
        if (b.type === "delete") {
          if (meta.share) await store.delete(`share/${hash(tidyCode(meta.share))}`);
          if (meta.pair) await store.delete(`pair/${meta.pair.pin}`);
          await dropDevices(() => true);
          for (const h of meta.aliases || []) await store.delete(`alias/${h}`);
          const { blobs } = await store.list({ prefix: `${id}/` });
          for (const x of blobs) if (x.key !== metaKey) await store.delete(x.key);
          await store.delete(metaKey);
          await edit("count", () => ({ n: 1 }), (c) => { c.n = Math.max(0, c.n - 1); });
          return reply({ ok: true });
        }
        return fail("bad data", 400);
      }

      if (req.method !== "GET") return fail("not allowed", 405);
      const qq = new URL(req.url).searchParams;
      if (qq.get("proof")) {
        const p = await get(`proof/${String(qq.get("proof")).replace(/[^A-Z0-9]/g, "")}`);
        if (!p) return new Response("Not found", { status: 404 });
        return new Response(Buffer.from(p.d, "base64"), { headers: { "content-type": "image/" + p.type, "cache-control": "private, max-age=86400" } });
      }
      if (qq.get("reviews")) {
        const { blobs } = await store.list({ prefix: "review/" }), out = [];
        for (const x of blobs) { const r = await get(x.key); if (r && r.ok) out.push({ stars: r.stars, name: r.name, text: r.text, t: r.t }); }
        return reply({ ok: true, reviews: out.sort((a, c) => c.t - a.t).slice(0, 30) });
      }
      if (!isCode(code) || code.startsWith("RJ") || code.startsWith("SH")) return fail("wrong code", 401);
      const me = hash(code), dev = await get(`dev/${me}`);
      const meta = dev ? await getMeta(dev.id) : null, self = meta && meta.devices[me];
      if (!self) return fail("logged out", 401);
      if (!self.ok) return fail("waiting", 403);
      if (now() - (self.seen || 0) > 600000) { const inf = about(req); await edit(`${dev.id}/meta`, () => null, (m) => { const d = m.devices[me]; if (!d) return false; d.seen = now(); if (inf.place) d.place = inf.place; if (inf.os) d.os = inf.os; if (inf.br) d.br = inf.br; }); }
      if (qq.get("live") && !(meta.until > 0 && now() > meta.until)) { // phone: open positions of every account in the app
        const out = [];
        for (const l of Object.keys(meta.acc)) { if (meta.acc[l] !== "ok") continue; const v = await get(`${dev.id}/live-${l}`); if (v) out.push(v); }
        return reply({ ok: true, now: now(), live: out });
      }
      if (meta.until > 0 && now() > meta.until) {
        let gone = [];
        await edit(`${dev.id}/meta`, () => null, (m) => { gone = Object.keys(m.devices); for (const h of gone) delete m.devices[h]; });
        for (const h of gone) await store.delete(`dev/${h}`);
        return fail("time ended", 401);
      }
      const id = dev.id, viewer = self.role !== "own", hidden = (l) => !!meta.acc[l] && meta.acc[l] !== "ok" && meta.acc[l] !== "old";
      const q = new URL(req.url).searchParams, since = num(q.get("since")), ssince = num(q.get("ssince")), serverMs = now();
      const months = Object.keys(meta.months).filter((m) => (ssince ? meta.months[m] >= ssince : !since || m >= ym(since)));
      const maps = await Promise.all(months.map((m) => get(`${id}/t-${m}`)));
      const trades = [];
      for (const map of maps) for (const k in map || {}) { const { s, ...t } = map[k]; if (!hidden(t.login) && (ssince ? s >= ssince : t.utc >= since)) trades.push(t); }
      const out = { ok: true, until: meta.until || 0, viewer, trades, accounts: Object.values(meta.accounts).filter((x) => meta.acc[x.login] === "ok" || meta.acc[x.login] === "old"), epoch: meta.epoch, serverMs };
      if (q.get("news")) { const ns = num(q.get("nsince")), map = (await get(`${id}/news`)) || {}; out.news = Object.values(map).filter((n) => n.s >= ns).map(({ s, ...n }) => n); out.newsTime = serverMs - 180000; }
      if (!viewer) {
        out.share = meta.share;
        out.devices = Object.entries(meta.devices).map(([h, d]) => ({ id: pub(h), name: d.name, role: d.role, ok: d.ok, t: d.t, seen: d.seen || d.t, place: d.place || "", os: d.os || "", br: d.br || "", me: h === me }));
        out.acc = Object.keys(meta.acc).map((l) => ({ id: l, st: meta.acc[l], name: meta.accounts[l]?.account || "Account", server: meta.accounts[l]?.server || "", last: meta.accounts[l]?.lastSync || "", num: meta.accounts[l]?.num || "", nick: meta.accounts[l]?.nick || "" }));
        if (q.get("journal")) { const js = num(q.get("jsince")), j = (await get(`${id}/journal`)) || { notes: {}, prefs: null }; out.journal = Object.values(j.notes).filter((n) => n.s >= js).map(({ s, ...n }) => n); out.journalTime = serverMs - 180000; out.prefs = j.prefs || undefined; }
      }
      return reply(out);
    } catch (e) {
      console.error(e.message);
      return fail("try again", 503);
    }
  };
}
