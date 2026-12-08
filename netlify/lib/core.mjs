// RJ Trade Journal: private sync. Each journal is opened by a random code; only the code's hash is stored.
// An owner code (RJ…) reads and writes. A share code (SH…) only reads trades, balance and news, and can be switched off.
import { createHash, randomInt } from "node:crypto";

const ALPHA = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const MAX_JOURNALS = 30; // protects the hosting allowance
const MAX_BODY = 1_500_000;
const PAIR_MS = 600_000; // the six numbers shown on the chart last 10 minutes and work once
const MAX_TRIES = 30, MAX_TRIES_IP = 10; // guesses allowed per 10 minutes, everyone together and per connection

export const tidyCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const isCode = (c) => /^(RJ|SH)[2-9A-HJKMNP-Z]{12}$/.test(c);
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

const reply = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const fail = (error, status) => reply({ ok: false, error }, status);

export function makeHandler(store, now = () => Date.now()) {
  // Read, change and write back, retrying if something else wrote in between.
  async function edit(key, start, fn) {
    for (let i = 0; i < 8; i++) {
      const cur = await store.getWithMetadata(key, { type: "json" });
      const val = cur ? cur.data : start();
      if (val === null) return null;
      const out = fn(val);
      if (out === false) return val;
      const r = await store.setJSON(key, val, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
      if (r.modified) return val;
      await new Promise((ok) => setTimeout(ok, 40 + Math.random() * 120));
    }
    throw new Error("busy");
  }
  const get = (key) => store.get(key, { type: "json" });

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

        if (b.type === "new") {
          let room = false;
          await edit("count", () => ({ n: 0 }), (c) => { room = c.n < MAX_JOURNALS; if (!room) return false; c.n++; });
          if (!room) return fail("journal is full", 403);
          const c = makeCode("RJ");
          await store.setJSON(`${hash(c)}/meta`, { created: now(), months: {}, accounts: {}, linked: false, share: null }, { onlyIfNew: true });
          return reply({ ok: true, code: showCode(c) });
        }

        if (b.type === "redeem") { // a phone types the six numbers and gets the journal's code
          const pin = String(b.pin ?? "").replace(/\D/g, "");
          if (pin.length !== 6) return fail("wrong number", 404);
          const who = createHash("sha256").update("ip|" + (req.headers.get("x-nf-client-connection-ip") || "")).digest("hex").slice(0, 12);
          let ok = false;
          await edit("tries", () => ({ slot: 0, n: 0, ip: {} }), (t) => {
            const slot = Math.floor(now() / PAIR_MS);
            if (t.slot !== slot) { t.slot = slot; t.n = 0; t.ip = {}; }
            ok = t.n < MAX_TRIES && (t.ip[who] || 0) < MAX_TRIES_IP;
            if (!ok) return false;
            t.n++; t.ip[who] = (t.ip[who] || 0) + 1;
          });
          if (!ok) return fail("too many tries", 429);
          const key = `pair/${pin}`, p = await get(key);
          if (!p) return fail("wrong number", 404);
          let won = false;
          await edit(key, () => null, (x) => { won = !x.used && x.exp > now(); if (!won) return false; x.used = true; });
          await store.delete(key);
          if (!won) return fail("wrong number", 404);
          const m = await edit(`${hash(p.code)}/meta`, () => null, (x) => { x.pair = null; x.linked = true; });
          return m ? reply({ ok: true, code: showCode(p.code) }) : fail("wrong number", 404);
        }

        if (!isCode(code) || !code.startsWith("RJ")) return fail("wrong code", 401);
        const id = hash(code), metaKey = `${id}/meta`, meta = await get(metaKey);
        if (!meta) return fail("wrong code", 401);
        const none = () => null;

        if (b.type === "sync") {
          const a = b.acct || {}, login = dig(a.id);
          if (!login) return fail("bad data", 400);
          const list = (Array.isArray(b.deals) ? b.deals : []).slice(0, 500).map((t) => cleanTrade(t, login)).filter(Boolean);
          const touched = list.length ? await saveTrades(id, list, false) : {};
          await edit(metaKey, none, (m) => {
            Object.assign(m.months, touched);
            if (!m.accounts[login] && Object.keys(m.accounts).length >= 20) return false;
            m.accounts[login] = { login, account: txt(a.label, 30), server: txt(a.server, 40), currency: txt(a.currency, 6), balance: num(a.balance), equity: num(a.equity), floating: num(a.floating), lastSync: new Date(now()).toISOString() };
          });
          return reply({ ok: true, linked: !!meta.linked });
        }
        if (b.type === "pair") { // the EA asks for six numbers to show. auto: only if no phone is connected yet; check: never makes new ones
          const show = (p, linked) => reply({ ok: true, pin: p ? p.pin : "", ttl: p ? String(Math.max(0, Math.round((p.exp - now()) / 1000))) : "0", linked });
          if (b.mode === "auto" && meta.linked) return show(null, true);
          if (meta.pair && meta.pair.exp > now() + (b.mode === "check" ? 0 : 30000)) return show(meta.pair, !!meta.linked);
          if (b.mode === "check") return show(null, !!meta.linked);
          const { blobs } = await store.list({ prefix: "pair/" });
          for (const x of blobs) { const p = await get(x.key); if (p && p.exp < now()) await store.delete(x.key); }
          for (let i = 0; i < 6; i++) {
            const pair = { pin: String(randomInt(1_000_000)).padStart(6, "0"), exp: now() + PAIR_MS };
            const r = await store.setJSON(`pair/${pair.pin}`, { code, exp: pair.exp }, { onlyIfNew: true });
            if (!r.modified) continue;
            await edit(metaKey, none, (m) => { m.pair = pair; });
            return show(pair, !!meta.linked);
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
          return reply({ ok: true, linked: !!meta.linked });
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
        if (b.type === "share" || b.type === "unshare") {
          let old = meta.share;
          if (b.type === "share" && old) return reply({ ok: true, share: old });
          const c = b.type === "share" ? showCode(makeCode("SH")) : null;
          if (c) await store.setJSON(`share/${hash(tidyCode(c))}`, { id });
          await edit(metaKey, none, (m) => { old = m.share; m.share = c; });
          if (old) await store.delete(`share/${hash(tidyCode(old))}`);
          return reply({ ok: true, share: c });
        }
        if (b.type === "delete") {
          if (meta.share) await store.delete(`share/${hash(tidyCode(meta.share))}`);
          if (meta.pair) await store.delete(`pair/${meta.pair.pin}`);
          const { blobs } = await store.list({ prefix: `${id}/` });
          for (const x of blobs) if (x.key !== metaKey) await store.delete(x.key);
          await store.delete(metaKey);
          await edit("count", () => ({ n: 1 }), (c) => { c.n = Math.max(0, c.n - 1); });
          return reply({ ok: true });
        }
        return fail("bad data", 400);
      }

      if (req.method !== "GET") return fail("not allowed", 405);
      if (!isCode(code)) return fail("wrong code", 401);
      let id = hash(code); const viewer = code.startsWith("SH");
      if (viewer) { const s = await get(`share/${id}`); if (!s) return fail("sharing is off", 401); id = s.id; }
      const meta = await get(`${id}/meta`);
      if (!meta || (viewer && tidyCode(meta.share) !== code)) return fail(viewer ? "sharing is off" : "wrong code", 401);
      if (!viewer && !meta.linked) await edit(`${id}/meta`, () => null, (m) => { if (m.linked) return false; m.linked = true; });
      const q = new URL(req.url).searchParams, since = num(q.get("since")), ssince = num(q.get("ssince")), serverMs = now();
      const months = Object.keys(meta.months).filter((m) => (ssince ? meta.months[m] >= ssince : !since || m >= ym(since)));
      const maps = await Promise.all(months.map((m) => get(`${id}/t-${m}`)));
      const trades = [];
      for (const map of maps) for (const k in map || {}) { const { s, ...t } = map[k]; if (ssince ? s >= ssince : t.utc >= since) trades.push(t); }
      const out = { ok: true, viewer, trades, accounts: Object.values(meta.accounts), serverMs };
      if (q.get("news")) { const ns = num(q.get("nsince")), map = (await get(`${id}/news`)) || {}; out.news = Object.values(map).filter((n) => n.s >= ns).map(({ s, ...n }) => n); out.newsTime = serverMs - 180000; }
      if (!viewer) {
        out.share = meta.share;
        if (q.get("journal")) { const js = num(q.get("jsince")), j = (await get(`${id}/journal`)) || { notes: {}, prefs: null }; out.journal = Object.values(j.notes).filter((n) => n.s >= js).map(({ s, ...n }) => n); out.journalTime = serverMs - 180000; out.prefs = j.prefs || undefined; }
      }
      return reply(out);
    } catch (e) {
      console.error(e.message);
      return fail("try again", 503);
    }
  };
}
