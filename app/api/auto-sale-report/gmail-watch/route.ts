import { NextResponse } from "next/server";
import { startAutoSaleGmailWatch } from "@/lib/auto-sale-gmail";
import { requireAdmin } from "@/lib/request-user";

export async function POST() {
  try { await requireAdmin(); return NextResponse.json({ ok: true, watch: await startAutoSaleGmailWatch() }); }
  catch (error) { return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : "gmail_watch_failed" }, { status: 400 }); }
}
