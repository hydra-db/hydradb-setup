/**
 * `hydradb mcp`: the local MCP launcher, the fallback for agents that cannot
 * use the hosted server (https://mcp.hydradb.com) with browser sign-in. It resolves
 * the key the same way `doctor` does and starts the published stdio server
 * `@hydradb/mcp` with it in the environment, so the key never sits in an
 * agent's config file. stdio is inherited; the exit code and signals pass
 * straight through.
 */
import { spawn } from "node:child_process";
import os from "node:os";
import type { Env } from "./config";
import { mcpEnv, resolveCreds } from "./creds";
import { RealRunner, spawnPlan, type SpawnPlan } from "./runner";

export const MCP_PACKAGE = "@hydradb/mcp@^1.1.0";

/** How to start `npx -y @hydradb/mcp`: npx.cmd on Windows goes through cmd.exe (see runner.ts). */
export function launchPlan(platform: NodeJS.Platform, which: (bin: string) => string | null, comspec = "cmd.exe"): SpawnPlan {
  return spawnPlan("npx", ["-y", MCP_PACKAGE], platform === "win32" ? which("npx") : null, platform, comspec);
}

/** The launcher's own exit status: the child's code, or 128 + the number of the signal that ended it. */
export function exitCodeFor(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  if (signal) return 128 + (os.constants.signals[signal] ?? 1);
  return 1;
}

export async function runMcp(dir: string, env: Env, stderr: (s: string) => void): Promise<number> {
  const creds = resolveCreds(dir, env);
  if (creds.blocked) {
    stderr(`hydradb mcp: ${creds.blocked}\n`);
    return 1;
  }
  if (!creds.apiKey) {
    stderr(
      "hydradb mcp: no HydraDB API key found for this folder.\n" +
        "Looked in: HYDRADB_API_KEY, .env.local, .env, ~/.hydradb/config.json.\n" +
        "Fix: run `npx -y @hydradb/setup@latest login` (or `init`) in your project folder.\n",
    );
    return 1;
  }
  const childEnv = mcpEnv(creds, env) as NodeJS.ProcessEnv;
  const runner = new RealRunner(childEnv);
  const npx = process.platform === "win32" ? await runner.which("npx") : null;
  const plan = launchPlan(process.platform, () => npx, env.ComSpec || env.COMSPEC || "cmd.exe");
  return new Promise<number>((resolve) => {
    const child = spawn(plan.file, plan.args, { stdio: "inherit", env: childEnv, cwd: dir, shell: false, windowsVerbatimArguments: plan.windowsVerbatimArguments });
    const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
    const sigs: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
    const handlers = sigs.map((s) => [s, forward(s)] as const);
    for (const [s, h] of handlers) process.on(s, h);
    child.on("error", (err) => {
      stderr(`hydradb mcp: could not start ${MCP_PACKAGE}: ${err.message}\n`);
      resolve(1);
    });
    child.on("exit", (code, signal) => {
      for (const [s, h] of handlers) process.off(s, h);
      resolve(exitCodeFor(code, signal));
    });
  });
}
