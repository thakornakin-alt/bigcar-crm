import { readFile } from "node:fs/promises";
import { summarizeCatalogPlan, planStockEligibility, reconcileReservations } from "./chatfuel-catalog-preview.mjs";
import { searchCatalogStock } from "./chatfuel-catalog-recommend.mjs";
import { loadCrmDryRunInput } from "./chatfuel-catalog-crm-runtime.mjs";

let stage = "local stock package";
try {
  const [packagePath, query] = process.argv.slice(2);
  if (!packagePath) throw new Error("Missing stock package");
  const scheduled = packagePath === "--scheduled-crm";
  if (scheduled && query) throw new Error("Scheduled plans return aggregate counts only");
  const fromCrm = scheduled || packagePath === "--crm";
  let stockPackage;
  if (fromCrm) {
    stage = "approved read-only CRM sources";
    stockPackage = await loadCrmDryRunInput(process.env, { scheduled });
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
