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
  const startedAt = Date.now();
  if (!await verifyPubSub(request)) {
    console.warn("auto_sale_pubsub", { status: "unauthorized", durationMs: Date.now() - startedAt });
    return NextResponse.json({ ok: false, error: "unauthorized_pubsub" }, { status: 401 });
  }
  const body = await request.json().catch(() => null) as { message?: { data?: string; messageId?: string } } | null;
  const messageId = body?.message?.messageId || "unknown";
  if (!body?.message?.data) {
    console.warn("auto_sale_pubsub", { messageId, status: "invalid_message", durationMs: Date.now() - startedAt });
    return NextResponse.json({ ok: false, error: "invalid_pubsub_message" }, { status: 400 });
  }
  try {
    const outcome = await processLatestAutoSaleGmail();
    console.info("auto_sale_pubsub", { messageId, status: "processed", durationMs: Date.now() - startedAt });
    return NextResponse.json(outcome);
  } catch (error) {
    const errorCode = error instanceof Error ? error.message.split(":", 1)[0] : "gmail_processing_failed";
    console.error("auto_sale_pubsub", { messageId, status: "retryable_error", errorCode, durationMs: Date.now() - startedAt });
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : "gmail_processing_failed" }, { status: 503 });
  }
}
