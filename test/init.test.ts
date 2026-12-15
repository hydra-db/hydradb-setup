import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runInit, refuseDir, InitError, formatInit } from "../src/init";
import { writeLogin } from "../src/config";
import { FakeRunner } from "../src/runner";
import { sandbox, read, write, fakeFetch, KEY } from "./helpers";

const ready = () => fakeFetch({ "GET /databases/status": () => ({ status: 200, body: { success: true, data: { database: "db1", infra: { ready_for_ingestion: true } } } }) });
function signIn(env: Record<string, string>) {
  writeLogin(env, { version: 1, api_key: KEY, api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://dashboard.hydradb.com", workspace_id: "ws1", workspace_name: "W", database: "db1", created_at: "2026-12-15T00:00:00Z" });
}

test("refuses the home folder and the filesystem root unless --force", () => {
  assert.match(refuseDir("/home/u", "/home/u") ?? "", /home folder/);
  assert.match(refuseDir("/", "/home/u") ?? "", /root/);
  assert.equal(refuseDir("/home/u", "/home/u", true), null);
  assert.equal(refuseDir("/home/u/app", "/home/u"), null);
});

test("init in the home folder fails before touching anything", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s.env);
  await assert.rejects(runInit({ dir: s.home, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ready().fn, database: "db1" }), InitError);
  assert.ok(!fs.existsSync(path.join(s.home, ".env.local")));
});

test("not signed in and non-interactive: clear message naming the login command", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  await assert.rejects(runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ready().fn, database: "db1" }), /npx -y hydradb@latest login/);
});

test("full init for cursor in a pnpm project: link, env, gitignore, SDK, tooling, setup-agent header", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s.env);
  write(path.join(s.dir, "package.json"), "{}");
  write(path.join(s.dir, "pnpm-lock.yaml"), "");
  const runner = new FakeRunner(["pnpm"]);
  const ff = ready();
  const r = await runInit({ dir: s.dir, home: s.home, env: s.env, runner, fetchFn: ff.fn, agent: "cursor", workspace: "ws1", database: "db1" });
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(read(path.join(s.dir, ".hydradb"))), { workspace_id: "ws1", database: "db1" });
  assert.match(read(path.join(s.dir, ".env.local")), /^HYDRADB_API_KEY=hdb_live_TESTKEY000/m);
  assert.match(read(path.join(s.dir, ".gitignore")), /^\.env\.local$/m);
  assert.deepEqual(runner.calls[0], { bin: "pnpm", args: ["add", "@hydradb/sdk"], cwd: s.dir });
  assert.ok(fs.existsSync(path.join(s.dir, ".cursor", "mcp.json")));
  assert.equal(ff.calls[0]?.headers["X-HydraDB-Setup-Agent"], "cursor");
  assert.equal(ff.calls[0]?.headers.Authorization, `Bearer ${KEY}`);
  const text = formatInit(r, "W");
  assert.match(text, /HydraDB setup complete/);
  assert.ok(!text.includes(KEY) && !JSON.stringify(r).includes(KEY), "key never in output");
  const again = await runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(["pnpm"]), fetchFn: ready().fn, agent: "cursor", workspace: "ws1", database: "db1" });
  assert.ok(again.changes.every((c) => c.action !== "created"), JSON.stringify(again.changes));
});

test("--key-from-env writes no key anywhere and doesn't need a login", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const env = { ...s.env, HYDRADB_API_KEY: KEY, HYDRADB_DATABASE: "db1" };
  const r = await runInit({ dir: s.dir, home: s.home, env, runner: new FakeRunner(), fetchFn: ready().fn, agent: "codex", keyFromEnv: true });
  assert.equal(r.database, "db1");
  assert.ok(!fs.existsSync(path.join(s.dir, ".env.local")));
  for (const f of fs.readdirSync(s.dir)) assert.ok(!read(path.join(s.dir, f)).includes(KEY), f);
  assert.ok(!fs.existsSync(path.join(s.home, ".codex", "config.toml")), "cloud: no user-level config");
  await assert.rejects(runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ready().fn, keyFromEnv: true }), /HYDRADB_API_KEY is not set/);
});

test("goal=coding skips the SDK; Python projects get .env; unknown agent is refused", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s.env);
  write(path.join(s.dir, "requirements.txt"), "flask\n");
  const runner = new FakeRunner(["python3"]);
  const r = await runInit({ dir: s.dir, home: s.home, env: s.env, runner, fetchFn: ready().fn, database: "db1", goal: "coding" });
  assert.equal(runner.calls.length, 0);
  assert.equal(r.env_file, ".env");
  assert.ok(fs.existsSync(path.join(s.dir, ".env")));
  await assert.rejects(runInit({ dir: s.dir, home: s.home, env: s.env, runner, fetchFn: ready().fn, database: "db1", agent: "notepad" }), /Unknown --agent/);
});

test("an unreachable API is a warning, not a failure", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s.env);
  const r = await runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: async () => { throw new Error("offline"); }, database: "db1" });
  assert.equal(r.ok, true);
  assert.match(r.warnings.join(" "), /Couldn't confirm/);
});
