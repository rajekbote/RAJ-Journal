// Runs before every page: shows the login unless this device is already unlocked.
import { unlocked, page, trouble } from "../login/auth.js";

export default async (request, context) => {
  try { if (!(await unlocked(request))) return await page(); }
  catch (e) { console.error("login:", e && e.name, e && e.message); return trouble(); }
  const res = await context.next();
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "private, no-cache");
  return out;
};

// Only the home-screen icons and manifest stay open.
export const config = { path: "/*", excludedPath: ["/__login", "/icon-180.png", "/icon-192.png", "/icon-512.png", "/manifest.webmanifest"] };
