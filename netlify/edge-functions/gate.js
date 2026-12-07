// Runs before every page: shows the login unless this device is already unlocked.
import { unlocked, loginPage } from "../login/auth.js";

export default async (request, context) => {
  if (!(await unlocked(request))) return loginPage();
  const res = await context.next();
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "private, no-cache");
  return out;
};

// Only the home-screen icons and manifest stay open.
export const config = { path: "/*", excludedPath: ["/__login", "/icon-180.png", "/icon-192.png", "/icon-512.png", "/manifest.webmanifest"] };
