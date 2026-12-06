export type ChatfuelStockStatus = "available" | "reserved" | "sold" | "auction_preparation";

export type ChatfuelStockVehicle = {
  id: string;
  brand: string;
  model: string;
  year: number;
  plate: string;
  price: number;
  mileage: number;
  color: string;
  location: string;
  status: ChatfuelStockStatus;
};

export type ChatfuelStockSearchInput = {
  q?: unknown;
  brand?: unknown;
  model?: unknown;
  year?: unknown;
  plate?: unknown;
  budget?: unknown;
  maxPrice?: unknown;
  mileage?: unknown;
  maxMileage?: unknown;
};

export type ChatfuelStockFilters = {
  q: string;
  brand: string;
  model: string;
  year: number | null;
  plate: string;
  maxPrice: number | null;
  maxMileage: number | null;
};

export const CHATFUEL_STOCK_FIXTURE: readonly ChatfuelStockVehicle[] = [
  { id: "MOCK-001", brand: "Toyota", model: "Camry 2.5 HEV Premium", year: 2021, plate: "1กข 1234", price: 789000, mileage: 45000, color: "ดำ", location: "บางนา", status: "available" },
  { id: "MOCK-002", brand: "Honda", model: "City 1.0 Turbo SV", year: 2022, plate: "2ขค 5678", price: 549000, mileage: 30000, color: "ขาว", location: "บางนา", status: "available" },
  { id: "MOCK-003", brand: "Toyota", model: "Fortuner 2.4 V", year: 2020, plate: "3งจ 9012", price: 1050000, mileage: 78000, color: "เทา", location: "รามอินทรา", status: "available" },
  { id: "MOCK-004", brand: "Mazda", model: "Mazda 2 1.3 High Connect", year: 2023, plate: "4ฉช 3456", price: 499000, mileage: 18000, color: "แดง", location: "บางนา", status: "available" },
  { id: "MOCK-005", brand: "Isuzu", model: "D-Max 1.9 Hi-Lander", year: 2021, plate: "5ซฌ 7890", price: 719000, mileage: 65000, color: "เงิน", location: "รามอินทรา", status: "available" },
  { id: "MOCK-006", brand: "Nissan", model: "Almera 1.0 VL", year: 2022, plate: "6ญฎ 1122", price: 459000, mileage: 27000, color: "ขาว", location: "บางนา", status: "reserved" },
  { id: "MOCK-007", brand: "BMW", model: "320d Sport", year: 2019, plate: "7ฐฑ 3344", price: 1190000, mileage: 82000, color: "น้ำเงิน", location: "รามอินทรา", status: "sold" },
  { id: "MOCK-008", brand: "Mercedes-Benz", model: "C220d Avantgarde", year: 2020, plate: "8ฒณ 5566", price: 1390000, mileage: 61000, color: "ดำ", location: "บางนา", status: "auction_preparation" },
  { id: "MOCK-009", brand: "Ford", model: "Ranger 2.0 Bi-Turbo Wildtrak", year: 2021, plate: "9ดต 7788", price: 899000, mileage: 59000, color: "ส้ม", location: "รามอินทรา", status: "available" },
  { id: "MOCK-010", brand: "Mitsubishi", model: "Xpander 1.5 GT", year: 2022, plate: "1ถท 9900", price: 679000, mileage: 36000, color: "เทา", location: "บางนา", status: "available" }
] as const;

const text = (value: unknown) => String(value ?? "").trim().normalize("NFKC");
const normalizedText = (value: unknown) => text(value).toLocaleLowerCase("th-TH");
const normalizedPlate = (value: unknown) => normalizedText(value).replace(/[\s-]+/g, "");

function positiveNumber(value: unknown) {
  if (value === undefined || value === null || text(value) === "") return null;
  const parsed = Number(text(value).replace(/,/g, ""));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : Number.NaN;
}

export function parseChatfuelStockFilters(input: ChatfuelStockSearchInput) {
  const q = normalizedText(input.q);
  const brand = normalizedText(input.brand);
  const model = normalizedText(input.model);
  const plate = normalizedPlate(input.plate);
  const yearValue = positiveNumber(input.year);
  const maxPrice = positiveNumber(input.maxPrice ?? input.budget);
  const maxMileage = positiveNumber(input.maxMileage ?? input.mileage);

  if ([q, brand, model].some((value) => value.length > 100) || plate.length > 30) {
    return { ok: false as const, error: "invalid_request", message: "ข้อความค้นหายาวเกินกำหนด" };
  }
  if (Number.isNaN(yearValue) || (yearValue !== null && (!Number.isInteger(yearValue) || yearValue < 1900 || yearValue > 2100))) {
    return { ok: false as const, error: "invalid_request", message: "ปีรถไม่ถูกต้อง" };
  }
  if (Number.isNaN(maxPrice) || (maxPrice !== null && maxPrice <= 0)) {
    return { ok: false as const, error: "invalid_request", message: "งบประมาณไม่ถูกต้อง" };
  }
  if (Number.isNaN(maxMileage) || (maxMileage !== null && maxMileage < 0)) {
    return { ok: false as const, error: "invalid_request", message: "เลขไมล์ไม่ถูกต้อง" };
  }

  const filters: ChatfuelStockFilters = { q, brand, model, year: yearValue, plate, maxPrice, maxMileage };
  if (!q && !brand && !model && yearValue === null && !plate && maxPrice === null && maxMileage === null) {
    return { ok: false as const, error: "invalid_request", message: "กรุณาระบุเงื่อนไขค้นหาอย่างน้อย 1 รายการ" };
  }
  return { ok: true as const, filters };
}

export function searchChatfuelStock(filters: ChatfuelStockFilters) {
  return CHATFUEL_STOCK_FIXTURE.filter((vehicle) => {
    if (vehicle.status !== "available") return false;
    const searchable = normalizedText([vehicle.brand, vehicle.model, vehicle.year, vehicle.plate, vehicle.color, vehicle.location].join(" "));
    return (!filters.q || searchable.includes(filters.q)) &&
      (!filters.brand || normalizedText(vehicle.brand).includes(filters.brand)) &&
      (!filters.model || normalizedText(vehicle.model).includes(filters.model)) &&
      (filters.year === null || vehicle.year === filters.year) &&
      (!filters.plate || normalizedPlate(vehicle.plate).includes(filters.plate)) &&
      (filters.maxPrice === null || vehicle.price <= filters.maxPrice) &&
      (filters.maxMileage === null || vehicle.mileage <= filters.maxMileage);
  });
}

export function buildChatfuelThaiSummary(vehicles: readonly ChatfuelStockVehicle[]) {
  if (!vehicles.length) return "ไม่พบรถที่ตรงกับเงื่อนไข กรุณาลองปรับรุ่น ยี่ห้อ ปี ทะเบียน งบประมาณ หรือเลขไมล์";
  const items = vehicles.slice(0, 5).map((vehicle) =>
    `${vehicle.brand} ${vehicle.model} ปี ${vehicle.year} ทะเบียน ${vehicle.plate} ราคา ${vehicle.price.toLocaleString("th-TH")} บาท เลขไมล์ ${vehicle.mileage.toLocaleString("th-TH")} กม.`
  );
  return `พบรถ ${vehicles.length} คัน: ${items.join(" | ")}${vehicles.length > 5 ? " | และรายการอื่นเพิ่มเติม" : ""}`;
}
