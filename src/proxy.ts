/**
 * Cloud agents send all traffic through a proxy named in HTTPS_PROXY, which
 * Node's fetch ignores unless NODE_USE_ENV_PROXY is set when Node starts. So
 * behind a proxy the tool starts itself once more with it set. Commands it
 * runs, and the MCP launcher, inherit the variable.
 */
import { spawn } from "node:child_process";
import type { Env } from "./config";

const PROXY_VARS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

export function behindProxy(env: Env): boolean {
  return PROXY_VARS.some((name) => Boolean(env[name]));
}

/** NODE_USE_ENV_PROXY came in Node.js 22.21 and 24.5. */
export function nodeCanUseProxy(version = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21);
}

export function needsRestart(env: Env, version?: string): boolean {
  return behindProxy(env) && env.NODE_USE_ENV_PROXY === undefined && nodeCanUseProxy(version);
}

/** Run this same command again with the proxy on; resolves to its exit code. */
export function restartWithProxy(script: string, argv: string[], env: Env): Promise<number> {
  return new Promise((resolve, reject) => {
    // Node 22 warns on every start that its proxy support is experimental.
    const child = spawn(process.execPath, [...process.execArgv, "--disable-warning=UNDICI-EHPA", script, ...argv], {
      stdio: "inherit",
      env: { ...env, NODE_USE_ENV_PROXY: "1" },
    });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    child.on("error", reject);
    child.on("exit", (code) => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      resolve(code ?? 1);
    });
  });
}

/** What to say when a HydraDB host can't be reached from here. */
export function unreachable(urls: string[], env: Env): string {
  const hosts = [...new Set(urls.map((u) => new URL(u).host))].join(" and ");
  const node = behindProxy(env) && !nodeCanUseProxy() ? " This machine uses a proxy, which needs Node.js 22.21 or later." : "";
  return `Could not reach ${hosts}. In a cloud agent, the user has to allow these hosts in the agent's network settings, then start a new session.${node}`;
}
