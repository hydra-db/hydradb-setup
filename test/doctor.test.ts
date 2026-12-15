import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runDoctor } from "../src/doctor";
import { explainError } from "../src/api";
import { resolveCreds, mcpEnv } from "../src/creds";
import { writeLogin } from "../src/config";
import { sandbox, write, fakeFetch, KEY } from "./helpers";

const ok = (data: unknown) => ({ status: 200, body: { success: true, data } });
function happy(overrides: Record<string, () => { status: number; body: unknown }> = {}) {
  let polls = 0;
  return fakeFetch({
    "GET /databases": () => ok({ tenants: ["db1"] }),
    "GET /databases/status": () => ok({ database: "db1", infra: { ready_for_ingestion: true } }),
    "POST /context/ingest": () => ok({ results: [{ id: "hydradb_setup_check" }] }),
    "GET /context/status": () => ok({ statuses: [{ indexing_status: polls++ ? "completed" : "queued" }] }),
    "POST /query": () => ok({ chunks: [{ text: "x" }] }),
    ...overrides,
  });
}
const env = (s: { env: Record<string, string> }) => ({ ...s.env, HYDRADB_API_KEY: KEY, HYDRADB_DATABASE: "db1" });

test("doctor: key → database → store → recall round trip", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = happy();
  const r = await runDoctor({ dir: s.dir, env: env(s), fetchFn: ff.fn, sleep: async () => undefined });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.checks.map((c) => c.name), ["key", "database", "store", "recall"]);
  assert.ok(!JSON.stringify(r).includes(KEY));
  const ingest = ff.calls.find((c) => c.url.pathname === "/context/ingest")!;
  assert.equal(ingest.headers["API-Version"], "2");
});

test("doctor: 401 says to log in again", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const r = await runDoctor({ dir: s.dir, env: env(s), fetchFn: happy({ "GET /databases": () => ({ status: 401, body: { error: { code: "UNAUTHORIZED" } } }) }).fn });
  assert.equal(r.ok, false);
  assert.match(r.checks[0]!.detail, /@hydradb\/cli@latest login/);
});

for (const [code, words] of [["PLAN_LIMITED", /limited mode/], ["DAILY_READ_LIMIT", /today's searches/], ["DAILY_LIMIT", /daily limit/]] as const) {
  test(`doctor: 402 ${code} is explained with the billing link`, async (t) => {
    const s = sandbox(); t.after(s.cleanup);
    const r = await runDoctor({ dir: s.dir, env: env(s), fetchFn: happy({ "POST /context/ingest": () => ({ status: 402, body: { success: false, error: { code, message: "x" } } }) }).fn });
    const store = r.checks.find((c) => c.name === "store")!;
    assert.equal(store.ok, false);
    assert.match(store.detail, words);
    assert.match(store.detail, /dashboard\.hydradb\.com\/billing/);
  });
}

test("doctor: unknown database (404) and a database still provisioning", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const r404 = await runDoctor({ dir: s.dir, env: env(s), fetchFn: happy({ "GET /databases/status": () => ({ status: 404, body: { error: { code: "NOT_FOUND" } } }) }).fn });
  assert.match(r404.checks[1]!.detail, /Not found/);
  const prov = await runDoctor({ dir: s.dir, env: env(s), fetchFn: happy({ "GET /databases/status": () => ok({ infra: { ready_for_ingestion: false } }) }).fn });
  assert.match(prov.checks[1]!.detail, /still being created/);
});

test("doctor: no key at all", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const r = await runDoctor({ dir: s.dir, env: s.env, fetchFn: happy().fn });
  assert.equal(r.ok, false);
  assert.match(r.checks[0]!.detail, /No API key/);
});

test("doctor: indexing never finishes → clear retry message", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  let clock = 0;
  const r = await runDoctor({ dir: s.dir, env: env(s), fetchFn: happy({ "GET /context/status": () => ok({ statuses: [{ indexing_status: "queued" }] }) }).fn, sleep: async () => { clock += 2000; }, now: () => clock, indexTimeoutMs: 6000 });
  assert.match(r.checks.find((c) => c.name === "store")!.detail, /still indexing/);
});

test("explainError reads both envelope and flat error shapes", () => {
  assert.equal(explainError(402, { error: { code: "PLAN_LIMITED" } }).code, "PLAN_LIMITED");
  assert.equal(explainError(402, { code: "DAILY_LIMIT" }).code, "DAILY_LIMIT");
  assert.match(explainError(500, null, "oops").explain, /HydraDB had a problem/);
});

test("credential order: env → .env.local → .env → .hydradb → login, field by field", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  writeLogin(s.env, { version: 1, api_key: "login-key", api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://d", database: "login-db", created_at: "x" });
  let c = resolveCreds(s.dir, s.env);
  assert.deepEqual([c.apiKey, c.database, c.from.apiKey], ["login-key", "login-db", "login"]);
  write(path.join(s.dir, ".hydradb"), JSON.stringify({ database: "link-db", collection: "col" }));
  c = resolveCreds(s.dir, s.env);
  assert.deepEqual([c.apiKey, c.database, c.collection, c.from.database], ["login-key", "link-db", "col", ".hydradb"]);
  write(path.join(s.dir, ".env"), "HYDRADB_API_KEY=dotenv-key\n");
  write(path.join(s.dir, ".env.local"), "HYDRADB_DATABASE=local-db\n");
  c = resolveCreds(s.dir, s.env);
  assert.deepEqual([c.apiKey, c.from.apiKey, c.database, c.from.database], ["dotenv-key", ".env", "local-db", ".env.local"]);
  c = resolveCreds(s.dir, { ...s.env, HYDRADB_API_KEY: "env-key", HYDRADB_BASE_URL: "http://localhost:9/" });
  assert.deepEqual([c.apiKey, c.from.apiKey, c.baseUrl], ["env-key", "env", "http://localhost:9"]);
  const e = mcpEnv(c, { PATH: "/bin" });
  assert.deepEqual([e.HYDRADB_API_KEY, e.HYDRADB_DATABASE, e.HYDRADB_COLLECTION, e.PATH], ["env-key", "local-db", "col", "/bin"]);
});
