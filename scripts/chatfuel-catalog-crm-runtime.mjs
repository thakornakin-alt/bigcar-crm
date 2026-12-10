import { readFile } from "node:fs/promises";
import { createMachineCredential, createGoogleReadCredential } from "./chatfuel-catalog-machine-auth.mjs";
import { createCrmReaders, createOriginalRtReader, readCrmCatalogInput } from "./chatfuel-catalog-crm-source.mjs";
import { createPgCatalogReader } from "./chatfuel-catalog-pg-reader.mjs";

async function readJsonFile(path) {
  return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
}

function readEndpoint(url, token, fetchImpl) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash || !token) {
    throw new Error("An approved HTTPS evidence feed and its read credential are required");
  }
  return async () => {
    try {
      const response = await fetchImpl(endpoint, {
        method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        redirect: "error", signal: AbortSignal.timeout(15_000)
      });
      if (!response.ok) throw new Error();
      return await response.json();
    } catch {
      throw new Error("An approved booking evidence feed did not return data");
    }
  };
}

function independentEvidence(env, fetchImpl, scheduled) {
  if (env.CATALOG_CHANNEL_COVERAGE_URL) {
    return readEndpoint(env.CATALOG_CHANNEL_COVERAGE_URL, env.CATALOG_CHANNEL_COVERAGE_READ_TOKEN, fetchImpl);
  }
  if (env.CATALOG_CHANNEL_INVENTORY) {
    const { inventoryReference, inventoryReviewedAt, inventoryValidUntil, channels } =
      JSON.parse(env.CATALOG_CHANNEL_INVENTORY);
    if (!Array.isArray(channels)) throw new Error("An approved channel inventory is required");
    const reads = channels.map(channel => {
      const { name, state, reference, checkedAt, evidenceUrl, tokenSetting } = channel;
      if (state === "inactive") {
        return async () => ({ name, state, reference, checkedAt, method: "authoritative-reconciliation" });
      }
      if (state !== "active" || !/^CATALOG_EVIDENCE_[A-Z0-9_]+_TOKEN$/.test(tokenSetting ?? "")) {
        throw new Error("Each active channel needs its own approved evidence source");
      }
      const read = readEndpoint(evidenceUrl, env[tokenSetting], fetchImpl);
      return async () => {
        const result = await read();
        return {
          name, state, reference, checkedAt: result.checkedAt, blockedPlates: result.blockedPlates,
          method: "authoritative-reconciliation"
        };
      };
    });
    return async () => ({
      inventoryReference, inventoryReviewedAt, inventoryValidUntil,
      channels: await Promise.all(reads.map(read => read()))
    });
  }
  if (scheduled) throw new Error("Scheduled plans require approved online channel evidence");
  return () => readJsonFile(env.CATALOG_CHANNEL_COVERAGE);
}

export async function loadCrmDryRunInput(env, { scheduled = false, fetchImpl = fetch, now = Date.now, Pool } = {}) {
  const project = env.CATALOG_SUPABASE_PROJECT_REF;
  const transport = env.CATALOG_STORE_TRANSPORT ?? "rest";
  const postgres = transport === "postgresql";
  if (!/^[a-z0-9]{20}$/.test(project ?? "") || !["rest", "postgresql"].includes(transport) ||
      (!postgres && env.CATALOG_SUPABASE_ORIGIN !== `https://${project}.supabase.co`)) {
    throw new Error("Confirm the Supabase project reference and origin");
  }
  const channels = JSON.parse(env.CATALOG_EXTRA_CHANNELS ?? "null");
  if (!Array.isArray(channels) || new Set(channels).size !== channels.length ||
      channels.some(name => name !== "legacy-realtime")) {
    throw new Error("Confirm and configure all operational booking and sales sources");
  }

  const dependencies = { fetchImpl, now };
  const machine = !postgres && (scheduled || env.CATALOG_OIDC_TOKEN_ENDPOINT) ? createMachineCredential({
    issuer: env.CATALOG_OIDC_ISSUER, tokenEndpoint: env.CATALOG_OIDC_TOKEN_ENDPOINT,
    clientID: env.CATALOG_OIDC_CLIENT_ID, clientSecret: env.CATALOG_OIDC_CLIENT_SECRET,
    subject: env.CATALOG_OIDC_SUBJECT, audience: env.CATALOG_OIDC_AUDIENCE, scope: env.CATALOG_OIDC_SCOPE
  }, dependencies) : undefined;
  const google = (prefix, scope) => createGoogleReadCredential({
    clientID: env[`CATALOG_${prefix}_CLIENT_ID`],
    clientSecret: env[`CATALOG_${prefix}_CLIENT_SECRET`],
    refreshToken: env[`CATALOG_${prefix}_REFRESH_TOKEN`],
    scope: `https://www.googleapis.com/auth/${scope}.readonly`
  }, dependencies);
  const sheets = scheduled || env.CATALOG_SHEETS_REFRESH_TOKEN ? google("SHEETS", "spreadsheets") : undefined;
  // Gmail is conditional: obtaining its token can wait until raw RT is needed.
  let gmail;
  const getGmailToken = scheduled || env.CATALOG_GMAIL_REFRESH_TOKEN
    ? () => (gmail ??= google("GMAIL", "gmail"))() : undefined;
  const coverage = independentEvidence(env, fetchImpl, scheduled);
  const extraFeeds = channels.map(name => {
    const read = scheduled || env.CATALOG_LEGACY_REALTIME_URL
      ? readEndpoint(env.CATALOG_LEGACY_REALTIME_URL, env.CATALOG_LEGACY_REALTIME_READ_TOKEN, fetchImpl)
      : () => readJsonFile(env.CATALOG_LEGACY_REALTIME_STORE);
    return {
      name,
      read: async () => {
        const { waiting } = await read();
        if (!Array.isArray(waiting) || waiting.some(row => ![
          "WAITING", "MATCHED", "BOOKED", "FAILED", "DUPLICATED", "CANCELLED"
        ].includes(row?.status))) throw new Error("Legacy realtime store is incomplete or has an unknown status");
        return waiting.filter(row => row.status !== "CANCELLED").map(row => row.plate);
      }
    };
  });
  const pgReader = postgres ? createPgCatalogReader({
    project, host: env.CATALOG_PG_HOST, port: Number(env.CATALOG_PG_PORT ?? 5432),
    password: env.CATALOG_PG_PASSWORD, ca: env.CATALOG_PG_CA_FILE
      ? await readFile(env.CATALOG_PG_CA_FILE, "utf8") : undefined
  }, { Pool }) : undefined;
  try {
    const readers = createCrmReaders({
      spreadsheetID: env.CATALOG_SHEETS_ID, sheetsToken: env.CATALOG_SHEETS_READ_TOKEN, getSheetsToken: sheets,
      supabaseOrigin: env.CATALOG_SUPABASE_ORIGIN, supabaseKey: env.CATALOG_SUPABASE_PUBLISHABLE_KEY,
      supabaseReadToken: env.CATALOG_SUPABASE_READ_TOKEN, getSupabaseToken: machine,
      storeReader: pgReader?.readStore, fetchImpl
    });
    return await readCrmCatalogInput({
      ...readers, extraFeeds, coverage,
      reviews: env.CATALOG_REVIEWED_CONDITIONS ? await readJsonFile(env.CATALOG_REVIEWED_CONDITIONS) : [],
      readOriginalRt: createOriginalRtReader({
        readStore: readers.readStore, gmailToken: env.CATALOG_GMAIL_READ_TOKEN, getGmailToken, fetchImpl
      })
    }, now);
  } finally {
    if (pgReader) await pgReader.close();
  }
}
