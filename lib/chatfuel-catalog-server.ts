import { randomUUID } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { compareAndSwapJsonStore, jsonStoreInfo, readJsonStore, readJsonStoreSnapshot } from "@/lib/json-store";
import { readStockImportIntegrity } from "@/lib/stock-import-integrity";
import { getStockSnapshot, getStockSnapshotVersion } from "@/lib/stock/stock-snapshot";
import { runServerCatalogPlan } from "@/scripts/chatfuel-catalog-server-runtime.mjs";
import { claimCatalogJob, emptyCatalogJob, finishCatalogJob, queueCatalogJob,
  type CatalogJob } from "@/scripts/chatfuel-catalog-job.mjs";

const key = "chatfuel-catalog-dry-run.json";

export function catalogServerEnabled() {
  return process.env.VERCEL_ENV === "production" && ["manual", "1"].includes(process.env.CATALOG_SERVER_DRY_RUN || "") &&
    jsonStoreInfo().provider === "supabase";
}

export function catalogServerEventsEnabled() {
  return catalogServerEnabled() && process.env.CATALOG_SERVER_DRY_RUN === "1";
}

async function changeJob(update: (job: CatalogJob) => CatalogJob | null) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { data, revision } = await readJsonStoreSnapshot(key, emptyCatalogJob);
    const next = update(data);
    if (!next) return null;
    if ((await compareAndSwapJsonStore(key, next, revision)).updated) return next;
  }
  throw new Error("catalog-job-conflict");
}

async function runQueuedCatalogPlan() {
  const id = randomUUID();
  const claimed = await changeJob(job => claimCatalogJob(job, id, Date.now()));
  if (!claimed) return;
  let result: Awaited<ReturnType<typeof runServerCatalogPlan>>;
  try {
    const reviews = await readJsonStore<unknown[]>("chatfuel-reviewed-stock.json", []);
    result = await runServerCatalogPlan(process.env, {
      readMarker: getStockSnapshotVersion, readSnapshot: getStockSnapshot,
      readImportIntegrity: readStockImportIntegrity, readStore: name => readJsonStore(name, null), reviews
    });
  } catch {
    result = { error: "catalog-source-unavailable", pause: null };
  }
  await changeJob(job => finishCatalogJob(job, claimed, result, Date.now()));
}

export function deferCatalogRefresh(prepare?: () => Promise<void>, periodic = false, manual = false) {
  if (manual ? !catalogServerEnabled() : !catalogServerEventsEnabled()) return;
  try {
    waitUntil((async () => {
      if (prepare) await prepare();
      const generation = randomUUID();
      await changeJob(job => queueCatalogJob(job, generation, periodic));
      await runQueuedCatalogPlan();
      await runQueuedCatalogPlan();
    })().catch(() => console.warn("[catalog] Dry-run job unavailable")));
  } catch {
    console.warn("[catalog] Dry-run scheduling unavailable");
  }
}

export async function catalogDryRunStatus() {
  if (!catalogServerEnabled()) return { enabled: false };
  const job = await readJsonStore(key, emptyCatalogJob);
  return {
    enabled: true, mode: "dry-run", checkedAt: job.checkedAt, pending: job.pending,
    plan: job.result ? {
      ...job.result, fresh: !job.pending && Date.now() < Date.parse(job.result.stockExpiresAt)
    } : null,
    error: job.error, managedOffersToPause: job.pause
  };
}
