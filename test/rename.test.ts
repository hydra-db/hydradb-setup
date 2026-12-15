import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// dist-test/test → repo root
const ROOT = path.resolve(__dirname, "..", "..");

function files(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist", "dist-test", ".git"].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...files(p));
    else if (/\.(ts|md|json|js)$/.test(e.name) && e.name !== "package-lock.json") out.push(p);
  }
  return out;
}

test("the package is @hydradb/setup with the bin hydradb-setup", () => {
  // Not "hydradb": the Python hydradb-cli (PyPI) installs that command, and a
  // global npm install must never shadow it. Users run this through npx.
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "@hydradb/setup");
  assert.deepEqual(Object.keys(pkg.bin), ["hydradb-setup"]);
});

test("the old package name @hydradb/cli never comes back", () => {
  // It was renamed before the first publish: hydradb-cli is the Python CLI on
  // PyPI, and two "HydraDB CLIs" would confuse users.
  const old = new RegExp("@hydradb/" + "cli\\b");
  for (const f of files(ROOT)) {
    if (f.endsWith("rename.test.ts")) continue;
    assert.doesNotMatch(fs.readFileSync(f, "utf8"), old, path.relative(ROOT, f));
  }
});

test("no stale unscoped package references remain", () => {
  // `hydradb@hydradb` is the Claude Code plugin id, not the npm package.
  const stale = /npx (-y )?hydradb\b|(?<![\w/@-])hydradb@(latest|0|\^|\d)/;
  for (const f of files(ROOT)) {
    if (f.endsWith("rename.test.ts")) continue;
    const text = fs.readFileSync(f, "utf8");
    assert.doesNotMatch(text, stale, path.relative(ROOT, f));
  }
});

test("the setup page says to use --key-from-env when a key is already set", () => {
  const prompt = fs.readFileSync(path.join(ROOT, "docs", "prompt.md"), "utf8");
  assert.match(prompt, /`login` isn't needed when `HYDRADB_API_KEY` is already set.*`init --key-from-env/);
});

test("the setup page reads as documentation, so cautious agents don't refuse it as injected orders", () => {
  const prompt = fs.readFileSync(path.join(ROOT, "docs", "prompt.md"), "utf8");
  assert.doesNotMatch(prompt, /you are (a|an|the) /i);
  assert.doesNotMatch(prompt, /follow these steps/i);
});

test("the setup page goes all the way to a first query", () => {
  const prompt = fs.readFileSync(path.join(ROOT, "docs", "prompt.md"), "utf8");
  for (const call of [/await client\.query\(/, /= client\.query\(/, /^hydradb query /m]) assert.match(prompt, call);
  assert.doesNotMatch(prompt, /pip install hydradb-cli/, "PyPI has an old CLI");
});

test("the onboarding prompt works with no ids and lists every --agent id", async () => {
  const prompt = fs.readFileSync(path.join(ROOT, "docs", "prompt.md"), "utf8");
  assert.match(prompt, /creates a database named `my-first-db`/);
  const { AGENT_IDS } = await import("../src/agents/index.js");
  for (const id of AGENT_IDS) assert.match(prompt, new RegExp("`" + id + "`"), id);
});

test("packing builds dist first, so a package made from a clean checkout can start", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.match(pkg.scripts.prepack ?? "", /npm run build/);
  assert.ok(pkg.files.includes("dist") && pkg.files.includes("bin"));
});
