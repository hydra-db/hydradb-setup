/**
 * `hydradb mcp`: the local MCP launcher, the fallback for agents that cannot
 * use the hosted server (https://mcp.hydradb.com) with browser sign-in. It resolves
 * the key the same way `doctor` does and starts the published stdio server
 * `@hydradb/mcp` with it in the environment, so the key never sits in an
 * agent's config file. stdio is inherited; the exit code and signals pass
 * straight through.
 */
import { spawn } from "node:child_process";
import type { Env } from "./config";
import { mcpEnv, resolveCreds } from "./creds";

export const MCP_PACKAGE = "@hydradb/mcp@^1.1.0";

export function launcherCommand(): [string, string[]] {
  return [process.platform === "win32" ? "npx.cmd" : "npx", ["-y", MCP_PACKAGE]];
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
        "Fix: run `npx -y @hydradb/cli@latest login` (or `init`) in your project folder.\n",
    );
    return 1;
  }
  const [bin, args] = launcherCommand();
  return new Promise<number>((resolve) => {
    const child = spawn(bin, args, { stdio: "inherit", env: mcpEnv(creds, env) as NodeJS.ProcessEnv, cwd: dir });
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
      resolve(code ?? (signal ? 128 + 1 : 1));
    });
  });
}
