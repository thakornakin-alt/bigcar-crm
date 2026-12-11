import { NextResponse } from "next/server";
import { parseAutoSaleRtWorkbook, processAutoSalePrices } from "@/lib/auto-sale-report";
import { requireWritableUser } from "@/lib/request-user";

export const runtime = "nodejs";
export async function POST(request: Request) {
  try {
    await requireWritableUser();
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File) || !/\.(xlsx|xls)$/i.test(file.name)) return NextResponse.json({ ok: false, error: "กรุณาเลือกไฟล์ XLSX" }, { status: 400 });
    const receivedMs = Date.now();
    const bytes = Buffer.from(await file.arrayBuffer());
    const downloadedMs = Date.now();
    const rows = parseAutoSaleRtWorkbook(bytes);
    const parsedMs = Date.now();
    const outcome = await processAutoSalePrices({ rows, messageId: `test-${Date.now()}`, attachment: file.name, emailReceivedMs: receivedMs, fileDownloadedMs: downloadedMs, parsedMs });
    return NextResponse.json({ ok: true, rowCount: rows.length, outcome });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : "test_process_failed" }, { status: 400 });
  }
}
