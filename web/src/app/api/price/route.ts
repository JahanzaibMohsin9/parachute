// GET /api/price?feed=<hex>[&update=1]
// Proxies Pyth Hermes so the API key stays on the server. Returns Hermes'
// own JSON shape: { parsed: [...], binary: { encoding: "base64", data: [...] } },
// plus `source`. When Hermes can't serve the feed, the price comes from Pyth's
// sponsored on-chain account instead ("onchain") and there is no update to post.
// Only feeds this app uses are allowed, so this isn't an open proxy. Requests
// share one Hermes call per second (see latestHermes).
import { NextResponse } from "next/server";
import { SOL_USD_FEED_ID } from "@parachute/sdk";
import { HermesError, livePrice } from "@/lib/server";

export const runtime = "nodejs";
const ALLOWED = new Set([SOL_USD_FEED_ID]);

export async function GET(req: Request) {
  const u = new URL(req.url);
  const feed = (u.searchParams.get("feed") ?? "").replace(/^0x/, "").toLowerCase();
  if (!ALLOWED.has(feed)) return NextResponse.json({ error: "Unknown feed" }, { status: 400 });
  const withUpdate = u.searchParams.get("update") === "1";
  try {
    const j = await livePrice(feed);
    // Skip the update blob when the caller only wants the price.
    return NextResponse.json(withUpdate ? j : { parsed: j.parsed, source: j.source }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    const status = e instanceof HermesError ? e.status : 0;
    const hint = status === 401 ? " (set HERMES_API_KEY: Hermes requires a Pyth API key)" : "";
    const what = status ? `Hermes ${status}` : "Price service unreachable";
    return NextResponse.json({ error: `${what}${hint}` }, { status: 502 });
  }
}
