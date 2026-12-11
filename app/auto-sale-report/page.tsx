"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Gauge, Loader2, Plus, Save, ShieldAlert, Trash2, Upload } from "lucide-react";
import { PageContainer, PageTitle } from "@/app/components/ui";

type CaseItem = {
  id: string; customerName: string; plate: string; paymentType: "ซื้อสด" | "ไฟแนนซ์"; lineGroupId: string;
  enabled: boolean; maxPrice?: number; preventDuplicate: boolean; ownerDisplayName: string;
};
type Delivery = { id: string; caseId: string; plate: string; price: number; status: string; errorCode?: string; timings: Record<string, number>; createdAt: string };
type Dashboard = { mode: "test" | "live"; emergencyStop: boolean; cases: CaseItem[]; deliveries: Delivery[]; storage: { provider: string }; liveAllowed: boolean };
type Stock = { plate?: string; brand?: string; model?: string };
type Group = { groupId: string; name: string };

type FormState = { id: string; customerName: string; plate: string; paymentType: "ซื้อสด" | "ไฟแนนซ์"; lineGroupId: string; enabled: boolean; maxPrice: string; preventDuplicate: boolean };
const emptyForm: FormState = { id: "", customerName: "", plate: "", paymentType: "ไฟแนนซ์", lineGroupId: "", enabled: true, maxPrice: "", preventDuplicate: true };

export default function AutoSaleReportPage() {
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [stocks, setStocks] = useState<Stock[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function load() {
    const [dashboardResponse, stockResponse, groupResponse] = await Promise.all([
      fetch("/api/auto-sale-report", { cache: "no-store" }),
      fetch("/api/stock/list?limit=500", { cache: "no-store" }),
      fetch("/api/line/groups", { cache: "no-store" })
    ]);
    if (!dashboardResponse.ok) throw new Error("โหลด Auto Sale Report ไม่สำเร็จ");
    const [dashboardData, stockData, groupData] = await Promise.all([dashboardResponse.json(), stockResponse.json().catch(() => ({})), groupResponse.json().catch(() => ({}))]);
    setDashboard(dashboardData.dashboard);
    setStocks(Array.isArray(stockData.vehicles) ? stockData.vehicles : []);
    setGroups(Array.isArray(groupData.groups) ? groupData.groups : []);
  }

  useEffect(() => { load().catch((error) => setMessage(error.message)); }, []);

  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/auto-sale-report", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form) });
      const data = await response.json(); if (!response.ok) throw new Error(data.error || "บันทึกไม่สำเร็จ");
      setForm(emptyForm); await load(); setMessage("บันทึกเคสแล้ว");
    } catch (error) { setMessage(error instanceof Error ? error.message : "บันทึกไม่สำเร็จ"); }
    finally { setBusy(false); }
  }

  async function remove(id: string) {
    if (!window.confirm("ลบเคสที่เตรียมไว้?")) return;
    const response = await fetch(`/api/auto-sale-report?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    if (response.ok) { if (form.id === id) setForm(emptyForm); await load(); }
  }

  async function system(payload: Record<string, unknown>) {
    const response = await fetch("/api/auto-sale-report", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "system", ...payload }) });
    const data = await response.json(); if (!response.ok) throw new Error(data.error || "เปลี่ยนโหมดไม่สำเร็จ"); await load();
  }

  async function testFile(file?: File) {
    if (!file) return; setBusy(true); setMessage("");
    try {
      const body = new FormData(); body.append("file", file);
      const response = await fetch("/api/auto-sale-report/test-process", { method: "POST", body });
      const data = await response.json(); if (!response.ok) throw new Error(data.error || "ทดสอบไฟล์ไม่สำเร็จ");
      await load(); setMessage(`อ่าน ${data.rowCount} แถว · จับคู่ ${data.outcome.results.length} เคส · ไม่มีการส่ง LINE จริง`);
    } catch (error) { setMessage(error instanceof Error ? error.message : "ทดสอบไฟล์ไม่สำเร็จ"); }
    finally { setBusy(false); }
  }

  const stockOptions = useMemo(() => stocks.filter((item) => item.plate).slice(0, 1000), [stocks]);
  return (
    <PageContainer wide>
      <PageTitle title="Auto Sale Report" subtitle="เตรียมเคสล่วงหน้า จับคู่ราคา RT แบบ deterministic และส่งผ่าน LINE เดิมของ CRM" />
      <section className="mb-4 grid gap-3 rounded-2xl border border-white/10 bg-white/[0.045] p-4 sm:grid-cols-3">
        <Status label="โหมด" value={dashboard?.mode === "live" ? "LIVE" : "TEST"} tone={dashboard?.mode === "live" ? "danger" : "info"} />
        <Status label="หยุดฉุกเฉิน" value={dashboard?.emergencyStop ? "หยุดอยู่" : "พร้อมประมวลผล"} tone={dashboard?.emergencyStop ? "warning" : "success"} />
        <Status label="Storage" value={dashboard?.storage.provider || "กำลังตรวจสอบ"} tone={dashboard?.storage.provider === "supabase" ? "success" : "warning"} />
        <div className="flex flex-wrap gap-2 sm:col-span-3">
          <button type="button" onClick={() => system({ emergencyStop: !dashboard?.emergencyStop }).catch((e) => setMessage(e.message))} className="min-h-11 flex-1 rounded-xl border border-amber-300/30 bg-amber-300/10 px-3 font-black text-amber-100"><ShieldAlert className="mr-2 inline" size={17} />{dashboard?.emergencyStop ? "เปิด Test Processor" : "หยุดการส่งฉุกเฉิน"}</button>
          <button type="button" onClick={() => system({ mode: "test" }).catch((e) => setMessage(e.message))} className="min-h-11 rounded-xl border border-white/12 px-4 font-black text-white">Test Mode</button>
          <button type="button" disabled={!dashboard?.liveAllowed} onClick={() => system({ mode: "live" }).catch((e) => setMessage(e.message))} className="min-h-11 rounded-xl border border-red-400/30 px-4 font-black text-red-100 disabled:opacity-35">Live Mode</button>
        </div>
        {!dashboard?.liveAllowed && <p className="sm:col-span-3 text-xs text-soft">Preview บังคับไม่ให้ส่ง LINE จริง แม้กด Live Mode</p>}
      </section>

      {message && <div className="mb-4 rounded-xl border border-[#d6b66c]/35 bg-[#d6b66c]/10 p-3 text-sm font-bold text-[#f6df9d]">{message}</div>}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,420px)_1fr]">
        <form onSubmit={submit} className="rounded-2xl border border-white/10 bg-white/[0.045] p-4">
          <h2 className="mb-4 flex items-center gap-2 text-lg font-black text-white"><Plus size={18} className="text-brand" />{form.id ? "แก้ไขเคส" : "เพิ่มเคสล่วงหน้า"}</h2>
          <div className="grid gap-3">
            <Field label="ชื่อลูกค้า"><input required value={form.customerName} onChange={(e) => setForm({ ...form, customerName: e.target.value })} className="field" /></Field>
            <Field label="ทะเบียนรถ"><input required list="auto-sale-stocks" value={form.plate} onChange={(e) => setForm({ ...form, plate: e.target.value })} className="field" /><datalist id="auto-sale-stocks">{stockOptions.map((item) => <option key={item.plate} value={item.plate}>{item.brand} {item.model}</option>)}</datalist></Field>
            <Field label="ช่องทางชำระเงิน"><select value={form.paymentType} onChange={(e) => setForm({ ...form, paymentType: e.target.value as "ซื้อสด" | "ไฟแนนซ์" })} className="field"><option>ซื้อสด</option><option>ไฟแนนซ์</option></select></Field>
            <Field label="LINE กลุ่มที่ได้รับอนุมัติ"><select value={form.lineGroupId} onChange={(e) => setForm({ ...form, lineGroupId: e.target.value })} className="field"><option value="">เลือกกลุ่ม</option>{groups.map((group) => <option key={group.groupId} value={group.groupId}>{group.name || "LINE Group"}</option>)}</select></Field>
            <details className="rounded-xl border border-white/10 p-3"><summary className="cursor-pointer font-black text-[#f6df9d]">Optional Settings</summary><div className="mt-3 grid gap-3"><Field label="ราคาสูงสุด"><input inputMode="numeric" value={form.maxPrice} onChange={(e) => setForm({ ...form, maxPrice: e.target.value })} className="field" placeholder="เว้นว่าง = ไม่จำกัด" /></Field><label className="flex min-h-11 items-center gap-3 text-sm text-white"><input type="checkbox" checked={form.preventDuplicate} onChange={(e) => setForm({ ...form, preventDuplicate: e.target.checked })} />ป้องกันส่งเคสซ้ำ</label></div></details>
            <label className="flex min-h-11 items-center gap-3 text-sm text-white"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />เปิดส่งอัตโนมัติสำหรับเคสนี้</label>
            <button disabled={busy} className="min-h-12 rounded-xl bg-brand font-black text-ink disabled:opacity-50">{busy ? <Loader2 className="mx-auto animate-spin" /> : <><Save className="mr-2 inline" size={18} />บันทึกเคส</>}</button>
            {form.id && <button type="button" onClick={() => setForm(emptyForm)} className="min-h-11 rounded-xl border border-white/12 text-white">ยกเลิกแก้ไข</button>}
          </div>
        </form>

        <section className="min-w-0 space-y-3">
          <div className="rounded-2xl border border-white/10 bg-white/[0.045] p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2"><h2 className="font-black text-white">เคสพร้อมส่ง ({dashboard?.cases.length || 0})</h2><label className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-brand/35 px-3 text-sm font-black text-brand"><Upload size={16} />ทดสอบไฟล์ RT<input type="file" accept=".xlsx,.xls" className="hidden" onChange={(e) => testFile(e.target.files?.[0])} /></label></div>
            <div className="grid gap-2">{dashboard?.cases.map((item) => <article key={item.id} className="min-w-0 rounded-xl border border-white/10 bg-black/20 p-3"><div className="flex items-start justify-between gap-2"><div className="min-w-0"><p className="truncate font-black text-white">{item.customerName}</p><p className="text-sm text-brand">{item.plate} · {item.paymentType}</p><p className="mt-1 text-xs text-soft">{item.enabled ? "เปิดอัตโนมัติ" : "ปิดอัตโนมัติ"} · {item.ownerDisplayName}</p></div><div className="flex gap-1"><button type="button" onClick={() => setForm({ id: item.id, customerName: item.customerName, plate: item.plate, paymentType: item.paymentType, lineGroupId: item.lineGroupId, enabled: item.enabled, maxPrice: item.maxPrice ? String(item.maxPrice) : "", preventDuplicate: item.preventDuplicate })} className="min-h-10 rounded-lg border border-white/12 px-3 text-sm text-white">แก้ไข</button><button type="button" onClick={() => remove(item.id)} aria-label="ลบเคส" className="min-h-10 min-w-10 rounded-lg border border-red-400/25 text-red-200"><Trash2 className="mx-auto" size={16} /></button></div></div></article>)}</div>
          </div>
          <div className="rounded-2xl border border-white/10 bg-white/[0.045] p-4"><h2 className="mb-3 flex items-center gap-2 font-black text-white"><Gauge size={18} className="text-brand" />Latency ล่าสุด (epoch milliseconds)</h2><div className="space-y-2">{dashboard?.deliveries.slice(0, 10).map((delivery) => <div key={delivery.id} className="rounded-xl border border-white/10 p-3 text-xs text-soft"><p className="font-black text-white">{delivery.plate} · {delivery.status} · {delivery.price.toLocaleString("th-TH")}</p><p className="mt-1 break-words">Received {delivery.timings.emailReceivedMs} → Downloaded {delivery.timings.fileDownloadedMs} → Parsed {delivery.timings.parsedMs} → Matched {delivery.timings.matchedMs} → Submitted {delivery.timings.submittedMs} → Confirmed {delivery.timings.deliveryConfirmedMs}</p>{delivery.errorCode && <p className="mt-1 text-amber-200">{delivery.errorCode}</p>}</div>) || <p className="text-sm text-soft">ยังไม่มีผลทดสอบ</p>}</div></div>
        </section>
      </div>
    </PageContainer>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) { return <label className="grid gap-1.5 text-sm font-bold text-slate-200"><span>{label}</span>{children}</label>; }
function Status({ label, value, tone }: { label: string; value: string; tone: "info" | "success" | "warning" | "danger" }) {
  const colors = { info: "text-blue-200", success: "text-emerald-200", warning: "text-amber-200", danger: "text-red-200" };
  return <div className="rounded-xl border border-white/10 bg-black/20 p-3"><p className="text-xs text-soft">{label}</p><p className={`mt-1 font-black ${colors[tone]}`}>{value}</p></div>;
}
