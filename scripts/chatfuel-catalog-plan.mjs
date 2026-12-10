import { readFile } from "node:fs/promises";
import { summarizeCatalogPlan, planStockEligibility, reconcileReservations } from "./chatfuel-catalog-preview.mjs";
import { searchCatalogStock } from "./chatfuel-catalog-recommend.mjs";
import { createCrmReaders, createOriginalRtReader, readCrmCatalogInput } from "./chatfuel-catalog-crm-source.mjs";

let stage = "local stock package";
try {
  const [packagePath, query] = process.argv.slice(2);
  if (!packagePath) throw new Error("Missing stock package");
  const fromCrm = packagePath === "--crm";
  let stockPackage;
  if (fromCrm) {
    stage = "approved read-only CRM sources";
    const env = process.env;
    const channels = JSON.parse(env.CATALOG_EXTRA_CHANNELS ?? "null");
    if (!Array.isArray(channels) || channels.some(name => name !== "legacy-realtime")) {
      throw new Error("Confirm and configure all operational booking and sales sources");
    }
    const readers = createCrmReaders({
      spreadsheetID: env.CATALOG_SHEETS_ID,
      sheetsToken: env.CATALOG_SHEETS_READ_TOKEN,
      supabaseOrigin: env.CATALOG_SUPABASE_ORIGIN,
      supabaseKey: env.CATALOG_SUPABASE_PUBLISHABLE_KEY,
      supabaseReadToken: env.CATALOG_SUPABASE_READ_TOKEN
    });
    const extraFeeds = channels.map(name => ({
      name,
      read: async () => {
        const { waiting } = JSON.parse(await readFile(env.CATALOG_LEGACY_REALTIME_STORE, "utf8"));
        if (!Array.isArray(waiting)) throw new Error("Legacy realtime store is incomplete");
        return waiting.filter(row => row.status !== "CANCELLED").map(row => row.plate);
      }
    }));
    stockPackage = await readCrmCatalogInput({
      ...readers, extraFeeds,
      coverage: JSON.parse((await readFile(env.CATALOG_CHANNEL_COVERAGE, "utf8")).replace(/^\uFEFF/, "")),
      reviews: env.CATALOG_REVIEWED_CONDITIONS
        ? JSON.parse((await readFile(env.CATALOG_REVIEWED_CONDITIONS, "utf8")).replace(/^\uFEFF/, "")) : [],
      readOriginalRt: createOriginalRtReader({ readStore: readers.readStore, gmailToken: env.CATALOG_GMAIL_READ_TOKEN })
    });
  } else {
    stockPackage = JSON.parse((await readFile(packagePath, "utf8")).replace(/^\uFEFF/, ""));
  }
  stage = "local Catalog context";
  process.stdin.setEncoding("utf8");
  let context = "";
  for await (const chunk of process.stdin) context += chunk;
  const { catalog, botID, identitySecret } = JSON.parse(context.replace(/^\uFEFF/, ""));
  if (!Array.isArray(catalog) || !botID || typeof identitySecret !== "string" || identitySecret.length < 32) {
    throw new Error("Invalid context");
  }
  stage = "snapshot and channel validation";
  const summary = summarizeCatalogPlan({ ...stockPackage, identitySecret }, botID, catalog);
  if (query) {
    const now = Date.now();
    const { stock, marker, sources, expectedSources, coverage } = stockPackage;
    const reservations = reconcileReservations(sources, expectedSources, now, coverage);
    const { products } = planStockEligibility(stock, marker, reservations, now);
    summary.customerSearch = searchCatalogStock(products, query.startsWith("{") ? JSON.parse(query) : query);
  }
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
} catch {
  console.error(`Catalog plan refused during ${stage}.`);
  process.exitCode = 1;
}
