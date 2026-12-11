import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";

const authSecret = "booking-delivery-auth-compatibility-test-secret";

function sessionToken(sessionVersion = 1, role = "sales") {
  const now = Date.now();
  const user = {
    id: "USER-TEST",
    email: "test@example.com",
    firstName: "Test",
    lastName: "User",
    nickname: "Tester",
    phone: "",
    lineId: "",
    lineQrUrl: "",
    avatarUrl: "",
    position: "Sales",
    branch: "",
    role,
    locked: false,
    createdAt: "",
    updatedAt: ""
  };
  const payload = Buffer.from(JSON.stringify({ user, sessionVersion, iat: now, exp: now + 60_000 })).toString("base64url");
  const signature = createHmac("sha256", authSecret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

async function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

async function startServer(authEnforcement, dataDir) {
  const port = await availablePort();
  const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      AUTH_SECRET: authSecret,
      BIG_CAR_DATA_DIR: dataDir,
      BIG_CAR_STORE_PROVIDER: "json",
      DATA_PROVIDER: "json",
      SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      GOOGLE_APPS_SCRIPT_URL: "",
      CATALOG_SERVER_DRY_RUN: "manual",
      VERCEL_ENV: "preview",
      RDD_AUTH_ENFORCEMENT_ENABLED: String(authEnforcement)
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const baseUrl = `http://127.0.0.1:${port}`;

  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Next server exited before readiness:\n${output}`);
    try {
      await fetch(`${baseUrl}/robots.txt`);
      return { baseUrl, child, output: () => output };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  child.kill();
  throw new Error(`Next server did not become ready:\n${output}`);
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  child.kill();
  await new Promise((resolve) => {
    child.once("exit", resolve);
    setTimeout(resolve, 5_000);
  });
}

test("Booking Delivery GET remains rollback-safe while write auth stays enforced", { timeout: 120_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "booking-delivery-auth-test-"));
  await writeFile(path.join(dataDir, "booking-delivery.json"), JSON.stringify({
    records: [
      { id: "OWNED", bookingId: "BK-OWNED", ownerUserId: "USER-TEST", status: "ยอดจอง" },
      { id: "UNASSIGNED", bookingId: "BK-UNASSIGNED", status: "ยอดจอง" }
    ]
  }), "utf8");
  await writeFile(path.join(dataDir, "auth-credentials-v2.json"), JSON.stringify({
    credentials: {
      "USER-TEST": {
        userId: "USER-TEST",
        algorithm: "scrypt",
        version: 2,
        salt: "fixture",
        verifier: "fixture",
        parameters: { N: 32768, r: 8, p: 1, keyLength: 64, maxmem: 67108864 },
        sessionVersion: 1,
        createdAt: "2026-08-24T00:00:00.000Z",
        updatedAt: "2026-08-24T00:00:00.000Z"
      }
    }
  }), "utf8");

  try {
    const disabled = await startServer(false, dataDir);
    try {
      await t.test("flag=false + anonymous GET + scope=all succeeds", async () => {
        const response = await fetch(`${disabled.baseUrl}/api/booking-delivery?scope=all`);
        assert.equal(response.status, 200, disabled.output());
        const body = await response.json();
        assert.equal(body.records.length, 2);
      });

      await t.test("flag=false + anonymous GET + scope=mine returns zero matches", async () => {
        const response = await fetch(`${disabled.baseUrl}/api/booking-delivery?scope=mine`);
        assert.equal(response.status, 200, disabled.output());
        const body = await response.json();
        assert.deepEqual(body.records, []);
      });

      await t.test("PATCH without auth remains 401", async () => {
        const response = await fetch(`${disabled.baseUrl}/api/booking-delivery`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: "OWNED", workflowStatus: "รอส่งมอบ" })
        });
        assert.equal(response.status, 401, disabled.output());
      });
    } finally {
      await stopServer(disabled.child);
    }

    const enabled = await startServer(true, dataDir);
    try {
      await t.test("flag=true + anonymous GET returns 401", async () => {
        const response = await fetch(`${enabled.baseUrl}/api/booking-delivery`);
        assert.equal(response.status, 401);
      });

      await t.test("flag=true + authenticated GET succeeds", async () => {
        const response = await fetch(`${enabled.baseUrl}/api/booking-delivery`, {
          headers: { Cookie: `bigcar_sales_profile=${sessionToken()}` }
        });
        assert.equal(response.status, 200, enabled.output());
        const body = await response.json();
        assert.equal(body.records.length, 2);
      });

      await t.test("sessionVersion mismatch is rejected", async () => {
        const response = await fetch(`${enabled.baseUrl}/api/booking-delivery`, {
          headers: { Cookie: `bigcar_sales_profile=${sessionToken(2)}` }
        });
        assert.equal(response.status, 401, enabled.output());
      });

      await t.test("authenticated delivery and cancellation update only fixture records", async () => {
        const url = `${enabled.baseUrl}/api/booking-delivery`;
        const headers = { Cookie: `bigcar_sales_profile=${sessionToken()}`, "Content-Type": "application/json" };
        for (const fields of [{ workflowStatus: "รอส่งมอบ" }, { status: "ยกเลิก", cancelReason: "fixture" }]) {
          const response = await fetch(url, { method: "PATCH", headers, body: JSON.stringify({ id: "OWNED", ...fields }) });
          assert.equal(response.status, 200, enabled.output());
          const { record } = await response.json();
          assert.equal(record.id, "OWNED");
          assert.equal(fields.status ? record.status : record.workflowStatus, fields.status ?? fields.workflowStatus);
        }
      });

      await t.test("Catalog admin route rejects sales users and cross-origin admin requests, and stays disabled in Preview", async () => {
        const url = `${enabled.baseUrl}/api/admin/chatfuel-catalog`;
        const sales = { Cookie: `bigcar_sales_profile=${sessionToken()}` };
        const admin = { Cookie: `bigcar_sales_profile=${sessionToken(1, "admin")}` };
        assert.equal((await fetch(url, { headers: sales })).status, 403);
        const response = await fetch(url, { headers: admin });
        assert.equal(response.status, 200, enabled.output());
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.deepEqual(await response.json(), { enabled: false });
        assert.equal((await fetch(url, { method: "POST", headers: { ...admin, Origin: "https://untrusted.example" } })).status, 403);
        assert.equal((await fetch(url, { method: "POST", headers: admin })).status, 403);
        assert.equal((await fetch(url, { method: "POST", headers: { ...admin, Origin: enabled.baseUrl } })).status, 409);
      });
    } finally {
      await stopServer(enabled.child);
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
