import { createCrmReaders } from "./chatfuel-catalog-crm-source.mjs";
import { createGoogleReadCredential } from "./chatfuel-catalog-machine-auth.mjs";
import { readCatalog } from "./chatfuel-catalog-preview.mjs";
import { findServerRt, planCrmServerCatalog, pauseCount, CatalogSourceFailure } from "./chatfuel-catalog-server-plan.mjs";

export async function runServerCatalogPlan(env, adapters) {
  const secret = env.CATALOG_SERVER_IDENTITY_SECRET;
  if (!/^[a-f0-9]{24}$/i.test(env.CATALOG_SERVER_BOT_ID ?? "") ||
      !env.CATALOG_SERVER_EDITOR_TOKEN || typeof secret !== "string" || secret.length < 32) {
    return { error: "catalog-not-configured", pause: null };
  }
  let catalog;
  try {
    catalog = await readCatalog({ token: env.CATALOG_SERVER_EDITOR_TOKEN, botID: env.CATALOG_SERVER_BOT_ID });
    const google = (prefix, scope) => createGoogleReadCredential({
      clientID: env[`CATALOG_${prefix}_CLIENT_ID`],
      clientSecret: env[`CATALOG_${prefix}_CLIENT_SECRET`],
      refreshToken: env[`CATALOG_${prefix}_REFRESH_TOKEN`],
      scope: `https://www.googleapis.com/auth/${scope}.readonly`
    });
    const sheets = createCrmReaders({
      spreadsheetID: env.CATALOG_SHEETS_ID, getSheetsToken: google("SHEETS", "spreadsheets"),
      storeReader: adapters.readStore
    });
    const gmail = google("GMAIL", "gmail");
    const result = await planCrmServerCatalog({
      ...adapters, readColumns: sheets.readColumns, identitySecret: secret,
      botID: env.CATALOG_SERVER_BOT_ID, readCatalog: async () => catalog,
      readOriginal: async input => findServerRt({ ...input, token: await gmail() })
    });
    return { result };
  } catch (error) {
    let pause = null;
    if (catalog) {
      try { pause = pauseCount(catalog, secret); } catch { /* Unverified Catalog state. */ }
    }
    return { error: error instanceof CatalogSourceFailure ? error.code : "catalog-or-source-unavailable", pause };
  }
}
