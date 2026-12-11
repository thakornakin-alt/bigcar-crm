import type { ServerPlan } from "./chatfuel-catalog-server-plan.mjs";

export type CatalogJob = {
  generation: string;
  pending: boolean;
  lease: { id: string; expiresAt: number } | null;
  retryAt: number;
  failures: number;
  checkedAt: string | null;
  result: ServerPlan | null;
  error: string | null;
  pause: number | null;
};
export const emptyCatalogJob: CatalogJob;
export function queueCatalogJob(job: CatalogJob, generation: string, periodic: boolean): CatalogJob | null;
export function claimCatalogJob(job: CatalogJob, id: string, now: number): CatalogJob | null;
export function finishCatalogJob(job: CatalogJob, claimed: CatalogJob,
  outcome: { result: ServerPlan } | { error: string; pause: number | null }, now: number): CatalogJob | null;
