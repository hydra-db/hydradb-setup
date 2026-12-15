import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { parseArgs, run } from "../src/cli";
import { readLogin, saveNewLogin, writeLogin } from "../src/config";
import fs from "node:fs";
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
  assert.match(JSON.parse(h.out.join("")).error, /@hydradb\/setup@latest login/);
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

function signedInWithFolderKeys(s: { env: Record<string, string>; dir: string }) {
  writeLogin(s.env, {
    version: 1, api_key: KEY, api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://d", created_at: "x",
    project_keys: [
      { api_key_id: "hdb_live_A1", label: "app on mbp", folder: s.dir, created_at: "x" },
      { api_key_id: "hdb_live_B2", label: "other on mbp", folder: path.join(s.dir, "..", "other"), created_at: "x" },
    ],
  });
}

test("status lists the folder keys this computer made (labels only)", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signedInWithFolderKeys(s);
  const h = io(s);
  await run(["status"], h.io);
  assert.match(h.out.join(""), /"app on mbp"/);
  assert.match(h.out.join(""), /"other on mbp"/);
});

test("logout without --revoke: deletes the login, revokes nothing, says where to revoke the folder keys", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signedInWithFolderKeys(s);
  const ff = fakeFetch({});
  const h = io(s, ff.fn);
  assert.equal(await run(["logout"], h.io), 0);
  assert.equal(ff.calls.length, 0);
  const text = h.out.join("");
  assert.match(text, /still work/);
  assert.match(text, /"app on mbp"/);
  assert.match(text, /API keys \(they're labelled '<folder> on <computer>'\)/);
  assert.ok(!text.includes(KEY));
  const h2 = io(s);
  await run(["status", "--json"], h2.io);
  assert.equal(JSON.parse(h2.out.join("")).signed_in, false);
});

test("logout --revoke: revokes each folder key, then the login key, then deletes the login", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signedInWithFolderKeys(s);
  const ff = fakeFetch({
    "DELETE /cli/keys/hdb_live_A1": () => ({ status: 200, body: { data: { revoked: true } } }),
    "DELETE /cli/keys/hdb_live_B2": () => ({ status: 200, body: { data: { revoked: true } } }),
    "DELETE /cli/keys/hdb_live_TESTKEY000": () => ({ status: 200, body: { data: { revoked: true } } }),
  });
  const h = io(s, ff.fn);
  assert.equal(await run(["logout", "--revoke", "--json"], h.io), 0, h.out.join(""));
  assert.deepEqual(ff.calls.map((c) => `${c.method} ${c.url.pathname}`), [
    "DELETE /cli/keys/hdb_live_A1",
    "DELETE /cli/keys/hdb_live_B2",
    "DELETE /cli/keys/hdb_live_TESTKEY000",
  ]);
  assert.ok(ff.calls.every((c) => c.headers.Authorization === `Bearer ${KEY}`));
  const obj = JSON.parse(h.out.join(""));
  assert.equal(obj.removed, true);
  assert.ok(obj.revoked.every((r: { ok: boolean }) => r.ok));
  assert.ok(!h.out.join("").includes(KEY));
});

test("logout --revoke: a folder key that fails to revoke keeps the login (and that record) so the command can be retried", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signedInWithFolderKeys(s);
  const ff = fakeFetch({
    "DELETE /cli/keys/hdb_live_A1": () => ({ status: 500, body: {} }),
    "DELETE /cli/keys/hdb_live_TESTKEY000": () => ({ status: 200, body: {} }),
  });
  const h = io(s, ff.fn);
  assert.equal(await run(["logout", "--revoke"], h.io), 1);
  assert.match(h.out.join(""), /✗ revoked "app on mbp"/);
  assert.match(h.out.join(""), /✓ revoked "other on mbp"/, "404 = already gone");
  assert.match(h.out.join(""), /still signed in/i);
  assert.ok(!ff.calls.some((c) => c.url.pathname === "/cli/keys/hdb_live_TESTKEY000"), "login key not revoked while a folder key is live");
  const lg = readLogin(s.env)!;
  assert.equal(lg.api_key, KEY);
  assert.deepEqual(lg.project_keys?.map((k) => k.api_key_id), ["hdb_live_A1"]);
  // The retry finishes the job.
  const ok = fakeFetch({ "DELETE /cli/keys/hdb_live_A1": () => ({ status: 200, body: {} }), "DELETE /cli/keys/hdb_live_TESTKEY000": () => ({ status: 200, body: {} }) });
  assert.equal(await run(["logout", "--revoke"], io(s, ok.fn).io), 0);
  assert.equal(readLogin(s.env), null);
});

test("logout reports a login file it could not delete, and exits 1", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const s = sandbox(); t.after(() => { fs.chmodSync(s.env.HYDRADB_CONFIG_DIR!, 0o700); s.cleanup(); });
  signedInWithFolderKeys(s);
  fs.chmodSync(s.env.HYDRADB_CONFIG_DIR!, 0o500);
  const h = io(s);
  assert.equal(await run(["logout"], h.io), 1);
  assert.doesNotMatch(h.out.join("") + h.err.join(""), /Signed out/);
  assert.match(h.out.join("") + h.err.join(""), /could not remove/i);
});

test("signing in again keeps the earlier sign-in's folder keys and key, so logout --revoke still revokes them with it", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signedInWithFolderKeys(s);
  const OTHER = "hdb_live_NEWLOGIN.othersecret";
  saveNewLogin(s.env, { version: 1, api_key: OTHER, api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://d", workspace_id: "ws2", created_at: "y" });
  const h = io(s);
  await run(["status", "--json"], h.io);
  assert.deepEqual(JSON.parse(h.out.join("")).project_keys.map((k: { api_key_id: string }) => k.api_key_id), ["hdb_live_A1", "hdb_live_B2"]);
  const ff = fakeFetch({
    "DELETE /cli/keys/hdb_live_A1": () => ({ status: 200, body: {} }),
    "DELETE /cli/keys/hdb_live_B2": () => ({ status: 200, body: {} }),
    "DELETE /cli/keys/hdb_live_TESTKEY000": () => ({ status: 200, body: {} }),
    "DELETE /cli/keys/hdb_live_NEWLOGIN": () => ({ status: 200, body: {} }),
  });
  assert.equal(await run(["logout", "--revoke"], io(s, ff.fn).io), 0);
  const by = (p: string) => ff.calls.find((c) => c.url.pathname === p)?.headers.Authorization;
  assert.equal(by("/cli/keys/hdb_live_A1"), `Bearer ${KEY}`, "the earlier sign-in revokes its own folder keys");
  assert.equal(by("/cli/keys/hdb_live_TESTKEY000"), `Bearer ${KEY}`);
  assert.equal(by("/cli/keys/hdb_live_NEWLOGIN"), `Bearer ${OTHER}`);
  assert.equal(readLogin(s.env), null);
});

test("doctor and status take --base-url", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  writeLogin(s.env, { version: 1, api_key: KEY, api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://d", database: "db1", created_at: "x" });
  s.env.HYDRADB_API_KEY = "hdb_live_ENVKEY.x";
  const ff = fakeFetch({});
  const h = io(s, ff.fn);
  await run(["doctor", "--json", "--base-url", "https://flag.example"], h.io);
  assert.ok(ff.calls.length && ff.calls.every((c) => c.url.origin === "https://flag.example"), ff.calls.map((c) => c.url.origin).join());
  const h2 = io(s);
  await run(["status", "--json", "--base-url", "https://flag.example"], h2.io);
  assert.equal(JSON.parse(h2.out.join("")).base_url, "https://flag.example");
});

test("logout --revoke revokes every sign-in at its own server, whatever HYDRADB_BASE_URL says", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  writeLogin(s.env, {
    version: 1, api_key: "hdb_live_CURA.a", api_key_source: "cli", base_url: "https://api.a.example", dashboard_url: "https://d", created_at: "x",
    project_keys: [{ api_key_id: "hdb_live_FA", label: "fa", folder: "/fa", created_at: "x" }],
    previous: [{ version: 1, api_key: "hdb_live_OLDB.b", api_key_source: "cli", base_url: "https://api.b.example", dashboard_url: "https://d", created_at: "x", project_keys: [{ api_key_id: "hdb_live_FB", label: "fb", folder: "/fb", created_at: "x" }] }],
  });
  s.env.HYDRADB_BASE_URL = "https://api.b.example";
  const okRoute = () => ({ status: 200, body: {} });
  const ff = fakeFetch({ "DELETE /cli/keys/hdb_live_FA": okRoute, "DELETE /cli/keys/hdb_live_CURA": okRoute, "DELETE /cli/keys/hdb_live_FB": okRoute, "DELETE /cli/keys/hdb_live_OLDB": okRoute });
  assert.equal(await run(["logout", "--revoke"], io(s, ff.fn).io), 0);
  assert.equal(ff.calls.length, 4);
  for (const c of ff.calls) {
    const want = c.headers.Authorization === "Bearer hdb_live_CURA.a" ? "https://api.a.example" : "https://api.b.example";
    assert.equal(c.url.origin, want, `${c.url.pathname} signed with ${c.headers.Authorization} went to ${c.url.origin}`);
  }
});
