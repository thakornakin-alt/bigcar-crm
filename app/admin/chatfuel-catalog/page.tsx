import Link from "next/link";
import { redirect } from "next/navigation";
import { catalogDryRunStatus } from "@/lib/chatfuel-catalog-server";
import { requireAdmin } from "@/lib/request-user";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function CatalogDryRunPage() {
  await requireAdmin().catch(() => redirect("/admin/crm"));
  const status = await catalogDryRunStatus().catch(() => null);
  const plan = status?.plan;
  const checkedAt = status?.checkedAt
    ? new Intl.DateTimeFormat("th-TH", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Bangkok" })
        .format(new Date(status.checkedAt))
    : "ยังไม่มีผลตรวจ";
  const counts = plan ? [
    ["สต๊อกทั้งหมด", plan.totalInput], ["ผ่านเกณฑ์", plan.totalEligible], ["เพิ่ม", plan.counts.create],
    ["อัปเดต", plan.counts.update], ["ปิดการเสนอขาย", plan.counts.withdraw], ["ไม่เปลี่ยนแปลง", plan.unchanged]
  ] as const : [];
  const reasons = plan ? [
    ["สถานะรถยังเสนอขายไม่ได้", plan.excluded.status],
    ["พบรายการจองหรือขายใน CRM", plan.excluded.reserved],
    ["ทะเบียนซ้ำหรือหาย", plan.excluded.duplicateOrMissingPlate],
    ["ราคา RT หรือข้อมูลรถไม่ครบ", plan.excluded.incomplete]
  ] as const : [];

  return (
    <main className="mx-auto max-w-4xl space-y-5 px-4 py-8">
      <Link href="/admin/crm" className="text-sm underline">กลับหน้าผู้ดูแล CRM</Link>
      <h1 className="text-2xl font-semibold">Chatfuel Catalog Dry Run</h1>
      <p>ตรวจล่าสุด {checkedAt}</p>
      {!status ? <p role="status">อ่านสถานะการตรวจไม่ได้</p> : !status.enabled ? <p>ยังไม่เปิด Server Dry Run</p> : null}
      <p className="text-sm">ตรวจสถานะรถใน CRM อีกครั้งก่อนรับจอง</p>
      {status?.pending && <p role="status">มีงานตรวจค้างอยู่</p>}
      {status?.enabled && !status.pending && (
        <form action="/api/admin/chatfuel-catalog" method="post">
          <button className="rounded-md border border-slate-300 px-4 py-2 font-medium">เริ่ม Dry Run</button>
        </form>
      )}
      {status?.error && <p role="alert">ตรวจไม่สำเร็จ ({status.error})</p>}
      {status?.managedOffersToPause != null && <p>รายการที่ควรพักการเสนอขาย {status.managedOffersToPause} คัน</p>}
      {plan && !plan.fresh && <p role="alert">ผลนี้หมดอายุหรือมีข้อมูลใหม่เข้ามา</p>}
      {counts.length > 0 && (
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {counts.map(([label, value]) => (
            <div key={label} className="rounded-lg border border-slate-200 p-4">
              <dt>{label}</dt><dd className="mt-1 text-2xl font-semibold">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {reasons.length > 0 && (
        <section>
          <h2 className="font-semibold">เหตุผลที่ไม่ผ่าน</h2>
          <dl className="mt-2 space-y-1">
            {reasons.map(([label, value]) => (
              <div className="flex justify-between" key={label}><dt>{label}</dt><dd>{value}</dd></div>
            ))}
          </dl>
        </section>
      )}
    </main>
  );
}
