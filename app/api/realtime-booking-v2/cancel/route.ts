import { NextResponse } from "next/server";
import { deferCatalogRefresh } from "@/lib/chatfuel-catalog-server";
import { ensureRealtimeBookingV2Store, cancelRealtimeBookingV2Queue } from "@/lib/realtime-booking-v2";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    await ensureRealtimeBookingV2Store();
    const item = await cancelRealtimeBookingV2Queue(String(body.id || ""), String(body.reason || ""));
    deferCatalogRefresh();
    return NextResponse.json({ ok: true, item });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : "Unable to cancel queue" },
      { status: 400 }
    );
  }
}
