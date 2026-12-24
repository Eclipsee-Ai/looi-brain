/**
 * LOOI Brain CORS Relay for Cloudflare Workers ($0 Free Tier)
 *
 * Why this exists:
 * GitHub Pages runs on https://eclipsee-ai.github.io, and browsers block direct
 * cross-origin POSTs to api2.cursor.sh/automations/webhook/* when the preflight
 * response does not include Access-Control-Allow-Origin for that origin.
 *
 * Deploy (100% free, no credit card):
 * 1. Create a Worker at https://dash.cloudflare.com -> Workers & Pages -> Create Worker.
 * 2. Paste this file and click Deploy.
 * 3. Paste your Worker URL (e.g. https://looi-relay.<your-subdomain>.workers.dev)
 *    into LOOI Brain -> Setup -> Webhook / Relay URL.
 *
 * Security:
 * - Only forwards POST requests to the configured webhook URL (not an open proxy).
 * - Never stores your Bearer token; it simply passes through your Authorization header.
 */

const TARGET_WEBHOOK_URL =
  "https://api2.cursor.sh/automations/webhook/a87d5d9e-2825-5dee-81a4-5c84b663eef1";

const ALLOWED_ORIGINS = new Set([
  "https://eclipsee-ai.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
]);

function corsHeaders(origin) {
  const allowOrigin = ALLOWED_ORIGINS.has(origin) ? origin : "https://eclipsee-ai.github.io";
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

export default {
  async fetch(request) {
    const origin = request.headers.get("Origin") || "";
    const headers = corsHeaders(origin);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...headers, "Content-Type": "application/json" },
      });
    }

    const auth = request.headers.get("Authorization") || "";
    if (!auth.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "Missing Bearer Authorization header" }), {
        status: 401,
        headers: { ...headers, "Content-Type": "application/json" },
      });
    }

    const body = await request.text();
    const upstream = await fetch(TARGET_WEBHOOK_URL, {
      method: "POST",
      headers: {
        Authorization: auth,
        "Content-Type": "application/json",
      },
      body,
    });

    const respBody = await upstream.text();
    return new Response(respBody, {
      status: upstream.status,
      headers: {
        ...headers,
        "Content-Type": upstream.headers.get("Content-Type") || "application/json",
      },
    });
  },
};
