// Checks the password. Limited to 10 tries a minute per connection.
import { passwordOk, makeCookie, loginPage } from "../login/auth.js";

export default async (request) => {
  if (request.method !== "POST") return new Response(null, { status: 303, headers: { location: "/" } });
  let given = "";
  try { given = (await request.formData()).get("password") || ""; } catch { /* treated as wrong */ }
  if (!(await passwordOk(given))) {
    await new Promise((r) => setTimeout(r, 800));
    return loginPage("Wrong password. Please try again.");
  }
  return new Response(null, { status: 303, headers: { location: "/", "set-cookie": await makeCookie(), "cache-control": "no-store" } });
};

export const config = { path: "/__login", rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ["ip", "domain"] } };
