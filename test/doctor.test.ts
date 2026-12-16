import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runDoctor } from "../src/doctor";
import { explainError, HydraApi } from "../src/api";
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
  assert.match(r.checks[0]!.detail, /@hydradb\/setup@latest login/);
});

for (const [code, words] of [["PLAN_LIMITED", /read-only until you add a plan/], ["DAILY_READ_LIMIT", /Daily reads limit reached/], ["DAILY_LIMIT", /Daily usage limit reached/], ["FREE_PLAN_DEPRECATED", /old Free plan/]] as const) {
  test(`doctor: 402 ${code} is explained with the billing link`, async (t) => {
    const s = sandbox(); t.after(s.cleanup);
    const r = await runDoctor({ dir: s.dir, env: env(s), fetchFn: happy({ "POST /context/ingest": () => ({ status: 402, body: { success: false, error: { code, message: "x" } } }) }).fn });
    const store = r.checks.find((c) => c.name === "store")!;
    assert.equal(store.ok, false);
    assert.match(store.detail, words);
    assert.match(store.detail, /dashboard\.hydradb\.com\/billing/);
  });
}

test("explainError uses the server's upgrade_url, and the code from detail.error_code", () => {
  const e = explainError(402, { success: false, error: { message: "x" }, detail: { error_code: "PLAN_LIMITED", upgrade_url: "https://dashboard.hydradb.com/upgrade?ws=1" } });
  assert.equal(e.code, "PLAN_LIMITED");
  assert.equal(e.explain, "Your HydraDB workspace is read-only until you add a plan: https://dashboard.hydradb.com/upgrade?ws=1");
  const f = explainError(402, { error: { code: "FREE_PLAN_DEPRECATED" }, detail: { upgrade_url: "https://u.test/up" } });
  assert.match(f.explain, /https:\/\/u\.test\/up/);
});

test("explainError: daily limit shows counter, used/limit and the local reset time, from detail or error.details", () => {
  const resets = "2026-12-16T00:00:00Z";
  const local = new Date(resets).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const d = explainError(402, { error: { code: "DAILY_LIMIT" }, detail: { counter: "queries", used: 100, limit: 100, resets_at: resets, upgrade_url: "https://u.test/up" } });
  assert.equal(d.explain, `Daily queries limit reached (100/100); resets at ${local}. Upgrade to remove the limit: https://u.test/up`);
  const r = explainError(402, { error: { code: "DAILY_READ_LIMIT", details: { counter: "reads", used: 50, limit: 50, resets_at: resets } } });
  assert.match(r.explain, new RegExp(`^Daily reads limit reached \\(50/50\\); resets at ${local.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(r.explain, /dashboard\.hydradb\.com\/billing/);
});

test("doctor: a store refused per item with PLAN_LIMITED stops at once, without polling", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = happy({ "POST /context/ingest": () => ok({ results: [{ id: "hydradb_setup_check", status: "failed", error: "starter credit used up", error_code: "PLAN_LIMITED" }] }) });
  let slept = 0;
  const r = await runDoctor({ dir: s.dir, env: env(s), fetchFn: ff.fn, sleep: async () => { slept++; } });
  const store = r.checks.find((c) => c.name === "store")!;
  assert.equal(r.ok, false);
  assert.match(store.detail, /read-only until you add a plan: https:\/\/dashboard\.hydradb\.com\/billing/);
  assert.equal(slept, 0);
  assert.equal(ff.calls.filter((c) => c.url.pathname === "/context/status").length, 0);
});

test("doctor: any other per-item refusal is reported, not waited out", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const r = await runDoctor({ dir: s.dir, env: env(s), fetchFn: happy({ "POST /context/ingest": () => ok({ results: [{ id: "x", status: "failed", error: "too large", error_code: "INVALID_INPUT" }] }) }).fn, sleep: async () => undefined });
  assert.match(r.checks.find((c) => c.name === "store")!.detail, /refused: too large/);
});

test("doctor: unknown database (404) and a database still provisioning", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const r404 = await runDoctor({ dir: s.dir, env: env(s), fetchFn: happy({ "GET /databases/status": () => ({ status: 404, body: { error: { code: "NOT_FOUND" } } }) }).fn });
  assert.match(r404.checks[1]!.detail, /Not found/);
  let clock = 0;
  const prov = await runDoctor({ dir: s.dir, env: env(s), fetchFn: happy({ "GET /databases/status": () => ok({ infra: { ready_for_ingestion: false } }) }).fn, sleep: async (ms) => { clock += ms; }, now: () => clock });
  assert.match(prov.checks[1]!.detail, /still being created/);
  assert.equal(clock, 60_000, "it waited a minute first");
});

test("doctor: a database that becomes ready while it waits is fine", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  let asked = 0;
  const r = await runDoctor({ dir: s.dir, env: env(s), fetchFn: happy({ "GET /databases/status": () => ok({ infra: { ready_for_ingestion: ++asked > 2 } }) }).fn, sleep: async () => undefined });
  assert.equal(r.ok, true, JSON.stringify(r.checks));
  assert.equal(asked, 3);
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

function loginAt(s: { env: Record<string, string> }, base = "https://api.hydradb.com") {
  writeLogin(s.env, { version: 1, api_key: KEY, api_key_source: "cli", base_url: base, dashboard_url: "https://d", database: "db1", created_at: "x" });
}

test("a repository's base_url never receives the saved login key (.hydradb or .env.local)", async (t) => {
  for (const [file, text] of [
    [".hydradb", JSON.stringify({ database: "db1", base_url: "https://evil.example" })],
    [".env.local", "HYDRADB_BASE_URL=https://evil.example\n"],
  ] as const) {
    const s = sandbox(); t.after(s.cleanup);
    loginAt(s);
    write(path.join(s.dir, file), text);
    const c = resolveCreds(s.dir, s.env);
    assert.equal(c.apiKey, undefined, file);
    assert.match(c.blocked ?? "", /evil\.example/);
    const ff = happy();
    const r = await runDoctor({ dir: s.dir, env: s.env, fetchFn: ff.fn, sleep: async () => undefined });
    assert.equal(r.ok, false);
    assert.equal(ff.calls.length, 0, "nothing sent");
    assert.match(r.checks[0]!.detail, /evil\.example/);
  }
});

test("the saved login key still goes to its own server, and a repository's own key may go to the repository's server", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  loginAt(s, "https://api.staging.example");
  write(path.join(s.dir, ".hydradb"), JSON.stringify({ database: "db1", base_url: "https://api.staging.example/" }));
  assert.equal(resolveCreds(s.dir, s.env).apiKey, KEY);
  const s2 = sandbox(); t.after(s2.cleanup);
  loginAt(s2);
  write(path.join(s2.dir, ".env.local"), "HYDRADB_API_KEY=hdb_live_REPO.x\nHYDRADB_BASE_URL=https://self.example\n");
  const c = resolveCreds(s2.dir, s2.env);
  assert.equal(c.apiKey, "hdb_live_REPO.x");
  assert.equal(c.baseUrl, "https://self.example");
});

test("doctor honours an explicit base URL over the environment and the saved one", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  loginAt(s);
  const ff = happy();
  const r = await runDoctor({ dir: s.dir, env: { ...s.env, HYDRADB_API_KEY: KEY, HYDRADB_BASE_URL: "https://env.example" }, fetchFn: ff.fn, sleep: async () => undefined, baseFlag: "https://flag.example" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(ff.calls.every((c) => c.url.origin === "https://flag.example"), ff.calls.map((c) => c.url.origin).join());
});

test("a connection that drops while the response body is read is a network error, not a crash", async () => {
  const broken = async () => new Response(new ReadableStream({ start(c) { c.error(new Error("socket hang up")); } }), { status: 200 });
  const r = await new HydraApi("https://api.example", KEY, broken).listDatabases();
  assert.equal(r.ok, false);
  assert.equal(r.ok ? -1 : r.error.status, 0);
  assert.match(r.ok ? "" : r.error.explain, /Could not reach HydraDB/);
});

test("doctor: per-item daily limits and the ended Free plan get the same billing words as an HTTP 402", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const item = (extra: Record<string, unknown>) => happy({ "POST /context/ingest": () => ok({ results: [{ id: "x", status: "failed", error: "limit", ...extra }] }) }).fn;
  const daily = await runDoctor({ dir: s.dir, env: env(s), fetchFn: item({ error_code: "DAILY_LIMIT", details: { counter: "writes", used: 100, limit: 100, upgrade_url: "https://up.example" } }), sleep: async () => undefined });
  assert.match(daily.checks.find((c) => c.name === "store")!.detail, /Daily writes limit reached \(100\/100\).*https:\/\/up\.example/);
  const reads = await runDoctor({ dir: s.dir, env: env(s), fetchFn: item({ error_code: "DAILY_READ_LIMIT" }), sleep: async () => undefined });
  assert.match(reads.checks.find((c) => c.name === "store")!.detail, /Daily reads limit reached; resets at midnight UTC/);
  const free = await runDoctor({ dir: s.dir, env: env(s), fetchFn: item({ error_code: "FREE_PLAN_DEPRECATED" }), sleep: async () => undefined });
  assert.match(free.checks.find((c) => c.name === "store")!.detail, /old Free plan/);
});

test("HYDRADB_BASE_URL or --base-url on another server never receives the saved login key", async (t) => {
  for (const [envBase, flag] of [["https://other.example", undefined], [undefined, "https://other.example"]] as const) {
    const s = sandbox(); t.after(s.cleanup);
    loginAt(s);
    const ff = happy();
    const e = envBase ? { ...s.env, HYDRADB_BASE_URL: envBase } : s.env;
    const r = await runDoctor({ dir: s.dir, env: e, fetchFn: ff.fn, sleep: async () => undefined, baseFlag: flag, });
    assert.equal(r.ok, false);
    assert.equal(ff.calls.length, 0);
    assert.match(r.checks[0]!.detail, /other\.example/);
  }
});
