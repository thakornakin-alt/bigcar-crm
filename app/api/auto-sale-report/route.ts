import { NextResponse } from "next/server";
import { deleteAutoSaleCase, getAutoSaleDashboard, saveAutoSaleCase, setAutoSaleSystem } from "@/lib/auto-sale-report";
import { RequestAuthError, requireWritableUser } from "@/lib/request-user";
import { profileActivityName } from "@/lib/user-profile";
import { listLineGroups } from "@/lib/apps-script";
import { listStoredLineGroups } from "@/lib/line-group-store";

export const dynamic = "force-dynamic";
const isAdmin = (role: string) => role === "admin" || role === "super_admin";

function failure(error: unknown) {
  const status = error instanceof RequestAuthError ? error.status : error instanceof Error && error.message === "FORBIDDEN" ? 403 : 400;
  return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : "auto_sale_report_error" }, { status });
}

export async function GET() {
  try { await requireWritableUser(); return NextResponse.json({ ok: true, dashboard: await getAutoSaleDashboard() }); }
  catch (error) { return failure(error); }
}

export async function POST(request: Request) {
  try {
    const actor = await requireWritableUser();
    const body = await request.json();
    if (body.action === "system") {
      if (!isAdmin(actor.role)) return NextResponse.json({ ok: false, error: "Admin access required" }, { status: 403 });
      return NextResponse.json({ ok: true, system: await setAutoSaleSystem({ mode: body.mode, emergencyStop: body.emergencyStop }) });
    }
    const requestedGroup = String(body.lineGroupId || "").trim();
    const approvedGroups = [...await listStoredLineGroups().catch(() => []), ...await listLineGroups().catch(() => [])];
    if (requestedGroup && !approvedGroups.some((group) => group.groupId === requestedGroup)) {
      return NextResponse.json({ ok: false, error: "ไม่พบกลุ่ม LINE ที่ได้รับอนุมัติ" }, { status: 403 });
    }
    const current = (await getAutoSaleDashboard()).cases.find((item) => item.id === String(body.id || ""));
    if (current && !isAdmin(actor.role) && current.ownerUserId !== actor.id) return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    const item = await saveAutoSaleCase({
      id: body.id, customerName: body.customerName, plate: body.plate,
      paymentType: body.paymentType === "ซื้อสด" ? "ซื้อสด" : "ไฟแนนซ์",
      ownerUserId: current?.ownerUserId || actor.id,
      ownerDisplayName: current?.ownerDisplayName || profileActivityName(actor),
      lineGroupId: requestedGroup, enabled: body.enabled !== false,
      maxPrice: body.maxPrice === "" || body.maxPrice == null ? undefined : Number(body.maxPrice),
      preventDuplicate: body.preventDuplicate !== false
    });
    return NextResponse.json({ ok: true, item });
  } catch (error) { return failure(error); }
}

export async function DELETE(request: Request) {
  try {
    const actor = await requireWritableUser();
    const id = new URL(request.url).searchParams.get("id") || "";
    await deleteAutoSaleCase(id, actor.id, isAdmin(actor.role));
    return NextResponse.json({ ok: true });
  } catch (error) { return failure(error); }
}
