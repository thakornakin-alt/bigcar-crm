import { NextResponse } from "next/server";
import { deferCatalogRefresh } from "@/lib/chatfuel-catalog-server";
import { getRddFeatureFlags } from "@/lib/feature-flags";
import { appendRddActivity } from "@/lib/rdd-activity";
import { RequestAuthError, requireWritableUser } from "@/lib/request-user";
import {
  RddWorkspaceWriteError,
  updateRddWorkspaceRecord,
  validateRddWorkspacePatchBody
} from "@/lib/rdd-workspace-write";
import { notifyRddLineWebUpdate } from "@/lib/rdd-line-tracker";
import { profileActivityName } from "@/lib/user-profile";

export const dynamic = "force-dynamic";

export async function PATCH(request: Request) {
  try {
    if (!getRddFeatureFlags().workspaceEdit) {
      return NextResponse.json({ error: "Workspace ยังอยู่ในโหมดอ่านอย่างเดียว" }, { status: 403 });
    }
    const actor = await requireWritableUser();
    const input = validateRddWorkspacePatchBody(await request.json());
    const result = await updateRddWorkspaceRecord({ ...input, actor });
    deferCatalogRefresh();

    let activityEventId = "";
    const warnings: string[] = [];
    try {
      const activity = await appendRddActivity(actor, {
        action: "booking_delivery_updated",
        targetType: "booking_delivery",
        targetId: result.record.id,
        source: "api",
        before: result.before,
        after: result.after,
        metadata: { changedFields: result.changedFields }
      });
      activityEventId = activity.id;
    } catch (activityError) {
      console.error("[rdd-workspace] activity append failed after business update", activityError);
      warnings.push("บันทึกข้อมูลแล้ว แต่บันทึก Activity ไม่สำเร็จ");
    }
    try {
      await notifyRddLineWebUpdate(result.record, result.changedFields, result.after, profileActivityName(actor));
    } catch (lineError) {
      console.error("[rdd-workspace] LINE notification failed after business update", lineError);
      warnings.push("บันทึกข้อมูลแล้ว แต่แจ้งกลุ่ม LINE ไม่สำเร็จ");
    }
    return NextResponse.json({
      record: result.record,
      revision: result.revision,
      activityEventId: activityEventId || undefined,
      partialSuccess: warnings.length > 0 || undefined,
      warning: warnings.join(" · ") || undefined
    }, { status: warnings.length ? 207 : 200 });
  } catch (error) {
    if (error instanceof RequestAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof RddWorkspaceWriteError) {
      return NextResponse.json({ error: error.message, current: error.current }, { status: error.status });
    }
    console.error("[rdd-workspace] write failed", error);
    return NextResponse.json({ error: "บันทึก Booking Delivery ไม่สำเร็จ" }, { status: 500 });
  }
}
