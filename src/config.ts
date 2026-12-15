/**
 * Where things live, and the CLI login file (~/.hydradb/config.json).
 *
 * The login file holds the key minted when the user approved "HydraDB CLI" in
 * the browser. It is 0600 in a 0700 directory, written atomically. The
 * plugin, the MCP launcher and the SDK fallback all read it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readText, writeAtomic } from "./fsutil";

export const DEFAULT_DASHBOARD_URL = "https://dashboard.hydradb.com";
export const DEFAULT_BASE_URL = "https://api.hydradb.com";
export const MCP_URL = "https://mcp.hydradb.com";
export const BILLING_URL = "https://dashboard.hydradb.com/billing";

export type Env = Record<string, string | undefined>;

export type LoginConfig = {
  version: 1;
  api_key: string;
  api_key_source: "cli";
  base_url: string;
  dashboard_url: string;
  workspace_id?: string;
  workspace_name?: string;
  database?: string;
  email?: string;
  created_at: string;
  /** Keys `init` made for project folders with this login. Never the secret. */
  project_keys?: ProjectKeyRecord[];
};

export type ProjectKeyRecord = {
  api_key_id: string;
  label: string;
  folder: string;
  created_at: string;
};

export function homeDir(env: Env): string {
  return env.HYDRADB_HOME_OVERRIDE || os.homedir();
}

export function configDir(env: Env): string {
  return env.HYDRADB_CONFIG_DIR || path.join(homeDir(env), ".hydradb");
}

export function configFile(env: Env): string {
  return path.join(configDir(env), "config.json");
}

export function dashboardUrl(env: Env, flag?: string): string {
  return trimSlash(flag || env.HYDRADB_DASHBOARD_URL || DEFAULT_DASHBOARD_URL);
}

export function baseUrl(env: Env, flag?: string): string {
  return trimSlash(flag || env.HYDRADB_BASE_URL || DEFAULT_BASE_URL);
}

/**
 * The API URL for a command that signs requests with the saved login:
 * --base-url, then HYDRADB_BASE_URL, then the server the login was made for.
 */
export function apiBase(env: Env, flag: string | undefined, login: { base_url?: string } | null | undefined): string {
  return trimSlash(flag || env.HYDRADB_BASE_URL || login?.base_url || DEFAULT_BASE_URL);
}

/** True when two URLs share scheme, host and port. */
export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function trimSlash(u: string): string {
  return u.replace(/\/+$/, "");
}

export function readLogin(env: Env): LoginConfig | null {
  const text = readText(configFile(env));
  if (!text) return null;
  try {
    const obj = JSON.parse(text) as Partial<LoginConfig>;
    if (!obj || typeof obj.api_key !== "string" || !obj.api_key) return null;
    return obj as LoginConfig;
  } catch {
    return null;
  }
}

export function writeLogin(env: Env, cfg: LoginConfig): void {
  const dir = configDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Windows: chmod is a no-op; the directory sits in the user profile.
  }
  writeAtomic(configFile(env), JSON.stringify(cfg, null, 2) + "\n", 0o600);
}

export function deleteLogin(env: Env): boolean {
  try {
    fs.unlinkSync(configFile(env));
    return true;
  } catch {
    return false;
  }
}

/** The id part of a key (`<prefix>_<env>_<id>.<secret>` → before the dot); never the secret. */
export function keyIdOf(key: string): string | null {
  const i = key.indexOf(".");
  return i > 0 ? key.slice(0, i) : null;
}

/** Remember a project key this login made (id and label only). Keeps one record per folder. */
export function recordProjectKey(env: Env, rec: ProjectKeyRecord): void {
  const cfg = readLogin(env);
  if (!cfg) return;
  const keys = (cfg.project_keys ?? []).filter((k) => k.folder !== rec.folder && k.api_key_id !== rec.api_key_id);
  keys.push(rec);
  writeLogin(env, { ...cfg, project_keys: keys });
}

/** Forget a project key record (after it was revoked). */
export function forgetProjectKey(env: Env, apiKeyId: string): void {
  const cfg = readLogin(env);
  if (!cfg?.project_keys?.some((k) => k.api_key_id === apiKeyId)) return;
  writeLogin(env, { ...cfg, project_keys: cfg.project_keys.filter((k) => k.api_key_id !== apiKeyId) });
}

/** "hdb_…3f9a": enough to tell two keys apart, never enough to use one. */
export function maskKey(key: string | undefined): string {
  if (!key) return "(none)";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

export function sanitizeDeviceName(name: string): string {
  const clean = name.replace(/[^A-Za-z0-9._ -]/g, "").trim().slice(0, 64);
  return clean || "this computer";
}
