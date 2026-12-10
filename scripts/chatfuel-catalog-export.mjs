import { readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { planStockEligibility, reconcileReservations, requiredSources } from "./chatfuel-catalog-preview.mjs";

const stockFields = [
  "plate", "status", "brand", "model", "year", "mileage", "color", "gear",
  "parkingLocation", "ราคาเสนอขายRT", "pdiNote", "vehicleGroup", "trim", "engineDisplacement", "saleApproved", "yardApprovalExpiresAt"
];

async function readJson(path) {
  return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
}

function projectStock(stock) {
  if (!Array.isArray(stock?.vehicles)) throw new Error("Missing stock rows");
  const vehicles = stock.vehicles.map(vehicle => {
    if (!vehicle || typeof vehicle !== "object" || Array.isArray(vehicle)) throw new Error("Invalid stock row");
    const fields = stockFields.filter(field => Object.hasOwn(vehicle, field)).map(field => {
      const value = vehicle[field];
      if (field === "saleApproved" && typeof value === "boolean") return [field, value];
      if (value !== null && typeof value !== "string" && typeof value !== "number") throw new Error("Invalid stock field");
      return [field, value];
    });
    if (vehicle.conditionReview != null) fields.push(["conditionReview", vehicle.conditionReview]);
    return Object.fromEntries(fields);
  });
  return { version: stock.version, updatedAt: stock.updatedAt, total: stock.total, vehicles };
}

function lineFeed({ capturedAt, complete, byPlate }) {
  if (typeof byPlate !== "object" || byPlate === null || Array.isArray(byPlate)) throw new Error("Invalid LINE export");
  const rows = Object.values(byPlate);
  if (rows.some(row => typeof row?.active !== "boolean" || typeof row.plateNormalized !== "string" || !row.plateNormalized.trim())) {
    throw new Error("Invalid LINE record");
  }
  return { name: "line", capturedAt, complete, blockedPlates: rows.filter(row => row.active).map(row => row.plateNormalized) };
}

export async function buildStockPackage(directory, now = () => Date.now()) {
  const [rawStock, marker, manifest] = await Promise.all(
    ["stock-snapshot.json", "stock-snapshot-version.json", "channels.json"].map(file => readJson(join(directory, file)))
  );
  if (!Array.isArray(manifest?.expectedSources) ||
      manifest.expectedSources.some(name => typeof name !== "string" || !/^[a-z][a-z0-9-]*$/.test(name)) ||
      new Set([...requiredSources, ...manifest.expectedSources]).size !== requiredSources.length + manifest.expectedSources.length) {
    throw new Error("Invalid channel manifest");
  }
  const sources = await Promise.all([...requiredSources, ...manifest.expectedSources].map(async name => {
    const raw = await readJson(join(directory, name === "line" ? "line-reservations.json" : `${name}.json`));
    if (name === "line") return lineFeed(raw);
    const { capturedAt, complete, blockedPlates } = raw;
    return { name, capturedAt, complete, blockedPlates };
  }));
  const stock = projectStock(rawStock);
  const capturedAt = now();
  const reservations = reconcileReservations(sources, manifest.expectedSources, capturedAt, manifest.coverage);
  planStockEligibility(stock, marker, reservations, capturedAt);
  return {
    stock,
    marker: { version: marker.version, updatedAt: marker.updatedAt },
    sources,
    expectedSources: manifest.expectedSources,
    coverage: manifest.coverage
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [directory, output] = process.argv.slice(2);
    if (!directory || !output || process.argv.length !== 4) throw new Error("Two arguments required");
    const target = resolve(output);
    const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
    const parent = await realpath(dirname(target));
    const location = relative(root, parent);
    if (!isAbsolute(location) && location !== ".." && !location.startsWith(`..${sep}`)) {
      throw new Error("Store the package outside the repository");
    }
    const stockPackage = await buildStockPackage(resolve(directory));
    await writeFile(target, JSON.stringify(stockPackage), { flag: "wx", mode: 0o600 });
    console.log("Read-only stock package created.");
  } catch {
    console.error("Export refused. Check the local input files, source freshness and coverage, and use a new package path outside the checkout.");
    process.exitCode = 1;
  }
}
