// Creates or checks the password. Limited to 10 tries a minute per connection.
import { logIn, setUp, page, trouble } from "../login/auth.js";

export default async (request) => {
  if (request.method !== "POST") return new Response(null, { status: 303, headers: { location: "/" } });
  try {
    let f;
    try { f = await request.formData(); } catch { f = new FormData(); }
    const v = (k) => String(f.get(k) || "");
    const r = f.has("code") ? await setUp(v("code"), v("password"), v("again")) : await logIn(v("password"));
    if (r.cookie) return new Response(null, { status: 303, headers: { location: "/", "set-cookie": r.cookie, "cache-control": "no-store" } });
    await new Promise((done) => setTimeout(done, 800));
    return await page(r.error);
  } catch (e) { console.error("login:", e && e.name, e && e.message); return trouble(); }
};

export const config = { path: "/__login", rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ["ip", "domain"] } };
