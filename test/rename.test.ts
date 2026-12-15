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

test("the onboarding prompt passes --key-from-env whenever it skipped login because a key is already set", () => {
  const prompt = fs.readFileSync(path.join(ROOT, "docs", "prompt.md"), "utf8");
  // Step 3 runs from its "3." line to step 4 (it holds the --agent table).
  const step3 = prompt.slice(prompt.indexOf("\n3."), prompt.indexOf("\n4.")).replace(/\n\s*/g, " ");
  assert.doesNotMatch(step3, /in a cloud agent\)/, "not only for cloud agents");
  assert.match(step3, /--key-from-env.*whenever you skipped `login` in step 2/);
});

test("the onboarding prompt works with no ids and lists every --agent id", async () => {
  const prompt = fs.readFileSync(path.join(ROOT, "docs", "prompt.md"), "utf8");
  assert.match(prompt, /names none, leave `--workspace` and `--database` out/);
  const { AGENT_IDS } = await import("../src/agents/index.js");
  for (const id of AGENT_IDS) assert.match(prompt, new RegExp("`" + id + "`"), id);
});

test("packing builds dist first, so a package made from a clean checkout can start", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.match(pkg.scripts.prepack ?? "", /npm run build/);
  assert.ok(pkg.files.includes("dist") && pkg.files.includes("bin"));
});
