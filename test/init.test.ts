import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runInit, refuseDir, InitError, formatInit } from "../src/init";
import { readLogin, writeLogin } from "../src/config";
import { FakeRunner, RealRunner } from "../src/runner";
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
  await assert.rejects(runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ready().fn, database: "db1" }), /npx -y @hydradb\/setup@latest login/);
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
  const check = ff.calls.find((c) => c.url.pathname === "/databases/status");
  assert.equal(check?.headers["X-HydraDB-Setup-Agent"], "cursor");
  assert.equal(check?.headers.Authorization, `Bearer ${KEY}`);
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
  assert.match(r.warnings.join(" "), /uses your login key for now/);
});

const PROJECT_KEY = "hdb_live_PROJ0001.projsecretprojsecret7777";
function withKeys(status = 201, body: unknown = { success: true, data: { api_key_id: "hdb_live_PROJ0001", full_api_key: PROJECT_KEY, label: "app on mbp", created_at: "2026-12-15T01:00:00Z", workspace_id: "ws1" } }) {
  const posts: { auth: string; body: unknown }[] = [];
  const ff = fakeFetch({
    "GET /databases/status": () => ({ status: 200, body: { data: { infra: { ready_for_ingestion: true } } } }),
    "POST /cli/keys": (_u, init) => {
      posts.push({ auth: (init?.headers as Record<string, string>).Authorization!, body: JSON.parse(String(init?.body)) });
      return { status, body };
    },
  });
  return { ...ff, posts };
}

test("init makes a key for this folder with the login key, writes it to .env.local and records it (never the secret)", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s.env);
  const ff = withKeys();
  const r = await runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ff.fn, database: "db1", noSdk: true, device: "mbp" });
  assert.equal(r.key, "project");
  assert.deepEqual(ff.posts, [{ auth: `Bearer ${KEY}`, body: { folder: "app", device: "mbp" } }]);
  const env = read(path.join(s.dir, ".env.local"));
  assert.match(env, /^HYDRADB_API_KEY=hdb_live_PROJ0001\./m);
  assert.ok(!env.includes(KEY), "login key not in the project");
  const lg = readLogin(s.env)!;
  assert.equal(lg.api_key, KEY, "login unchanged");
  assert.deepEqual(lg.project_keys, [{ api_key_id: "hdb_live_PROJ0001", label: "app on mbp", folder: path.resolve(s.dir), created_at: "2026-12-15T01:00:00Z" }]);
  assert.ok(!read(path.join(s.env.HYDRADB_CONFIG_DIR!, "config.json")).includes("projsecret"), "secret not recorded");
  const text = formatInit(r);
  assert.ok(!text.includes(PROJECT_KEY) && !JSON.stringify(r).includes(PROJECT_KEY), "key never printed");
  assert.match(text, /a new key for this folder, "app on mbp"/);
  // The setup check uses the folder key.
  assert.equal(ff.calls.find((c) => c.url.pathname === "/databases/status")?.headers.Authorization, `Bearer ${PROJECT_KEY}`);

  const again = await runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ff.fn, database: "db1", noSdk: true, device: "mbp" });
  assert.equal(again.key, "existing");
  assert.equal(ff.posts.length, 1, "re-run keeps the folder key, makes no new one");
});

test("a server without folder keys (404): the login key is used, with a one-line warning", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s.env);
  const r = await runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ready().fn, database: "db1", noSdk: true });
  assert.equal(r.key, "login");
  assert.match(r.warnings.join("\n"), /can't make a key per folder yet/);
  assert.match(read(path.join(s.dir, ".env.local")), /^HYDRADB_API_KEY=hdb_live_TESTKEY000/m);
  // Later the server can: re-run swaps the login key for a folder key.
  const ff = withKeys();
  const r2 = await runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ff.fn, database: "db1", noSdk: true, device: "mbp" });
  assert.equal(r2.key, "project");
  const env = read(path.join(s.dir, ".env.local"));
  assert.ok(!env.includes(KEY) && env.includes(PROJECT_KEY));
});

test("403 and 429 from the key route stop init with plain words and write no env file", async (t) => {
  for (const [status, code, re] of [
    [403, "NOT_CLI_LOGIN", /login again|login` again/],
    [403, "FORBIDDEN", /only writers and owners/],
    [429, "TOO_MANY_KEYS", /too many folder keys/],
  ] as const) {
    const s = sandbox(); t.after(s.cleanup);
    signIn(s.env);
    const ff = withKeys(status, { error: { code, message: "no" } });
    await assert.rejects(runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ff.fn, database: "db1", noSdk: true }), re);
    assert.ok(!fs.existsSync(path.join(s.dir, ".env.local")), code);
  }
});

test("a --workspace other than the signed-in one is refused before any key or file is made", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s.env);
  const ff = fakeFetch({ "POST /cli/keys": () => ({ status: 201, body: { data: { api_key_id: "k1", full_api_key: "hdb_live_K1.x" } } }) });
  await assert.rejects(
    runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ff.fn, workspace: "ws2", database: "db1" }),
    (e: Error) => e instanceof InitError && /signed in to workspace ws1/.test(e.message) && /login --workspace ws2/.test(e.message),
  );
  assert.equal(ff.calls.length, 0, "no API call");
  assert.deepEqual(fs.readdirSync(s.dir), [], "no file written");
});

test("API URL order is --base-url, then HYDRADB_BASE_URL, then the saved login's (on the login's own server)", async (t) => {
  for (const [flag, envBase, want] of [
    [undefined, "https://api.hydradb.com/env", "https://api.hydradb.com/env"],
    ["https://api.hydradb.com/flag", "https://api.hydradb.com/env", "https://api.hydradb.com/flag"],
    [undefined, undefined, "https://api.hydradb.com/"],
  ] as const) {
    const s = sandbox(); t.after(s.cleanup);
    signIn(s.env);
    const env = envBase ? { ...s.env, HYDRADB_BASE_URL: envBase } : s.env;
    const ff = fakeFetch({ [`GET ${new URL(want).pathname.replace(/\/$/, "")}/databases/status`]: () => ({ status: 200, body: { data: { infra: { ready_for_ingestion: true } } } }) });
    await runInit({ dir: s.dir, home: s.home, env, runner: new FakeRunner(), fetchFn: ff.fn, database: "db1", baseFlag: flag });
    assert.ok(ff.calls.length && ff.calls.every((c) => c.url.href.startsWith(want)), `${flag}/${envBase}: ${ff.calls.map((c) => c.url.href).join()}`);
  }
});

test("an API URL on another server than the sign-in's is refused before the login key is sent anywhere", async (t) => {
  for (const [flag, envBase] of [[undefined, "https://other.example"], ["https://other.example", undefined]] as const) {
    const s = sandbox(); t.after(s.cleanup);
    signIn(s.env);
    const env = envBase ? { ...s.env, HYDRADB_BASE_URL: envBase } : s.env;
    const ff = withKeys();
    await assert.rejects(runInit({ dir: s.dir, home: s.home, env, runner: new FakeRunner(), fetchFn: ff.fn, database: "db1", baseFlag: flag }), /signed in to https:\/\/api\.hydradb\.com.*other\.example.*login --base-url/s);
    assert.equal(ff.calls.length, 0);
    assert.ok(!fs.existsSync(path.join(s.dir, ".env.local")));
  }
});

test("init --force rotates the folder key: the old one is revoked, or kept on record when that fails", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s.env);
  let n = 0;
  const deletes: string[] = [];
  let revokeStatus = 200;
  const ff = fakeFetch({
    "GET /databases/status": () => ({ status: 200, body: { data: { infra: { ready_for_ingestion: true } } } }),
    "POST /cli/keys": () => { n++; return { status: 201, body: { data: { api_key_id: `hdb_live_P${n}`, full_api_key: `hdb_live_P${n}.s${n}`, label: "app on mbp", created_at: "t" } } }; },
    "DELETE /cli/keys/hdb_live_P1": (u) => { deletes.push(u.pathname); return { status: revokeStatus, body: {} }; },
    "DELETE /cli/keys/hdb_live_P2": (u) => { deletes.push(u.pathname); return { status: revokeStatus, body: {} }; },
  });
  const go = () => runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ff.fn, database: "db1", noSdk: true, device: "mbp", force: true });
  await go();
  await go();
  assert.deepEqual(deletes, ["/cli/keys/hdb_live_P1"]);
  assert.deepEqual(readLogin(s.env)!.project_keys!.map((k) => k.api_key_id), ["hdb_live_P2"]);
  revokeStatus = 500;
  const r = await go();
  assert.deepEqual(readLogin(s.env)!.project_keys!.map((k) => k.api_key_id), ["hdb_live_P2", "hdb_live_P3"], "the live old key stays on record");
  assert.match(r.warnings.join(" "), /previous key .* still works/);
});

/** Fake package managers and agent CLIs, real git. */
class GitRunner extends FakeRunner {
  private readonly real = new RealRunner(process.env);
  override async which(bin: string) { return bin === "git" ? this.real.which(bin) : super.which(bin); }
  override async run(bin: string, args: string[], opts: { cwd?: string } = {}) { return bin === "git" ? this.real.run(bin, args, opts) : super.run(bin, args, opts); }
}
async function git(dir: string, ...args: string[]) {
  const r = await new RealRunner(process.env).run("git", args, { cwd: dir });
  assert.equal(r.code, 0, r.stderr);
}

test("an env file already tracked by git is refused before any key is made", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s.env);
  await git(s.dir, "init", "-q");
  write(path.join(s.dir, ".env.local"), "OTHER=1\n");
  await git(s.dir, "add", ".env.local");
  const ff = withKeys();
  await assert.rejects(
    runInit({ dir: s.dir, home: s.home, env: s.env, runner: new GitRunner(), fetchFn: ff.fn, database: "db1", noSdk: true }),
    (e: Error) => e instanceof InitError && /\.env\.local is tracked by git/.test(e.message) && /git rm --cached \.env\.local/.test(e.message),
  );
  assert.equal(ff.posts.length, 0, "no key made");
  assert.equal(read(path.join(s.dir, ".env.local")), "OTHER=1\n");
});

test("the Claude plugin's key file is checked too", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s.env);
  await git(s.dir, "init", "-q");
  write(path.join(s.dir, ".hydradb-plugin.local.json"), "{}\n");
  await git(s.dir, "add", ".hydradb-plugin.local.json");
  await assert.rejects(runInit({ dir: s.dir, home: s.home, env: s.env, runner: new GitRunner(), fetchFn: withKeys().fn, database: "db1", noSdk: true, agent: "claude-code" }), /\.hydradb-plugin\.local\.json is tracked by git/);
});

test("a later !rule that un-ignores the env file is overridden, and git confirms it is ignored before the key is written", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s.env);
  await git(s.dir, "init", "-q");
  write(path.join(s.dir, ".gitignore"), ".env.local\n!*.local\n");
  const r = await runInit({ dir: s.dir, home: s.home, env: s.env, runner: new GitRunner(), fetchFn: withKeys().fn, database: "db1", noSdk: true });
  assert.equal(r.ok, true);
  const ci = await new RealRunner(process.env).run("git", ["check-ignore", "-q", ".env.local"], { cwd: s.dir });
  assert.equal(ci.code, 0, "ignored");
});

test("Python: a key already in .env.local (which readers check first) is kept there; no second key goes into .env", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s.env);
  write(path.join(s.dir, "requirements.txt"), "flask\n");
  write(path.join(s.dir, ".env.local"), "HYDRADB_API_KEY=hdb_live_OLD.s\n");
  const ff = withKeys();
  const r = await runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ff.fn, database: "db1", noSdk: true });
  assert.equal(r.key, "existing");
  assert.equal(r.env_file, ".env.local");
  assert.equal(ff.posts.length, 0);
  assert.ok(!fs.existsSync(path.join(s.dir, ".env")));
  assert.match(read(path.join(s.dir, ".env.local")), /^HYDRADB_DATABASE=db1$/m);
  const forced = await runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ff.fn, database: "db1", noSdk: true, force: true });
  assert.equal(forced.env_file, ".env.local");
  assert.match(read(path.join(s.dir, ".env.local")), /^HYDRADB_API_KEY=hdb_live_PROJ0001\./m);
  assert.ok(!fs.existsSync(path.join(s.dir, ".env")));
});

test("a different database (or collection) already in the env file is refused unless --force; without --database the file's one is used", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s.env);
  write(path.join(s.dir, ".env.local"), "HYDRADB_DATABASE=dbA\nHYDRADB_COLLECTION=c1\n");
  const ff = withKeys();
  const go = (o: { database?: string; collection?: string; force?: boolean }) => runInit({ dir: s.dir, home: s.home, env: s.env, runner: new FakeRunner(), fetchFn: ff.fn, noSdk: true, ...o });
  await assert.rejects(go({ database: "dbB" }), /HYDRADB_DATABASE=dbA.*dbB.*--force/s);
  await assert.rejects(go({ database: "dbA", collection: "c2" }), /HYDRADB_COLLECTION=c1/);
  assert.equal(ff.posts.length, 0, "refused before any key");
  assert.ok(!fs.existsSync(path.join(s.dir, ".hydradb")));
  const kept = await go({});
  assert.equal(kept.database, "dbA");
  assert.deepEqual(JSON.parse(read(path.join(s.dir, ".hydradb"))), { workspace_id: "ws1", database: "dbA", collection: "c1" });
  const forced = await go({ database: "dbB", force: true });
  assert.equal(forced.database, "dbB");
  assert.match(read(path.join(s.dir, ".env.local")), /^HYDRADB_DATABASE=dbB$/m);
});
