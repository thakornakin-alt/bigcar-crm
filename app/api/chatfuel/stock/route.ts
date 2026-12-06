import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import {
  buildChatfuelThaiSummary,
  parseChatfuelStockFilters,
  searchChatfuelStock,
  type ChatfuelStockSearchInput
} from "@/lib/chatfuel-stock-fixture";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const response = (body: object, status = 200) => NextResponse.json(body, {
  status,
  headers: { "Cache-Control": "no-store" }
});

function isAuthorized(request: Request) {
  const secret = process.env.CHATFUEL_STOCK_TOKEN;
  if (!secret || secret.length < 32) return "not_configured" as const;
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(request.headers.get("authorization") || "");
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? true : "unauthorized" as const;
}

function searchResponse(input: ChatfuelStockSearchInput) {
  const parsed = parseChatfuelStockFilters(input);
  if (!parsed.ok) return response({ ok: false, error: parsed.error, message: parsed.message }, 400);
  const matches = searchChatfuelStock(parsed.filters);
  const vehicles = matches.map(({ status: _status, ...vehicle }) => ({ ...vehicle, availability: "พร้อมขาย" }));
  return response({
    ok: true,
    source: "mock_fixture",
    databaseAccess: false,
    total: vehicles.length,
    message: buildChatfuelThaiSummary(matches),
    vehicles
  });
}

function authFailure(request: Request) {
  const auth = isAuthorized(request);
  if (auth === true) return null;
  if (auth === "not_configured") return response({ ok: false, error: auth }, 503);
  return response({ ok: false, error: auth }, 401);
}

export async function GET(request: Request) {
  const denied = authFailure(request);
  if (denied) return denied;
  const params = new URL(request.url).searchParams;
  return searchResponse({
    q: params.get("q"),
    brand: params.get("brand"),
    model: params.get("model"),
    year: params.get("year"),
    plate: params.get("plate"),
    budget: params.get("budget"),
    maxPrice: params.get("maxPrice"),
    mileage: params.get("mileage"),
    maxMileage: params.get("maxMileage")
  });
}

export async function POST(request: Request) {
  const denied = authFailure(request);
  if (denied) return denied;
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid_json");
    return searchResponse(body as ChatfuelStockSearchInput);
  } catch {
    return response({ ok: false, error: "invalid_request", message: "รูปแบบ JSON ไม่ถูกต้อง" }, 400);
  }
}
