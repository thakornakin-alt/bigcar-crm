import pg from "pg";

const login = "bigcar_catalog_sql_login";
const keys = new Set([
  "line-reservations.json", "realtime-booking-v2.json", "booking-delivery.json", "stock-import-staging.json"
]);

export function createPgCatalogReader(config, { Pool = pg.Pool } = {}) {
  const { project, host, port, password, ca } = config;
  const sharedPooler = /^aws-[a-z0-9-]+\.pooler\.supabase\.com$/.test(host ?? "");
  if (!/^[a-z0-9]{20}$/.test(project ?? "") ||
      !(sharedPooler ? [5432, 6543].includes(port) : host === `db.${project}.supabase.co` && port === 5432) ||
      !password || typeof ca !== "string" || !ca.startsWith("-----BEGIN CERTIFICATE-----")) {
    throw new Error("An approved Supabase endpoint and dedicated TLS credential are required");
  }
  const pool = new Pool({
    host, port, database: "postgres", user: sharedPooler ? `${login}.${project}` : login, password,
    ssl: { ca, rejectUnauthorized: true, servername: host },
    max: 1, connectionTimeoutMillis: 8000, query_timeout: 10000
  });
  // Idle errors must not expose database details or credentials.
  pool.on("error", () => {});
  return {
    async readStore(key) {
      if (!keys.has(key)) throw new Error("CRM store key is outside the reader scope");
      let client;
      let failed = false;
      try {
        client = await pool.connect();
        await client.query("BEGIN READ ONLY");
        await client.query("SET LOCAL statement_timeout = '8s'");
        const { rows } = await client.query({
          text: "SELECT public.catalog_read_store($1::text) AS payload",
          values: [key]
        });
        await client.query("COMMIT");
        return rows[0]?.payload;
      } catch {
        failed = true;
        if (client) await client.query("ROLLBACK").catch(() => {});
        throw new Error("The scoped PostgreSQL Catalog RPC could not be read");
      } finally {
        if (client) client.release(failed);
      }
    },
    close: () => pool.end()
  };
}
