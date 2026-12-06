import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { getStockSnapshot, getStockSnapshotVersion, stockSnapshotIsCurrent } from "@/lib/stock/stock-snapshot";
import { listLineReservationRecords } from "@/lib/line-reservations";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const clean = (v: unknown) => String(v ?? "").trim();
const plateKey = (v: unknown) => clean(v).normalize("NFKC").replace(/\s+/g, "").toUpperCase();
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(request: Request) {
  const secret = process.env.CHATFUEL_STOCK_TOKEN;
  if (!secret || secret.length < 32) return reply({ ok: false, error: "not_configured" }, 503);
  const expected = Buffer.from("Bearer " + secret);
  const actual = Buffer.from(request.headers.get("authorization") || "");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return reply({ ok: false, error: "unauthorized" }, 401);
  const params = new URL(request.url).searchParams;
  const query = clean(params.get("q")).toLowerCase();
  const plate = plateKey(params.get("plate"));
  if ((!query && !plate) || query.length > 100 || plate.length > 30) return reply({ ok: false, error: "invalid_query" }, 400);
  const budgetRaw = params.get("maxPrice");
  const budget = budgetRaw === null ? Infinity : Number(budgetRaw);
  if (budgetRaw !== null && (!Number.isFinite(budget) || budget <= 0)) return reply({ ok: false, error: "invalid_budget" }, 400);
  try {
    const [snapshot, marker, reservations] = await Promise.all([getStockSnapshot(), getStockSnapshotVersion(), listLineReservationRecords()]);
    const age = Date.now() - Date.parse(marker.updatedAt);
    if (!snapshot || !stockSnapshotIsCurrent(snapshot, marker) || !Number.isFinite(age) || age < 0 || age > 48 * 3600000) return reply({ ok: false, error: "stock_unavailable" }, 503);
    const reserved = new Set(reservations.filter(r => r.active).map(r => plateKey(r.plateNormalized)));
    const matches = snapshot.vehicles.filter(v => {
      const price = Number(clean(v.salePrice).replace(/,/g, ""));
      return clean(v.status) === "รอขาย" && !!plateKey(v.plate) && !reserved.has(plateKey(v.plate)) && Number.isFinite(price) && price > 0 && price <= budget &&
        (!plate || plateKey(v.plate) === plate) && (!query || [v.brand,v.model,v.vehicleGroup,v.gear,v.color,v.parkingLocation].map(clean).join(" ").toLowerCase().includes(query));
    });
    const vehicles = matches.slice(0, 30).map(v => ({
      plate: clean(v.plate), brand: clean(v.brand), model: clean(v.model), year: clean(v.year),
      color: clean(v.color), gear: clean(v.gear), mileage: clean(v.mileage),
      price: Number(clean(v.salePrice).replace(/,/g, "")), location: clean(v.parkingLocation),
      conditionReviewRequired: true
    }));
    return reply({ ok: true, updatedAt: marker.updatedAt, total: matches.length, vehicles, requiresAvailabilityConfirmation: true });
  } catch {
    return reply({ ok: false, error: "stock_unavailable" }, 503);
  }
}
