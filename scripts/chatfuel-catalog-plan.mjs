import { readFile } from "node:fs/promises";
import { summarizeCatalogPlan } from "./chatfuel-catalog-preview.mjs";

try {
  const [packagePath] = process.argv.slice(2);
  if (!packagePath) throw new Error("Missing stock package");
  const stockPackage = JSON.parse((await readFile(packagePath, "utf8")).replace(/^\uFEFF/, ""));
  process.stdin.setEncoding("utf8");
  let context = "";
  for await (const chunk of process.stdin) context += chunk;
  const { catalog, botID, identitySecret } = JSON.parse(context);
  const summary = summarizeCatalogPlan({ ...stockPackage, identitySecret }, botID, catalog);
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
} catch {
  console.error("Catalog plan refused. Check the RT and PDI columns, snapshot version and completeness, and the freshness of every booking and sales export.");
  process.exitCode = 1;
}
