/**
 * `hydradb init`: link this folder to a database, put the key in the env file
 * without printing it, keep it out of git, install the SDK and the agent's
 * HydraDB tooling, then tell the API which agent was set up.
 */
import path from "node:path";
import fs from "node:fs";
import { baseUrl as resolveBase, readLogin, type Env, type LoginConfig } from "./config";
import { display, type Change } from "./fsutil";
import { HydraApi, type FetchFn } from "./api";
import { applyPlan, isAgentId, plan, type AgentId } from "./agents";
import { detectProject, ensureGitignore, installSdk, upsertEnvFile, writeLink, type EnvLine } from "./project";
import type { Runner } from "./runner";

export const GOALS = ["agent", "knowledge", "coding", "explore"] as const;

export type InitOptions = {
  dir: string;
  home: string;
  env: Env;
  runner: Runner;
  fetchFn: FetchFn;
  agent?: string;
  workspace?: string;
  database?: string;
  collection?: string;
  keyFromEnv?: boolean;
  noSdk?: boolean;
  goal?: string;
  force?: boolean;
  baseFlag?: string;
  /** Called when there is no key at all; returns a login or throws. */
  loginIfNeeded?: () => Promise<LoginConfig>;
};

export type InitResult = {
  ok: boolean;
  agent?: AgentId;
  database: string;
  workspace_id?: string;
  changes: Change[];
  warnings: string[];
  next_steps: string[];
  restart?: string;
  tooling?: string;
  env_file: string;
};

export class InitError extends Error {}

export function refuseDir(dir: string, home: string, force?: boolean): string | null {
  if (force) return null;
  const real = path.resolve(dir);
  if (real === path.parse(real).root) return "Refusing to set up HydraDB in the filesystem root. Run it in your app's folder (or pass --force).";
  if (real === path.resolve(home)) return "Refusing to set up HydraDB in your home folder. Run it in your app's folder, or create one first (or pass --force).";
  return null;
}

export async function runInit(o: InitOptions): Promise<InitResult> {
  const refusal = refuseDir(o.dir, o.home, o.force);
  if (refusal) throw new InitError(refusal);
  if (!fs.existsSync(o.dir) || !fs.statSync(o.dir).isDirectory()) throw new InitError(`${o.dir} is not a folder.`);
  if (o.agent && !isAgentId(o.agent)) throw new InitError(`Unknown --agent "${o.agent}". Use one of: claude-code, codex, cursor, vscode, copilot-cli, copilot-agent, windsurf, gemini, openclaw, generic.`);
  if (o.goal && !(GOALS as readonly string[]).includes(o.goal)) throw new InitError(`Unknown --goal "${o.goal}". Use one of: ${GOALS.join(", ")}.`);

  const warnings: string[] = [];
  const changes: Change[] = [];

  // The key: env (cloud agents) → CLI login → log in now.
  let apiKey: string | undefined;
  let login: LoginConfig | null = null;
  if (o.keyFromEnv) {
    apiKey = o.env.HYDRADB_API_KEY;
    if (!apiKey) throw new InitError("--key-from-env was given but HYDRADB_API_KEY is not set in this environment. Add it to the agent's secrets first.");
  } else {
    login = readLogin(o.env);
    if (!login && o.loginIfNeeded) login = await o.loginIfNeeded();
    if (!login) throw new InitError("Not signed in. Run `npx -y hydradb@latest login` first (it opens your browser), then run init again.");
    apiKey = login.api_key;
  }

  const database = o.database || (o.keyFromEnv ? o.env.HYDRADB_DATABASE : undefined) || login?.database;
  if (!database) throw new InitError("No database given. Pass --database <name> (the dashboard's prompt includes it).");
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(database)) throw new InitError(`"${database}" is not a valid database name.`);
  const workspaceId = o.workspace || login?.workspace_id;
  if (o.workspace && login?.workspace_id && o.workspace !== login.workspace_id) {
    warnings.push(`You are signed in to workspace ${login.workspace_id}, but the prompt names ${o.workspace}. The key works only in ${login.workspace_id}; run login again and pick ${o.workspace} if that's the one you meant.`);
  }
  const base = resolveBase(o.env, o.baseFlag ?? login?.base_url);
  const shown = (p: string) => display(p, o.home, o.dir);

  // 1. Link file.
  changes.push({ path: ".hydradb", action: writeLink(o.dir, { workspace_id: workspaceId, database, collection: o.collection, base_url: base }), note: `database link → ${database}` });

  // 2. Env file (never when the key already lives in the cloud environment).
  const info = detectProject(o.dir);
  if (!o.keyFromEnv) {
    const vars: EnvLine[] = [
      { key: "HYDRADB_API_KEY", value: apiKey! },
      { key: "HYDRADB_DATABASE", value: database },
    ];
    if (o.collection) vars.push({ key: "HYDRADB_COLLECTION", value: o.collection });
    const r = upsertEnvFile(path.join(o.dir, info.envFile), vars, o.force);
    const bits = [r.added.length ? `added ${r.added.join(", ")}` : "", r.replaced.length ? `replaced ${r.replaced.join(", ")}` : "", r.kept.length ? `kept existing ${r.kept.join(", ")} (use --force to replace)` : ""].filter(Boolean);
    changes.push({ path: info.envFile, action: r.action, note: (bits.join("; ") || "already set") + " (values not displayed)" });
    if (r.kept.includes("HYDRADB_API_KEY")) warnings.push(`${info.envFile} already had a different HYDRADB_API_KEY; it was kept. Pass --force to replace it.`);
  }

  // 3. Agent plan (needs to know its gitignore lines before the .gitignore step).
  const agent = o.agent as AgentId | undefined;
  const pl = agent
    ? plan(agent, { dir: o.dir, home: o.home, database, workspaceId, apiKey: o.keyFromEnv ? undefined : apiKey, keyFromEnv: !!o.keyFromEnv, runner: o.runner })
    : null;

  // 4. .gitignore.
  const ignore = [...(o.keyFromEnv ? [] : [info.envFile]), ...(pl?.gitignore ?? [])];
  if (ignore.length) {
    const g = ensureGitignore(o.dir, ignore);
    changes.push({ path: ".gitignore", action: g.action, note: g.added.length ? `+${g.added.length} line${g.added.length === 1 ? "" : "s"}` : "already ignores the key files" });
  }

  // 5. SDK.
  if (o.noSdk || o.goal === "coding") {
    changes.push({ action: "skipped", note: o.goal === "coding" ? "SDK not installed (goal: memory for your coding agent)" : "SDK not installed (--no-sdk)" });
  } else {
    changes.push(await installSdk(o.dir, info, o.runner));
  }

  // 6. Agent tooling.
  if (pl) {
    for (const c of await applyPlan(pl, { dir: o.dir, home: o.home, database, keyFromEnv: !!o.keyFromEnv, runner: o.runner })) {
      changes.push(c.path ? { ...c, path: shown(c.path) } : c);
    }
  }

  // 7. Tell the API which agent was set up (and check the key works).
  const api = new HydraApi(base, apiKey!, o.fetchFn, agent ? { "X-HydraDB-Setup-Agent": agent } : {});
  const check = await api.databaseStatus(database);
  if (!check.ok) warnings.push(`Couldn't confirm the database yet: ${check.error.explain}`);

  return {
    ok: true,
    agent,
    database,
    workspace_id: workspaceId,
    changes,
    warnings,
    next_steps: [...(pl?.nextSteps ?? []), "Run `npx -y hydradb@latest doctor` to store and recall a first memory."],
    restart: pl?.restart,
    tooling: pl?.tooling,
    env_file: info.envFile,
  };
}

const ICON: Record<string, string> = { created: "+", updated: "~", unchanged: "=", skipped: "-" };

export function formatInit(r: InitResult, workspaceName?: string): string {
  const out: string[] = [];
  out.push("HydraDB setup complete", "──────────────────────────────");
  out.push(`✓ Folder linked to ${r.database}${workspaceName ? ` (${workspaceName})` : ""}`);
  const env = r.changes.find((c) => c.path === r.env_file);
  if (env) out.push(`✓ HYDRADB_API_KEY in ${r.env_file} (not displayed)`);
  if (r.tooling) out.push(`✓ ${r.tooling}`);
  for (const w of r.warnings) out.push(`! ${w}`);
  if (r.restart) out.push("", `⚡ ${r.restart}`);
  out.push("", "Every change made:");
  const changed = r.changes.filter((c) => c.action === "created" || c.action === "updated");
  changed.forEach((c, i) => out.push(`${i + 1}. ${c.path ?? c.command ?? ""}: ${c.note ?? c.action}`));
  if (!changed.length) out.push("(nothing: everything was already set up)");
  const other = r.changes.filter((c) => c.action === "unchanged" || c.action === "skipped");
  if (other.length) {
    out.push("", "Left as they were:");
    for (const c of other) out.push(`${ICON[c.action]} ${c.path ?? c.command ?? ""}${c.note ? `${c.path || c.command ? ": " : ""}${c.note}` : ""}`);
  }
  if (r.next_steps.length) {
    out.push("", "Next:");
    for (const s of r.next_steps) out.push(`- ${s}`);
  }
  out.push("", "Your other plugins, MCP servers and settings are unchanged.");
  return out.join("\n");
}
