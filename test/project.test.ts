import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { detectProject, ensureGitignore, parseDotenv, sdkInstallCommand, upsertEnvFile, writeLink, readLink, installSdk, recordPythonDependency } from "../src/project";
import { FakeRunner } from "../src/runner";
import { sandbox, read, write, KEY } from "./helpers";
import { editJsonFile, writeAtomic } from "../src/fsutil";

test("env writer: creates the file with both variables, mode 0600", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const f = path.join(s.dir, ".env.local");
  const r = upsertEnvFile(f, [{ key: "HYDRADB_API_KEY", value: KEY }, { key: "HYDRADB_DATABASE", value: "db1" }]);
  assert.equal(r.action, "created");
  assert.deepEqual(r.added, ["HYDRADB_API_KEY", "HYDRADB_DATABASE"]);
  assert.equal(read(f), `HYDRADB_API_KEY=${KEY}\nHYDRADB_DATABASE=db1\n`);
  if (process.platform !== "win32") assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

test("env writer: keeps other lines and an existing different value unless --force", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const f = path.join(s.dir, ".env.local");
  write(f, "# mine\nOPENAI_API_KEY=x\nHYDRADB_API_KEY=old\n");
  const r = upsertEnvFile(f, [{ key: "HYDRADB_API_KEY", value: KEY }, { key: "HYDRADB_DATABASE", value: "db1" }]);
  assert.deepEqual(r.kept, ["HYDRADB_API_KEY"]);
  assert.deepEqual(r.added, ["HYDRADB_DATABASE"]);
  assert.equal(read(f), "# mine\nOPENAI_API_KEY=x\nHYDRADB_API_KEY=old\nHYDRADB_DATABASE=db1\n");
  const forced = upsertEnvFile(f, [{ key: "HYDRADB_API_KEY", value: KEY }], true);
  assert.deepEqual(forced.replaced, ["HYDRADB_API_KEY"]);
  assert.match(read(f), new RegExp(`^HYDRADB_API_KEY=${KEY.replace(/\./g, "\\.")}$`, "m"));
  assert.match(read(f), /^OPENAI_API_KEY=x$/m);
});

test("env writer: second run is unchanged; CRLF files stay CRLF", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const f = path.join(s.dir, ".env.local");
  write(f, "A=1\r\nB=2\r\n");
  upsertEnvFile(f, [{ key: "HYDRADB_DATABASE", value: "db1" }]);
  assert.equal(read(f), "A=1\r\nB=2\r\nHYDRADB_DATABASE=db1\r\n");
  const again = upsertEnvFile(f, [{ key: "HYDRADB_DATABASE", value: "db1" }]);
  assert.equal(again.action, "unchanged");
  assert.deepEqual(again.added, []);
});

test("parseDotenv handles quotes, export and comments", () => {
  assert.deepEqual(parseDotenv('# c\nexport A="x y"\nB=\'z\'\nC = 3\nbad line\n'), { A: "x y", B: "z", C: "3" });
});

test("gitignore: created when missing, idempotent, keeps existing content", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const r1 = ensureGitignore(s.dir, [".env.local", ".hydradb-plugin.local.json"]);
  assert.equal(r1.action, "created");
  const r2 = ensureGitignore(s.dir, [".env.local", ".hydradb-plugin.local.json"]);
  assert.equal(r2.action, "unchanged");
  const s2 = sandbox(); t.after(s2.cleanup);
  write(path.join(s2.dir, ".gitignore"), "node_modules\n/.env.local");
  const r3 = ensureGitignore(s2.dir, [".env.local", ".hydradb-plugin.local.json"]);
  assert.deepEqual(r3.added, [".hydradb-plugin.local.json"]);
  assert.match(read(path.join(s2.dir, ".gitignore")), /^node_modules\n\/\.env\.local\n\n# HydraDB/);
});

test(".hydradb link: no secret, base_url only when non-default, idempotent", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  assert.equal(writeLink(s.dir, { workspace_id: "ws1", database: "db1", base_url: "https://api.hydradb.com" }), "created");
  assert.deepEqual(JSON.parse(read(path.join(s.dir, ".hydradb"))), { workspace_id: "ws1", database: "db1" });
  assert.equal(writeLink(s.dir, { workspace_id: "ws1", database: "db1" }), "unchanged");
  writeLink(s.dir, { database: "db1", base_url: "http://localhost:8080" });
  assert.equal(readLink(s.dir)?.base_url, "http://localhost:8080");
});

test("project detection: package managers, Python → .env, SDK already present", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  assert.equal(detectProject(s.dir).language, "unknown");
  write(path.join(s.dir, "package.json"), JSON.stringify({ dependencies: {} }));
  write(path.join(s.dir, "pnpm-lock.yaml"), "");
  const n = detectProject(s.dir);
  assert.deepEqual([n.language, n.packageManager, n.envFile], ["node", "pnpm", ".env.local"]);
  assert.deepEqual(sdkInstallCommand(n), ["pnpm", ["add", "@hydradb/sdk"]]);
  write(path.join(s.dir, "package.json"), JSON.stringify({ dependencies: { "@hydradb/sdk": "^2" } }));
  assert.equal(sdkInstallCommand(detectProject(s.dir)), null);

  const p = sandbox(); t.after(p.cleanup);
  write(path.join(p.dir, "pyproject.toml"), "[project]\nname='x'\n");
  write(path.join(p.dir, "uv.lock"), "");
  const py = detectProject(p.dir);
  assert.deepEqual([py.language, py.packageManager, py.envFile], ["python", "uv", ".env"]);
  assert.deepEqual(sdkInstallCommand(py), ["uv", ["add", "hydradb-sdk>=2,<3"]]);
});

test("SDK install goes through the runner, and is skipped when the tool is missing", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  write(path.join(s.dir, "package.json"), "{}");
  const missing = new FakeRunner([]);
  const c1 = await installSdk(s.dir, detectProject(s.dir), missing);
  assert.equal(c1.action, "skipped");
  assert.equal(missing.calls.length, 0);
  const present = new FakeRunner(["npm"]);
  const c2 = await installSdk(s.dir, detectProject(s.dir), present);
  assert.equal(c2.action, "updated");
  assert.deepEqual(present.calls[0], { bin: "npm", args: ["install", "@hydradb/sdk"], cwd: s.dir });
});

test("editing an existing config keeps its permissions (a 0600 file stays 0600)", { skip: process.platform === "win32" }, (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const f = path.join(s.home, ".cursor", "mcp.json");
  write(f, JSON.stringify({ mcpServers: { other: { headers: { Authorization: "Bearer x" } } } }));
  fs.chmodSync(f, 0o600);
  assert.equal(editJsonFile(f, (o) => { o.extra = 1; }), "updated");
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  fs.chmodSync(f, 0o640);
  writeAtomic(f, "{}\n");
  assert.equal(fs.statSync(f).mode & 0o777, 0o640);
  writeAtomic(f, "{}\n", 0o600);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600, "an explicit mode still wins");
});

test("gitignore: an entry negated by a later !line is added again at the end", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  write(path.join(s.dir, ".gitignore"), ".env\n!.env\n");
  const g = ensureGitignore(s.dir, [".env"]);
  assert.deepEqual(g.added, [".env"]);
  assert.match(read(path.join(s.dir, ".gitignore")), /!\.env\n(.*\n)*\.env\n$/);
  assert.equal(ensureGitignore(s.dir, [".env"]).action, "unchanged");
});

test("pip projects: the SDK goes into requirements.txt, else pyproject's [project] dependencies, else the line to add is shown", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const req = path.join(s.dir, "requirements.txt");
  write(req, "flask==3.0");
  const c = recordPythonDependency(s.dir, detectProject(s.dir));
  assert.equal(c?.action, "updated");
  assert.equal(read(req), "flask==3.0\nhydradb-sdk>=2,<3\n");
  assert.equal(detectProject(s.dir).hasSdk, true, "found as a dependency next time");
  assert.equal(recordPythonDependency(s.dir, detectProject(s.dir)), null, "nothing to do once present");

  for (const [before, after] of [
    ['[project]\nname = "x"\ndependencies = [\n    "flask",\n]\n\n[tool.x]\ndependencies = []\n', '[project]\nname = "x"\ndependencies = [\n    "hydradb-sdk>=2,<3",\n    "flask",\n]\n\n[tool.x]\ndependencies = []\n'],
    ['[project]\nname = "x"\ndependencies = []\n', '[project]\nname = "x"\ndependencies = ["hydradb-sdk>=2,<3"]\n'],
    ['[project]\ndependencies = ["flask"]\n', '[project]\ndependencies = ["hydradb-sdk>=2,<3", "flask"]\n'],
  ]) {
    const p = sandbox(); t.after(p.cleanup);
    write(path.join(p.dir, "pyproject.toml"), before!);
    assert.equal(recordPythonDependency(p.dir, detectProject(p.dir))?.action, "updated");
    assert.equal(read(path.join(p.dir, "pyproject.toml")), after);
  }

  const n = sandbox(); t.after(n.cleanup);
  write(path.join(n.dir, "pyproject.toml"), '[build-system]\nrequires = ["setuptools"]\n');
  const none = recordPythonDependency(n.dir, detectProject(n.dir));
  assert.equal(none?.action, "skipped");
  assert.match(none?.note ?? "", /add "hydradb-sdk>=2,<3" to your project's dependencies/);
  assert.equal(read(path.join(n.dir, "pyproject.toml")), '[build-system]\nrequires = ["setuptools"]\n', "no manifest invented");

  const u = sandbox(); t.after(u.cleanup);
  write(path.join(u.dir, "pyproject.toml"), "[project]\ndependencies = []\n");
  write(path.join(u.dir, "uv.lock"), "");
  assert.equal(recordPythonDependency(u.dir, detectProject(u.dir)), null, "uv add records it itself");
});

test("parseDotenv: inline comments are not part of the value; # inside quotes is kept", () => {
  assert.deepEqual(
    parseDotenv('A=key # project\nB="quoted # not a comment" # comment\nC=\'single\' # c\nD=a#b\nE="esc \\" quote" #x\n'),
    { A: "key", B: "quoted # not a comment", C: "single", D: "a#b", E: 'esc \\" quote' },
  );
});

test("env writer --force: duplicate assignments collapse to the new value (the last one is the one readers use)", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const f = path.join(s.dir, ".env.local");
  write(f, "HYDRADB_API_KEY=old1\nOTHER=1\nHYDRADB_API_KEY=old2\n");
  const r = upsertEnvFile(f, [{ key: "HYDRADB_API_KEY", value: "new" }], true);
  assert.deepEqual(r.replaced, ["HYDRADB_API_KEY"]);
  assert.equal(read(f), "OTHER=1\nHYDRADB_API_KEY=new\n");
  assert.equal(parseDotenv(read(f)).HYDRADB_API_KEY, "new");
  write(f, "HYDRADB_API_KEY=new\nHYDRADB_API_KEY=old\n");
  const kept = upsertEnvFile(f, [{ key: "HYDRADB_API_KEY", value: "new" }]);
  assert.deepEqual(kept.kept, ["HYDRADB_API_KEY"], "without --force the effective (last) value is compared");
});
