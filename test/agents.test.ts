import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AGENT_IDS, applyPlan, plan, appendTomlTable, detectTooling, type AgentId, type InstallContext } from "../src/agents";
import { FakeRunner } from "../src/runner";
import { BLOCK_START } from "../src/fsutil";
import { sandbox, read, write, KEY } from "./helpers";

function ctx(s: { dir: string; home: string }, runner = new FakeRunner([]), extra: Partial<InstallContext> = {}): InstallContext {
  return { dir: s.dir, home: s.home, database: "db1", workspaceId: "ws1", apiKey: KEY, keyFromEnv: false, runner, ...extra };
}

/** Every file under root, for "no key anywhere except where allowed" checks. */
function allFiles(root: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    const p = path.join(root, e.name);
    if (e.isDirectory()) out.push(...allFiles(p));
    else out.push(p);
  }
  return out;
}

for (const agent of AGENT_IDS) {
  test(`${agent}: fresh install writes its files, re-run is all unchanged, no key outside the interim plugin file`, async (t) => {
    const s = sandbox(); t.after(s.cleanup);
    const c = ctx(s);
    const first = await applyPlan(plan(agent, c), c);
    assert.ok(first.length > 0, "something was planned");
    assert.ok(first.some((x) => x.action === "created" || x.action === "updated" || (agent === "openclaw" && x.action === "skipped")), JSON.stringify(first));
    const second = await applyPlan(plan(agent, c), c);
    for (const ch of second) assert.ok(ch.action === "unchanged" || ch.action === "skipped", `${agent} re-run: ${JSON.stringify(ch)}`);
    for (const f of allFiles(s.home)) {
      if (path.basename(f) === ".hydradb-plugin.local.json") continue;
      assert.ok(!read(f).includes(KEY), `${agent} leaked the key into ${f}`);
    }
  });
}

test("claude-code without the claude binary: enables the plugin in ~/.claude/settings.json, keeps other settings", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const settings = path.join(s.home, ".claude", "settings.json");
  write(settings, JSON.stringify({ theme: "dark", enabledPlugins: { "other@x": true } }, null, 2));
  write(path.join(s.dir, ".mcp.json"), JSON.stringify({ mcpServers: { github: { type: "http", url: "https://x" } } }));
  await applyPlan(plan("claude-code", ctx(s)), ctx(s));
  const st = JSON.parse(read(settings));
  assert.equal(st.theme, "dark");
  assert.deepEqual(st.enabledPlugins, { "other@x": true, "hydradb@hydradb": true });
  assert.deepEqual(st.extraKnownMarketplaces.hydradb, { source: { source: "github", repo: "hydra-db/hydradb-claude-code" } });
  const mcp = JSON.parse(read(path.join(s.dir, ".mcp.json")));
  assert.deepEqual(Object.keys(mcp.mcpServers).sort(), ["github", "hydradb"]);
  assert.deepEqual(mcp.mcpServers.hydradb, { type: "http", url: "https://mcp.hydradb.com" });
  assert.deepEqual(JSON.parse(read(path.join(s.dir, ".hydradb-plugin.local.json"))), { apiKey: KEY, tenantId: "db1" });
  assert.match(read(path.join(s.dir, "CLAUDE.md")), /HydraDB/);
});

test("claude-code with the claude binary: uses the plugin CLI, not the settings file", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const r = new FakeRunner(["claude"]);
  await applyPlan(plan("claude-code", ctx(s, r)), ctx(s, r));
  assert.deepEqual(r.calls.map((c) => c.args.join(" ")), [
    "plugin marketplace add hydra-db/hydradb-claude-code",
    "plugin install hydradb@hydradb --scope user --yes",
  ]);
  assert.ok(!fs.existsSync(path.join(s.home, ".claude", "settings.json")));
});

test("claude-code: setup says what the plugin saves and how to turn that off, however it turns the plugin on", async (t) => {
  for (const bins of [["claude"], []]) {
    const s = sandbox(); t.after(s.cleanup);
    const r = new FakeRunner(bins);
    const done = await applyPlan(plan("claude-code", ctx(s, r)), ctx(s, r));
    assert.match(JSON.stringify(done), /saves this project's conversations and Markdown files[^"]*#what-the-claude-code-plugin-saves/, bins.join() || "no claude binary");
  }
});

test("claude-code --key-from-env (cloud): no plugin, no key file, still .mcp.json + CLAUDE.md", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const c = ctx(s, new FakeRunner(["claude"]), { keyFromEnv: true, apiKey: undefined });
  const ch = await applyPlan(plan("claude-code", c), c);
  assert.ok(!fs.existsSync(path.join(s.dir, ".hydradb-plugin.local.json")));
  assert.deepEqual(JSON.parse(read(path.join(s.dir, ".mcp.json"))).mcpServers.hydradb, { type: "stdio", command: "npx", args: ["-y", "@hydradb/setup@0", "mcp"] }, "cloud: no browser, so the launcher");
  assert.equal(ch.filter((x) => x.command).length, 0);
});

const PLUGIN = ".hydradb-plugin.local.json";

test("--plugin: every agent's HydraDB plugin gets the key file it reads, kept out of git", async (t) => {
  for (const agent of AGENT_IDS) {
    const s = sandbox(); t.after(s.cleanup);
    const c = ctx(s, new FakeRunner([]), { plugin: true });
    const pl = plan(agent, c);
    assert.ok(pl.gitignore.includes(PLUGIN), agent);
    const done = await applyPlan(pl, c);
    assert.deepEqual(JSON.parse(read(path.join(s.dir, PLUGIN))), { apiKey: KEY, tenantId: "db1" }, agent);
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(s.dir, PLUGIN)).mode & 0o777, 0o600, agent);
    // The plugin starts saving once it has a key, so setup says so.
    if (agent !== "claude-code") assert.match(done.map((x) => x.note).join("\n"), /saves this project's conversations and Markdown files.*"captureMode": "off", "autoIngest": false and "autoRecall": false/, agent);
    // The file is ignored before a key exists, so the list is the same without one.
    assert.ok(plan(agent, { ...c, apiKey: undefined }).gitignore.includes(PLUGIN), agent);
  }
});

test("without --plugin, only Claude Code gets the plugin's key file", async (t) => {
  for (const agent of AGENT_IDS) {
    const s = sandbox(); t.after(s.cleanup);
    const pl = plan(agent, ctx(s));
    await applyPlan(pl, ctx(s));
    assert.equal(fs.existsSync(path.join(s.dir, PLUGIN)), agent === "claude-code", agent);
    assert.equal(pl.gitignore.includes(PLUGIN), agent === "claude-code", agent);
  }
});

test("--plugin keeps the plugin's other settings, and closes a file that was readable by others", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const file = path.join(s.dir, PLUGIN);
  write(file, JSON.stringify({ autoIngest: false, apiKey: "old", tenantId: "old-db" }));
  fs.chmodSync(file, 0o644);
  const c = ctx(s, new FakeRunner([]), { plugin: true });
  await applyPlan(plan("codex", c), c);
  assert.deepEqual(JSON.parse(read(file)), { autoIngest: false, apiKey: KEY, tenantId: "db1" });
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // Unchanged content, but someone opened the file up again: it is closed again.
  fs.chmodSync(file, 0o644);
  await applyPlan(plan("codex", c), c);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // Unchanged content, but someone opened the file up again: it is closed again.
  fs.chmodSync(file, 0o644);
  await applyPlan(plan("codex", c), c);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // A file that can't be read as JSON is the person's to fix: it is reported, not replaced.
  write(file, "{ not json");
  const again = await applyPlan(plan("codex", c), c);
  assert.equal(read(file), "{ not json");
  assert.ok(again.some((x) => x.action === "skipped" && /not valid JSON/.test(x.note ?? "")));
});

test("--plugin with --key-from-env writes no key file: the plugin reads the environment", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const c = ctx(s, new FakeRunner([]), { plugin: true, keyFromEnv: true, apiKey: undefined });
  const pl = plan("codex", c);
  await applyPlan(pl, c);
  assert.ok(!fs.existsSync(path.join(s.dir, PLUGIN)));
  assert.deepEqual(pl.gitignore, []);
});

test("codex: falls back to appending a TOML table, leaving the rest of config.toml byte for byte", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const toml = path.join(s.home, ".codex", "config.toml");
  const original = 'model = "gpt-5"\n\n[mcp_servers.github]\nurl = "https://x"\n';
  write(toml, original);
  await applyPlan(plan("codex", ctx(s)), ctx(s));
  const after = read(toml);
  assert.ok(after.startsWith(original));
  assert.match(after, /\[mcp_servers\.hydradb\]\nurl = "https:\/\/mcp\.hydradb\.com"\n$/);
  assert.ok(fs.existsSync(path.join(s.home, ".agents", "skills", "hydradb", "SKILL.md")));
  assert.match(read(path.join(s.home, ".agents", "skills", "hydradb", "SKILL.md")), /^---\nname: hydradb\ndescription: /);
});

test("codex with the codex binary: runs `codex mcp add` once; skips it when the table exists", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const r = new FakeRunner(["codex"]);
  await applyPlan(plan("codex", ctx(s, r)), ctx(s, r));
  assert.deepEqual(r.calls[0]?.args, ["mcp", "add", "hydradb", "--url", "https://mcp.hydradb.com"]);
  assert.match(plan("codex", ctx(s, r)).nextSteps.join(" "), /codex mcp login hydradb/);
  write(path.join(s.home, ".codex", "config.toml"), "[mcp_servers.hydradb]\ncommand = \"npx\"\n");
  const r2 = new FakeRunner(["codex"]);
  await applyPlan(plan("codex", ctx(s, r2)), ctx(s, r2));
  assert.equal(r2.calls.length, 0);
});

test("cursor: .cursor/mcp.json keeps other servers; rule is a .mdc with frontmatter", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  write(path.join(s.dir, ".cursor", "mcp.json"), '{\n\t"mcpServers": {\n\t\t"linear": { "url": "https://l" }\n\t}\n}\n');
  await applyPlan(plan("cursor", ctx(s)), ctx(s));
  const text = read(path.join(s.dir, ".cursor", "mcp.json"));
  assert.match(text, /^\{\n\t"mcpServers"/, "tab indentation kept");
  assert.deepEqual(Object.keys(JSON.parse(text).mcpServers), ["linear", "hydradb"]);
  assert.deepEqual(JSON.parse(text).mcpServers.hydradb, { url: "https://mcp.hydradb.com" });
  assert.match(read(path.join(s.dir, ".cursor", "rules", "hydradb.mdc")), /^---\ndescription: .*\nalwaysApply: false\n---/);
});

test("vscode: uses the `servers` shape with type http and the hosted URL", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  await applyPlan(plan("vscode", ctx(s)), ctx(s));
  const j = JSON.parse(read(path.join(s.dir, ".vscode", "mcp.json")));
  assert.deepEqual(j.servers.hydradb, { type: "http", url: "https://mcp.hydradb.com" });
  assert.match(read(path.join(s.dir, ".github", "instructions", "hydradb.instructions.md")), /applyTo: "\*\*"/);
});

test("a config that isn't valid JSON is reported and left alone", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const f = path.join(s.dir, ".vscode", "mcp.json");
  write(f, "{ // comment\n}");
  const ch = await applyPlan(plan("vscode", ctx(s)), ctx(s));
  assert.equal(read(f), "{ // comment\n}");
  assert.equal(ch.find((c) => c.path === f)?.action, "skipped");
});

test("windsurf: Devin user config gets the hosted URL with transport http; the legacy Windsurf file is left alone", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const legacy = path.join(s.home, ".codeium", "windsurf", "mcp_config.json");
  write(legacy, JSON.stringify({ mcpServers: { a: { serverUrl: "https://a" } } }));
  await applyPlan(plan("windsurf", ctx(s)), ctx(s));
  assert.deepEqual(JSON.parse(read(path.join(s.home, ".config", "devin", "mcp_config.json"))).mcpServers.hydradb, { url: "https://mcp.hydradb.com", transport: "http" });
  assert.deepEqual(Object.keys(JSON.parse(read(legacy)).mcpServers), ["a"]);
});

test("gemini: Antigravity config always; Gemini CLI settings only when gemini is installed", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  await applyPlan(plan("gemini", ctx(s)), ctx(s));
  assert.deepEqual(JSON.parse(read(path.join(s.dir, ".agents", "mcp_config.json"))).mcpServers.hydradb, { serverUrl: "https://mcp.hydradb.com" });
  assert.ok(!fs.existsSync(path.join(s.dir, ".gemini", "settings.json")));
  const r = new FakeRunner(["gemini"]);
  await applyPlan(plan("gemini", ctx(s, r)), ctx(s, r));
  assert.deepEqual(JSON.parse(read(path.join(s.dir, ".gemini", "settings.json"))).mcpServers.hydradb, { httpUrl: "https://mcp.hydradb.com" });
});

test("openclaw: installs the npm plugin with --force when openclaw is on PATH, else says how", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const none = await applyPlan(plan("openclaw", ctx(s)), ctx(s));
  assert.equal(none[0]?.action, "skipped");
  assert.match(none[0]?.note ?? "", /openclaw plugins install npm:@hydradb\/openclaw/);
  const r = new FakeRunner(["openclaw"]);
  const ch = await applyPlan(plan("openclaw", ctx(s, r)), ctx(s, r));
  assert.deepEqual(r.calls[0]?.args, ["plugins", "install", "npm:@hydradb/openclaw", "--force"]);
  assert.equal(ch[0]?.action, "updated");
});

test("a failing agent CLI falls back to the file edit", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const r = new FakeRunner(["codex"], { codex: { code: 2, stdout: "", stderr: "boom" } });
  const ch = await applyPlan(plan("codex", ctx(s, r)), ctx(s, r));
  assert.ok(ch.some((c) => c.command && c.action === "skipped"));
  assert.match(read(path.join(s.home, ".codex", "config.toml")), /\[mcp_servers\.hydradb\]/);
});

test("marked blocks replace themselves on re-run and keep the user's text", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  write(path.join(s.dir, "AGENTS.md"), "# My project\n\nRules here.\n");
  await applyPlan(plan("generic", ctx(s)), ctx(s));
  await applyPlan(plan("generic", { ...ctx(s), database: "db2" }), { ...ctx(s), database: "db2" });
  const text = read(path.join(s.dir, "AGENTS.md"));
  assert.ok(text.startsWith("# My project\n\nRules here.\n"));
  assert.equal(text.split(BLOCK_START).length - 1, 1, "exactly one block");
  assert.match(text, /db2/);
  assert.doesNotMatch(text, /`db1`/);
});

test("appendTomlTable is idempotent and creates the file", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const f = path.join(s.dir, "c.toml");
  assert.equal(appendTomlTable(f, "[a.b]", "x = 1"), "created");
  assert.equal(appendTomlTable(f, "[a.b]", "x = 1"), "unchanged");
});

test("detectTooling finds what was installed", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  for (const a of ["cursor", "vscode", "codex"] as AgentId[]) await applyPlan(plan(a, ctx(s)), ctx(s));
  assert.deepEqual(detectTooling(s.dir, s.home).sort(), ["codex", "cursor", "vscode"]);
});

test("copilot-cli keeps the local launcher (remote OAuth not documented for it); no key in its config", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  await applyPlan(plan("copilot-cli", ctx(s)), ctx(s));
  const entry = JSON.parse(read(path.join(s.home, ".copilot", "mcp-config.json"))).mcpServers.hydradb;
  assert.deepEqual(entry, { type: "local", command: "npx", args: ["-y", "@hydradb/setup@0", "mcp"], tools: ["*"] });
});

test("hosted-MCP agents: the entry is only the URL (no key, env, headers or command) and the summary says to approve in the browser", async (t) => {
  const hosted: [AgentId, string[], string[]][] = [
    ["claude-code", [".mcp.json"], ["mcpServers"]],
    ["cursor", [".cursor", "mcp.json"], ["mcpServers"]],
    ["vscode", [".vscode", "mcp.json"], ["servers"]],
    ["gemini", [".agents", "mcp_config.json"], ["mcpServers"]],
  ];
  for (const [agent, file, [container]] of hosted) {
    const s = sandbox(); t.after(s.cleanup);
    const pl = plan(agent, ctx(s));
    await applyPlan(pl, ctx(s));
    const entry = JSON.parse(read(path.join(s.dir, ...file)))[container!].hydradb as Record<string, unknown>;
    assert.ok(Object.values(entry).includes("https://mcp.hydradb.com"), agent);
    for (const k of ["command", "args", "env", "headers"]) assert.ok(!(k in entry), `${agent} has ${k}`);
    assert.match(pl.nextSteps.join(" ") + pl.restart, /browser|Authenticate/i, agent);
  }
});

test("generic prints the hosted config first and the launcher as the fallback", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const steps = plan("generic", ctx(s)).nextSteps.join("\n");
  assert.ok(steps.indexOf("https://mcp.hydradb.com") < steps.indexOf("@hydradb/setup@0"));
});
