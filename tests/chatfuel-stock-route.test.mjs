import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import test from "node:test";

const token = "chatfuel-test-token-with-at-least-32-characters";

async function availablePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

async function startServer() {
  const port = await availablePort();
  const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      CHATFUEL_STOCK_TOKEN: token,
      AUTH_SECRET: "fixture-auth-secret-for-next-middleware-only",
      RDD_AUTH_ENFORCEMENT_ENABLED: "true",
      BIG_CAR_STORE_PROVIDER: "json",
      DATA_PROVIDER: "json",
      GOOGLE_APPS_SCRIPT_URL: "",
      SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) throw new Error(output);
    try {
      await fetch(`${baseUrl}/robots.txt`);
      return { baseUrl, child, output: () => output };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`server timeout\n${output}`);
}

async function stopServer(child) {
  if (child.exitCode === null) child.kill();
  await new Promise((resolve) => {
    child.once("exit", resolve);
    setTimeout(resolve, 5000);
  });
}

const auth = { Authorization: `Bearer ${token}` };

test("Chatfuel stock route authenticates and searches mock stock via GET and POST", { timeout: 120000 }, async (t) => {
  const server = await startServer();
  t.after(() => stopServer(server.child));

  for (const method of ["GET", "POST"]) {
    const admin = await fetch(`${server.baseUrl}/api/admin/chatfuel-catalog`, {
      method, headers: { Authorization: `Bearer ${token}`, Origin: server.baseUrl }, redirect: "manual"
    });
    assert.equal(admin.status, 401);
  }

  const unauthorized = await fetch(`${server.baseUrl}/api/chatfuel/stock?q=Toyota`);
  assert.equal(unauthorized.status, 401);
  const wrongToken = await fetch(`${server.baseUrl}/api/chatfuel/stock?q=Toyota`, { headers: { Authorization: "Bearer wrong-token" } });
  assert.equal(wrongToken.status, 401);

  const getResponse = await fetch(`${server.baseUrl}/api/chatfuel/stock?brand=Toyota&maxPrice=800000`, { headers: auth });
  const getBody = await getResponse.json();
  assert.equal(getResponse.status, 200);
  assert.equal(getBody.source, "mock_fixture");
  assert.equal(getBody.databaseAccess, false);
  assert.equal(getBody.total, 1);
  assert.equal(getBody.vehicles[0].id, "MOCK-001");
  assert.match(getBody.message, /พบรถ 1 คัน/);

  const postResponse = await fetch(`${server.baseUrl}/api/chatfuel/stock`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "Mazda 2", year: 2023, budget: 500000, maxMileage: 20000 })
  });
  const postBody = await postResponse.json();
  assert.equal(postResponse.status, 200);
  assert.equal(postBody.total, 1);
  assert.equal(postBody.vehicles[0].id, "MOCK-004");

  const excluded = await fetch(`${server.baseUrl}/api/chatfuel/stock?q=BMW`, { headers: auth });
  const excludedBody = await excluded.json();
  assert.equal(excluded.status, 200);
  assert.equal(excludedBody.total, 0);
  assert.match(excludedBody.message, /ไม่พบรถ/);

  const invalid = await fetch(`${server.baseUrl}/api/chatfuel/stock`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: "{invalid"
  });
  assert.equal(invalid.status, 400);

  assert.doesNotMatch(server.output(), /supabase|apps_script_request|line|gmail/i);
});
