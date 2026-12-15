import test from "node:test";
import assert from "node:assert/strict";
import { spawnPlan } from "../src/runner";
import { exitCodeFor, launchPlan } from "../src/mcp";

/** What a Windows program receives: cmd.exe's /s /c handling and caret unescaping, then the MSVCRT argv rules. */
function cmdThenArgv(line: string): string[] {
  assert.ok(line.startsWith('"') && line.endsWith('"'), "the /s /c line is wrapped in one pair of quotes");
  let s = line.slice(1, -1);
  // cmd: every ^x becomes x, and nothing outside carets is special (each metacharacter is escaped).
  let plain = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "^") { plain += s[++i] ?? ""; continue; }
    assert.ok(!/[&|<>()%!]/.test(ch), `unescaped ${ch} reaches cmd.exe in ${line}`);
    plain += ch;
  }
  s = plain;
  const out: string[] = [];
  let cur = "";
  let inQ = false;
  let have = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\\") {
      let n = 0;
      while (s[i] === "\\") { n++; i++; }
      if (s[i] === '"') {
        cur += "\\".repeat(Math.floor(n / 2));
        if (n % 2) cur += '"';
        else { inQ = !inQ; }
        have = true;
      } else { cur += "\\".repeat(n); i--; have = true; }
      continue;
    }
    if (ch === '"') { inQ = !inQ; have = true; continue; }
    if ((ch === " " || ch === "\t") && !inQ) { if (have) out.push(cur); cur = ""; have = false; continue; }
    cur += ch; have = true;
  }
  if (have) out.push(cur);
  return out;
}

test("spawnPlan: off Windows the command runs as given, never through a shell", () => {
  assert.deepEqual(spawnPlan("npm", ["install", "@hydradb/sdk"], "/usr/bin/npm", "linux"), { file: "npm", args: ["install", "@hydradb/sdk"] });
});

test("spawnPlan: on Windows a native .exe (rundll32) gets the sign-in URL as one argument, with no shell", () => {
  const url = "https://dashboard.hydradb.com/oauth/authorize?client_id=hydradb-cli&state=a&x=1|calc&y=%PATH%";
  const p = spawnPlan("rundll32", ["url.dll,FileProtocolHandler", url], "C:\\Windows\\System32\\rundll32.exe", "win32");
  assert.deepEqual(p, { file: "C:\\Windows\\System32\\rundll32.exe", args: ["url.dll,FileProtocolHandler", url] });
});

test("spawnPlan: on Windows a .cmd shim runs through cmd.exe /d /s /c with every argument quoted and escaped", () => {
  const args = ["add", "hydradb-sdk>=2,<3", "C:\\My App & Co\\", 'say "hi" | calc', "100%", "a^b", "(x)!"];
  const p = spawnPlan("pnpm", args, "C:\\Program Files\\nodejs\\pnpm.cmd", "win32", "C:\\Windows\\system32\\cmd.exe");
  assert.equal(p.file, "C:\\Windows\\system32\\cmd.exe");
  assert.equal(p.windowsVerbatimArguments, true);
  assert.deepEqual(p.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(p.args.length, 4);
  assert.deepEqual(cmdThenArgv(p.args[3]!), ["C:\\Program Files\\nodejs\\pnpm.cmd", ...args]);
});

test("the MCP launcher resolves npx and starts its .cmd shim through the same plan on Windows", () => {
  const p = launchPlan("win32", () => "C:\\Program Files\\nodejs\\npx.cmd", "cmd.exe");
  assert.equal(p.file, "cmd.exe");
  assert.deepEqual(cmdThenArgv(p.args[3]!), ["C:\\Program Files\\nodejs\\npx.cmd", "-y", "@hydradb/mcp@^1.1.0"]);
  assert.deepEqual(launchPlan("linux", () => "/usr/bin/npx"), { file: "npx", args: ["-y", "@hydradb/mcp@^1.1.0"] });
});

test("the MCP launcher's exit status keeps the real signal (SIGINT 130, SIGTERM 143)", () => {
  assert.equal(exitCodeFor(0, null), 0);
  assert.equal(exitCodeFor(3, null), 3);
  assert.equal(exitCodeFor(null, "SIGINT"), 130);
  assert.equal(exitCodeFor(null, "SIGTERM"), 143);
  assert.equal(exitCodeFor(null, "SIGHUP"), 129);
  assert.equal(exitCodeFor(null, null), 1);
});
