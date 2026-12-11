import { createHmac, timingSafeEqual } from "node:crypto";
import { plan } from "./chatfuel-catalog-dry-run.mjs";
import { yardExpiry } from "./chatfuel-catalog-recommend.mjs";

const endpoint = "https://panel.chatfuel.com/graphql";
const currency = "THB";
export const requiredSources = ["crm-sales", "line", "crm-bookings", "realtime-bookings"];
const maxReservationAge = 15 * 60 * 1000;

function digest(secret, value) {
  return createHmac("sha256", secret).update(value).digest("hex").slice(0, 24);
}

function catalogIdentity(secret, stockKey) {
  const key = digest(secret, `stock:${stockKey}`);
  return `${key}-${digest(secret, `catalog:${key}`)}`;
}

function managedInventory(catalog, secret) {
  const managed = new Map();
  for (const item of catalog) {
    if (item?.__typename !== "GoodsProduct") continue;
    const marker = typeof item.title === "string" && item.title.match(/ \[BC-([a-f0-9]{24})-([a-f0-9]{24})\]$/);
    if (!marker) continue;
    const [, key, signature] = marker;
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(digest(secret, `catalog:${key}`)))) continue;
    const identity = `${key}-${signature}`;
    if (managed.has(identity) || !Array.isArray(item.images) || item.images.some(image => !image?.id)) {
      throw new Error("Catalog contains an ambiguous managed product");
    }
    managed.set(identity, { ...item, imageIDs: item.images.map(image => image.id) });
  }
  return managed;
}

function freshCoverage(value, now) {
  const time = Date.parse(value);
  return Number.isFinite(time) && time <= now && now - time <= maxReservationAge;
}

function plateSet(values) {
  if (!Array.isArray(values) || values.some(plate => typeof plate !== "string" || !plate.trim())) {
    throw new Error("Coverage evidence requires a list of registrations");
  }
  return new Set(values.map(plate => plate.trim().normalize("NFKC").toUpperCase()
    .replace(/\s*(?:กทม\.?|กรุงเทพ(?:มหานคร)?)\s*$/i, "").replace(/[.\-_/\\\s]+/g, "")));
}

export function reconcileReservations(sources, expectedSources, now, coverage) {
  if (!Array.isArray(sources) || !Array.isArray(expectedSources) ||
      expectedSources.some(source => typeof source !== "string" || !source.trim())) {
    throw new Error("Reservation and sales sources must be configured");
  }
  const required = new Set([...requiredSources, ...expectedSources]);
  const absentLegacy = !required.has("legacy-realtime");
  const inventoryReviewedAt = Date.parse(coverage?.inventoryReviewedAt);
  const inventoryValidUntil = Date.parse(coverage?.inventoryValidUntil);
  if (!coverage || typeof coverage.inventoryReference !== "string" || !coverage.inventoryReference.trim() ||
      !Number.isFinite(inventoryReviewedAt) || inventoryReviewedAt > now || !(inventoryValidUntil > now) ||
      !Array.isArray(coverage.channels)) {
    throw new Error("Independent coverage evidence is required");
  }
  const evidence = new Map(coverage.channels.map(channel => [channel?.name, channel]));
  if (evidence.size !== coverage.channels.length || evidence.size !== required.size + Number(absentLegacy)) {
    throw new Error("Coverage evidence has missing or duplicate channels");
  }
  const checkEvidence = (name, state) => {
    const item = evidence.get(name);
    const checked = Date.parse(item?.checkedAt);
    const timely = state === "active" ? freshCoverage(item?.checkedAt, now)
      : Number.isFinite(checked) && checked >= inventoryReviewedAt && checked <= now;
    if (item?.state !== state || item.method !== "authoritative-reconciliation" ||
        typeof item.reference !== "string" || !item.reference.trim() || !timely) {
      throw new Error("A channel lacks verified independent coverage");
    }
    return item;
  };
  if (absentLegacy) checkEvidence("legacy-realtime", "inactive");
  const supplied = new Map(sources.map(source => [source?.name, source]));
  if (supplied.size !== sources.length || supplied.size !== required.size) {
    throw new Error("Reservation and sales sources do not match the configured channels");
  }
  const entries = [];
  for (const name of required) {
    const source = supplied.get(name);
    const time = Date.parse(source?.capturedAt);
    if (!source || source.complete !== true || !Number.isFinite(time) ||
        time > now || now - time > maxReservationAge || !Array.isArray(source.blockedPlates) ||
        source.blockedPlates.some(plate => typeof plate !== "string" || !plate.trim())) {
      throw new Error("A reservation or sales source is missing, stale, or incomplete");
    }
    const actual = plateSet(source.blockedPlates);
    const confirmed = plateSet(checkEvidence(name, "active").blockedPlates);
    if (actual.size !== confirmed.size || [...actual].some(plate => !confirmed.has(plate))) {
      throw new Error("A booking or sales feed differs from independent coverage evidence");
    }
    for (const plate of source.blockedPlates) entries.push({ active: true, plateNormalized: plate, source: name });
  }
  return { byPlate: Object.fromEntries(entries.map((entry, index) => [index, entry])) };
}

export function planStockEligibility(snapshot, marker, reservations, now = Date.now()) {
  return plan(snapshot, marker, reservations, now, vehicle => vehicle);
}

// managed maps signed Catalog identities to products owned by this integration.
export function planCatalogChanges(snapshot, marker, reservations, managed, identitySecret, now = Date.now()) {
  if (typeof identitySecret !== "string" || identitySecret.length < 32) {
    throw new Error("Catalog identity secret is required");
  }
  if (!(managed instanceof Map) || [...managed.values()].some(item => !item?.id) ||
      new Set([...managed.values()].map(item => item.id)).size !== managed.size) {
    throw new Error("Invalid managed Catalog inventory");
  }
  const eligibility = planStockEligibility(snapshot, marker, reservations, now);
  const sourceByKey = new Map(eligibility.products.map(product => [
    catalogIdentity(identitySecret, product.stockKey), product
  ]));
  const actions = [];

  for (const [identity, current] of managed) {
    if (!sourceByKey.has(identity) && current.isAvailable) actions.push(disableProduct(identity, current));
  }

  for (const [identity, vehicle] of sourceByKey) {
    const current = managed.get(identity);
    const product = {
      title: `${vehicle.brand} ${vehicle.model} [BC-${identity}]`,
      description: [
        `ปีจด ${vehicle.year}`,
        `เลขไมล์ ${vehicle.mileage} กม.`,
        `สี ${vehicle.color || "สอบถาม"}`,
        `เกียร์ ${vehicle.gear || "สอบถาม"}`,
        `ทะเบียน ${vehicle.plate}`,
        `สถานที่จอด ${vehicle.parkingLocation}`,
        ...(vehicle.vehicleGroup ? [`ประเภทรถ ${vehicle.vehicleGroup}`] : []),
        ...vehicle.materialDefects.map(fact => `ข้อบกพร่องสำคัญ: ${fact}`),
        vehicle.conditionReviewPending
          ? "โปรดให้ทีมขายตรวจสอบและแจ้งข้อบกพร่องสำคัญก่อนตัดสินใจซื้อ"
          : "โปรดยืนยันสถานะรถกับทีมขายก่อนจอง"
      ].join(" | "),
      price: { amount: String(vehicle.priceTHB), currency },
      images: current?.imageIDs ?? [],
      isAvailable: true
    };

    const expiry = vehicle.yardApprovalExpiresAt ? { expiresAt: vehicle.yardApprovalExpiresAt } : {};
    if (!current) actions.push({ kind: "create", identity, product, ...expiry });
    else if (
      current.title !== product.title ||
      current.description !== product.description ||
      current.isAvailable !== true ||
      current.price?.currency !== currency ||
      Number(current.price?.amount) !== vehicle.priceTHB
    ) {
      actions.push({ kind: "update", identity, itemID: current.id, product, ...expiry });
    }
  }

  return {
    actions,
    totalEligible: eligibility.totalEligible,
    totalInput: eligibility.totalInput,
    excluded: eligibility.excluded,
    conditionReviewPending: eligibility.products.filter(product => product.conditionReviewPending).length,
    withMaterialDefects: eligibility.products.filter(product => product.materialDefects.length > 0).length,
    unchanged: eligibility.totalEligible - actions.filter(action => action.kind !== "withdraw").length,
    statusBreakdown: eligibility.statusBreakdown,
    blockedByFeed: eligibility.blockedByFeed
  };
}

function disableProduct(identity, current) {
  const amount = String(current.price?.amount ?? "");
  const price = current.price?.currency === currency && /^\d+(?:\.\d{1,2})?$/.test(amount)
    ? { amount, currency } : null;
  return {
    kind: "withdraw", identity, itemID: current.id,
    product: {
      title: current.title, description: "หยุดเสนอขายชั่วคราว โปรดตรวจสอบสถานะกับทีมขาย",
      price, images: current.imageIDs ?? [], isAvailable: false
    }
  };
}

export function planCatalogPause(catalog, identitySecret) {
  if (typeof identitySecret !== "string" || identitySecret.length < 32) throw new Error("Catalog identity secret is required");
  return [...managedInventory(catalog, identitySecret)]
    .filter(([, item]) => item.isAvailable)
    .map(([identity, item]) => disableProduct(identity, item));
}

const operations = {
  read: {
    field: "bot",
    query: `query ReadCatalog($botID: BotID!) {
      bot(id: $botID) {
        id
        goodsCatalog {
          __typename
          ... on GoodsProduct { id title description isAvailable price { amount currency } images { id } }
        }
      }
    }`
  },
  create: {
    field: "goodsProductCreate",
    query: `mutation CatalogCreate($botID: BotID!, $product: GoodsProductInput!) {
      goodsProductCreate(botID: $botID, product: $product) { id }
    }`
  },
  update: {
    field: "goodsProductUpdate",
    query: `mutation CatalogUpdate($botID: BotID!, $itemID: GoodsItemID!, $product: GoodsProductInput!) {
      goodsProductUpdate(botID: $botID, itemID: $itemID, product: $product) { id }
    }`
  },
  withdraw: {
    field: "goodsProductUpdate",
    query: `mutation CatalogWithdraw($botID: BotID!, $itemID: GoodsItemID!, $product: GoodsProductInput!) {
      goodsProductUpdate(botID: $botID, itemID: $itemID, product: $product) { id }
    }`
  }
};

async function requestCatalog(operation, variables, { token, fetchImpl = fetch }) {
  if (!variables.botID || !token) throw new Error("Catalog credentials are required");
  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ query: operation.query, variables }),
      signal: AbortSignal.timeout(15_000)
    });
    const payload = response.ok ? await response.json() : null;
    if (!payload || payload.errors?.length || !payload.data?.[operation.field]?.id) {
      throw new Error("Catalog operation failed");
    }
    return payload.data[operation.field];
  } catch {
    throw new Error("Chatfuel Catalog request failed. Verify the Catalog state before retrying.");
  }
}

export async function readCatalog({ botID, ...credentials }) {
  const bot = await requestCatalog(operations.read, { botID }, credentials);
  if (bot.id !== botID || !Array.isArray(bot.goodsCatalog)) throw new Error("Invalid Catalog response");
  return bot.goodsCatalog;
}

export async function sendCatalogAction(action, { botID, ...credentials }) {
  if (!Object.hasOwn(operations, action?.kind) || action.kind === "read" ||
      (action.kind !== "create" && !action.itemID) ||
      !action.product || (action.kind === "withdraw" && action.product.isAvailable !== false)) {
    throw new Error("A valid Catalog action is required");
  }
  const variables = { botID };
  if (action.kind !== "create") variables.itemID = action.itemID;
  variables.product = action.product;
  return (await requestCatalog(operations[action.kind], variables, credentials)).id;
}

function prepareSync(input, botID, current, now, crmReservations) {
  const { stock, marker, sources, expectedSources, identitySecret, coverage } = input;
  if (typeof identitySecret !== "string" || identitySecret.length < 32) {
    throw new Error("Catalog identity secret is required");
  }
  const reservations = crmReservations ?? reconcileReservations(sources, expectedSources, now, coverage);
  const { actions, totalEligible, totalInput, excluded, statusBreakdown, blockedByFeed,
    conditionReviewPending, withMaterialDefects, unchanged } = planCatalogChanges(
    stock, marker, reservations, managedInventory(current, identitySecret), identitySecret, now
  );
  const fingerprint = createHmac("sha256", identitySecret).update(JSON.stringify({
    botID, version: marker.version, actions: [...actions].sort((left, right) => left.identity.localeCompare(right.identity))
  })).digest("hex");
  const counts = { create: 0, update: 0, withdraw: 0 };
  for (const action of actions) counts[action.kind]++;
  return {
    actions,
    summary: {
      fingerprint, counts, totalInput, totalEligible, totalExcluded: totalInput - totalEligible,
      excluded, statusBreakdown, blockedByFeed, conditionReviewPending, withMaterialDefects, unchanged
    }
  };
}

export function summarizeCatalogPlan(input, botID, current, now = Date.now()) {
  return prepareSync(input, botID, current, now).summary;
}

export function summarizeServerCatalogPlan(input, reservations, botID, current, now = Date.now()) {
  return prepareSync(input, botID, current, now, reservations).summary;
}

// By default the only network call is a Catalog query. Callers that are authorized
// to publish can pass the fingerprint of the reviewed plan. No automatic write retry.
export async function syncCatalog(input, credentials, { approvedFingerprint, clock = Date.now } = {}) {
  const current = await readCatalog(credentials);
  const now = clock();
  const { actions, summary } = prepareSync(input, credentials.botID, current, now);
  if (approvedFingerprint === undefined) return summary;
  if (approvedFingerprint !== summary.fingerprint) throw new Error("Catalog plan changed. Review a new dry run.");

  const { stock, marker, sources, expectedSources, coverage } = input;
  for (const action of actions) {
    const actionTime = clock();
    reconcileReservations(sources, expectedSources, actionTime, coverage);
    if (action.expiresAt && yardExpiry(action.expiresAt) <= actionTime) {
      throw new Error("Yard approval expired. Review a new dry run.");
    }
    if (actionTime - now > maxReservationAge || actionTime - Date.parse(marker.updatedAt) > 48 * 3600_000 ||
        actionTime - Date.parse(stock.updatedAt) > 48 * 3600_000) {
      throw new Error("Stock snapshot is no longer current. Run a fresh dry run.");
    }
    await sendCatalogAction(action, credentials);
  }
  return summary;
}
