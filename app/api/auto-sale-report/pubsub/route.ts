import { NextResponse } from "next/server";
import { processLatestAutoSaleGmail } from "@/lib/auto-sale-gmail";

export const runtime = "nodejs";
async function verifyPubSub(request: Request) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const audience = process.env.AUTO_SALE_PUBSUB_AUDIENCE;
  if (!token || !audience) return false;
  const response = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(token)}`, { cache: "no-store", signal: AbortSignal.timeout(5000) });
  if (!response.ok) return false;
  const claims = await response.json() as { aud?: string; email?: string; email_verified?: string };
  const expectedEmail = process.env.AUTO_SALE_PUBSUB_SERVICE_ACCOUNT;
  return claims.aud === audience && claims.email_verified === "true" && (!expectedEmail || claims.email === expectedEmail);
}

export async function POST(request: Request) {
  if (!await verifyPubSub(request)) return NextResponse.json({ ok: false, error: "unauthorized_pubsub" }, { status: 401 });
  const body = await request.json().catch(() => null) as { message?: { data?: string; messageId?: string } } | null;
  if (!body?.message?.data) return NextResponse.json({ ok: false, error: "invalid_pubsub_message" }, { status: 400 });
  try { return NextResponse.json(await processLatestAutoSaleGmail()); }
  catch (error) { return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : "gmail_processing_failed" }, { status: 503 }); }
}
