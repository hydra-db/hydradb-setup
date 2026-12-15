import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { parseArgs, run } from "../src/cli";
import { writeLogin } from "../src/config";
import { FakeRunner } from "../src/runner";
import { sandbox, fakeFetch, KEY, write } from "./helpers";

test("parseArgs: flags with values, booleans, short flags, --x=y", () => {
  const p = parseArgs(["init", "-y", "--agent", "codex", "--json", "--database=db1", "--key-from-env"]);
  assert.equal(p.cmd, "init");
  assert.deepEqual(p.flags, { yes: true, agent: "codex", json: true, database: "db1", "key-from-env": true });
});

function io(s: { env: Record<string, string>; dir: string }, fetchFn = fakeFetch({ "GET /databases/status": () => ({ status: 200, body: { data: { infra: { ready_for_ingestion: true } } } }) }).fn) {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { env: s.env, cwd: s.dir, out: (x: string) => out.push(x), err: (x: string) => err.push(x), runner: new FakeRunner(), fetchFn, isTTY: false } };
}

test("init --json -y prints parseable JSON with no key in it", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  writeLogin(s.env, { version: 1, api_key: KEY, api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://d", workspace_id: "ws1", created_at: "x" });
  const h = io(s);
  const code = await run(["init", "-y", "--json", "--agent", "generic", "--database", "db1"], h.io);
  assert.equal(code, 0, h.err.join(""));
  const obj = JSON.parse(h.out.join(""));
  assert.equal(obj.ok, true);
  assert.equal(obj.agent, "generic");
  assert.ok(!h.out.join("").includes(KEY) && !h.err.join("").includes(KEY));
});

test("init --json without a login fails with ok:false and the login command", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const h = io(s);
  assert.equal(await run(["init", "--json", "--database", "db1"], h.io), 1);
  assert.match(JSON.parse(h.out.join("")).error, /hydradb@latest login/);
});

test("status masks the key; logout removes the login", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  writeLogin(s.env, { version: 1, api_key: KEY, api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://d", created_at: "x" });
  write(`${s.dir}/.hydradb`, JSON.stringify({ database: "db1" }));
  const h = io(s);
  await run(["status", "--json"], h.io);
  const st = JSON.parse(h.out.join(""));
  assert.equal(st.key, "hdb_…9999");
  assert.equal(st.linked_database, "db1");
  const h2 = io(s);
  await run(["logout"], h2.io);
  const h3 = io(s);
  await run(["status", "--json"], h3.io);
  assert.equal(JSON.parse(h3.out.join("")).signed_in, false);
});

test("mcp with no key exits 1 with a hint and starts nothing", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const h = io(s);
  assert.equal(await run(["mcp", "--dir", path.join(s.dir)], h.io), 1);
  assert.match(h.err.join(""), /no HydraDB API key/);
});

test("--help, --version, unknown command", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const h = io(s);
  assert.equal(await run(["--version"], h.io), 0);
  assert.equal(await run(["--help"], h.io), 0);
  assert.equal(await run(["frobnicate"], h.io), 1);
});
