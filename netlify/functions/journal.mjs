import { getStore } from "@netlify/blobs";
import { makeHandler } from "../lib/core.mjs";

export default (req) => makeHandler(getStore({ name: "journals", consistency: "strong" }), undefined, { admin: process.env.ADMIN_KEY })(req);

export const config = { path: "/api/journal", rateLimit: { windowLimit: 120, windowSize: 60, aggregateBy: ["ip", "domain"] } };
