import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { run } from "../src/cli";
import { readLogin, writeLogin } from "../src/config";
import { FakeRunner } from "../src/runner";
import { runUnlink } from "../src/unlink";
import { sandbox, fakeFetch, KEY, read, write } from "./helpers";

const FOLDER_KEY = "hdb_live_FOLDER111.folderfolderfolderfolder1234";

function signIn(s: { env: Record<string, string>; dir: string }, folderKeyId = "hdb_live_FOLDER111") {
  writeLogin(s.env, {
    version: 1, api_key: KEY, api_key_source: "cli", base_url: "https://api.test", dashboard_url: "https://d", created_at: "x",
    project_keys: [
      { api_key_id: folderKeyId, label: "app on mbp", folder: path.resolve(s.dir), created_at: "x" },
      { api_key_id: "hdb_live_OTHER222", label: "other on mbp", folder: path.join(s.dir, "..", "other"), created_at: "x" },
    ],
  });
}

function envFile(s: { dir: string }, key = FOLDER_KEY) {
  write(path.join(s.dir, ".env.local"), `# mine\nFOO=bar\nHYDRADB_API_KEY=${key}\nHYDRADB_DATABASE=db1\n`);
}

test("unlink revokes only this folder's key with the sign-in, removes it from .env.local, keeps the rest", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s);
  envFile(s);
  const ff = fakeFetch({ "DELETE /cli/keys/hdb_live_FOLDER111": () => ({ status: 200, body: { revoked: true } }) });
  const r = await runUnlink({ dir: s.dir, env: s.env, fetchFn: ff.fn });
  assert.equal(r.outcome, "revoked");
  assert.equal(ff.calls.length, 1);
  assert.equal(ff.calls[0]!.method, "DELETE");
  assert.equal(ff.calls[0]!.headers.Authorization, `Bearer ${KEY}`);
  const text = read(path.join(s.dir, ".env.local"));
  assert.ok(!text.includes("HYDRADB_API_KEY"));
  assert.match(text, /FOO=bar/);
  assert.match(text, /HYDRADB_DATABASE=db1/);
  // Still signed in; only this folder's record is gone.
  const lg = readLogin(s.env)!;
  assert.equal(lg.api_key, KEY);
  assert.deepEqual(lg.project_keys!.map((k) => k.api_key_id), ["hdb_live_OTHER222"]);
  assert.ok(!r.message.includes(FOLDER_KEY) && !r.message.includes(KEY));
});

test("unlink: a key this sign-in made that the server no longer has counts as already revoked", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s);
  envFile(s);
  const r = await runUnlink({ dir: s.dir, env: s.env, fetchFn: fakeFetch({}).fn });
  assert.equal(r.outcome, "already-revoked");
  assert.ok(!read(path.join(s.dir, ".env.local")).includes("HYDRADB_API_KEY"));
});

test("unlink: a key this sign-in didn't make is left alone (404), with the dashboard hint", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s, "hdb_live_SOMETHINGELSE");
  envFile(s);
  const r = await runUnlink({ dir: s.dir, env: s.env, fetchFn: fakeFetch({}).fn });
  assert.equal(r.ok, false);
  assert.equal(r.outcome, "refused");
  assert.match(r.message, /dashboard under API keys/);
  assert.match(read(path.join(s.dir, ".env.local")), /HYDRADB_API_KEY=/);
});

test("unlink: a server error changes nothing", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s);
  envFile(s);
  const r = await runUnlink({ dir: s.dir, env: s.env, fetchFn: fakeFetch({ "DELETE /cli/keys/hdb_live_FOLDER111": () => ({ status: 500, body: {} }) }).fn });
  assert.equal(r.ok, false);
  assert.match(read(path.join(s.dir, ".env.local")), /HYDRADB_API_KEY=/);
  assert.equal(readLogin(s.env)!.project_keys!.length, 2);
});

test("unlink: the sign-in key itself is removed from the folder but never revoked", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s);
  envFile(s, KEY);
  const ff = fakeFetch({});
  const r = await runUnlink({ dir: s.dir, env: s.env, fetchFn: ff.fn });
  assert.equal(r.outcome, "login-key-removed");
  assert.equal(ff.calls.length, 0);
  assert.ok(!read(path.join(s.dir, ".env.local")).includes("HYDRADB_API_KEY"));
  assert.equal(readLogin(s.env)!.api_key, KEY);
});

test("unlink: not signed in, or no key in the folder", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const none = await runUnlink({ dir: s.dir, env: s.env, fetchFn: fakeFetch({}).fn });
  assert.equal(none.outcome, "no-key");
  envFile(s);
  const out = await runUnlink({ dir: s.dir, env: s.env, fetchFn: fakeFetch({}).fn });
  assert.equal(out.outcome, "not-signed-in");
  assert.match(out.message, /@hydradb\/setup@latest login/);
  assert.match(read(path.join(s.dir, ".env.local")), /HYDRADB_API_KEY=/);
});

test("unlink through the CLI: exit codes and --json, key never printed", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s);
  envFile(s);
  const out: string[] = [];
  const err: string[] = [];
  const ff = fakeFetch({ "DELETE /cli/keys/hdb_live_FOLDER111": () => ({ status: 200, body: { revoked: true } }) });
  const code = await run(["unlink", "--json"], {
    env: s.env, fetchFn: ff.fn, runner: new FakeRunner(), isTTY: false, cwd: s.dir,
    out: (l: string) => out.push(l), err: (l: string) => err.push(l),
  });
  assert.equal(code, 0, err.join(""));
  const obj = JSON.parse(out.join(""));
  assert.equal(obj.outcome, "revoked");
  assert.ok(!out.join("").includes(FOLDER_KEY) && !err.join("").includes(FOLDER_KEY));
});

test("unlink also takes the key out of the Claude plugin's .hydradb-plugin.local.json", async (t) => {
  const plugin = (s: { dir: string }) => path.join(s.dir, ".hydradb-plugin.local.json");
  // The sign-in key (init's fallback): the file only held it, so it goes.
  const a = sandbox(); t.after(a.cleanup);
  signIn(a);
  envFile(a, KEY);
  write(plugin(a), JSON.stringify({ apiKey: KEY, tenantId: "db1" }));
  const ra = await runUnlink({ dir: a.dir, env: a.env, fetchFn: fakeFetch({}).fn });
  assert.equal(ra.outcome, "login-key-removed");
  assert.ok(!fs.existsSync(plugin(a)));
  assert.match(ra.message, /\.hydradb-plugin\.local\.json/);
  // A revoked folder key: other settings in the file stay.
  const b = sandbox(); t.after(b.cleanup);
  signIn(b);
  envFile(b);
  write(plugin(b), JSON.stringify({ apiKey: FOLDER_KEY, tenantId: "db1", debug: true }));
  await runUnlink({ dir: b.dir, env: b.env, fetchFn: fakeFetch({ "DELETE /cli/keys/hdb_live_FOLDER111": () => ({ status: 200, body: {} }) }).fn });
  assert.deepEqual(JSON.parse(read(plugin(b))), { tenantId: "db1", debug: true });
  // A different key in the plugin file is not touched.
  const c = sandbox(); t.after(c.cleanup);
  signIn(c);
  envFile(c);
  write(plugin(c), JSON.stringify({ apiKey: "hdb_live_ELSE.x" }));
  await runUnlink({ dir: c.dir, env: c.env, fetchFn: fakeFetch({ "DELETE /cli/keys/hdb_live_FOLDER111": () => ({ status: 200, body: {} }) }).fn });
  assert.deepEqual(JSON.parse(read(plugin(c))), { apiKey: "hdb_live_ELSE.x" });
});

test("unlink never sends the sign-in key to another server than the sign-in's", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s);
  envFile(s);
  const ff = fakeFetch({ "DELETE /cli/keys/hdb_live_FOLDER111": () => ({ status: 200, body: {} }) });
  const r = await runUnlink({ dir: s.dir, env: { ...s.env, HYDRADB_BASE_URL: "https://other.example" }, fetchFn: ff.fn });
  assert.ok(ff.calls.every((c) => c.url.origin === "https://api.test"), ff.calls.map((c) => c.url.origin).join());
  assert.equal(r.outcome, "revoked");
});
