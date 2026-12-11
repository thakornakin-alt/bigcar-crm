import type { ServerPlan } from "./chatfuel-catalog-server-plan.mjs";

export function runServerCatalogPlan(env: NodeJS.ProcessEnv, adapters: {
  readMarker: () => Promise<unknown>;
  readSnapshot: () => Promise<unknown>;
  readImportIntegrity: () => Promise<unknown>;
  readStore: (name: string) => Promise<unknown>;
  reviews?: unknown[];
}): Promise<{ result: ServerPlan } | { error: string; pause: number | null }>;
