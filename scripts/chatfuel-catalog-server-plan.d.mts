export type ServerPlan = {
  counts: { create: number; update: number; withdraw: number };
  totalInput: number;
  totalEligible: number;
  totalExcluded: number;
  unchanged: number;
  excluded: Record<string, number>;
  statusBreakdown: Record<string, number>;
  blockedByFeed: Record<string, number>;
  conditionReviewPending: number;
  withMaterialDefects: number;
  stockExpiresAt: string;
};

export class CatalogSourceFailure extends Error {
  code: string;
  constructor(code: string);
}

export function findServerRt(input: {
  token: string;
  marker: { sourceName: string; updatedAt: string };
  stock: Map<string, unknown>;
  staging: unknown;
}): Promise<Map<string, unknown>>;

export function planCrmServerCatalog(input: {
  readMarker: () => Promise<unknown>;
  readSnapshot: () => Promise<unknown>;
  readImportIntegrity: () => Promise<unknown>;
  readColumns: (table: string, fields: Record<string, string>, optional?: string[]) => Promise<unknown[]>;
  readStore: (name: string) => Promise<unknown>;
  readOriginal: (input: { marker: { sourceName: string; updatedAt: string }; stock: Map<string, unknown>; staging: unknown }) => Promise<unknown>;
  readCatalog: () => Promise<unknown[]>;
  identitySecret: string;
  botID: string;
  reviews?: unknown[];
}): Promise<ServerPlan>;

export function pauseCount(catalog: unknown[], identitySecret: string): number;
