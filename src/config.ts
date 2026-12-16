/**
 * Where things live, and the CLI login file (~/.hydradb/config.json).
 *
 * The login file holds the key minted when the user approved "HydraDB setup" in
 * the browser. It is 0600 in a 0700 directory, written atomically. The
 * plugin, the MCP launcher and the SDK fallback all read it.
 */
import crypto from "node:crypto";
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
  /**
   * Earlier sign-ins on this computer that may still hold live keys. Each
   * keeps its own key, because the API only lets a sign-in revoke the folder
   * keys it made; `logout --revoke` works through all of them.
   */
  previous?: SignIn[];
};

/** One sign-in: the current login, or an earlier one kept in `previous`. */
export type SignIn = Omit<LoginConfig, "previous">;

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

/**
 * This computer's id for the daily limit on temporary databases: random, made
 * once, kept in ~/.hydradb. Not the MAC address or the machine id: cloud agents
 * started from one image share those, and would use up each other's limit.
 * Undefined when it can't be kept: an id that changes each time means nothing.
 */
export function deviceId(env: Env): string | undefined {
  const file = path.join(configDir(env), "device");
  const read = () => {
    const id = readText(file)?.trim();
    return id && /^[A-Za-z0-9_-]{16,128}$/.test(id) ? id : undefined;
  };
  try {
    const kept = read();
    if (kept) return kept;
    fs.mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
    // Two first runs at once must agree, so the first complete file wins: a link
    // never replaces one that is there.
    const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    writeAtomic(tmp, `${crypto.randomBytes(16).toString("hex")}\n`, 0o600);
    try {
      if (fs.existsSync(file) && !read()) fs.rmSync(file, { force: true }); // damaged
      fs.linkSync(tmp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL); // no hard links here
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return read();
  } catch {
    return undefined;
  }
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

/**
 * The server for a request signed with a sign-in's own key: the usual order
 * (flag, env, saved), but never another origin than the one the key was made
 * for. An override on another server falls back to the sign-in's own.
 */
export function signInBase(env: Env, flag: string | undefined, si: { base_url: string }): string {
  const wanted = apiBase(env, flag, si);
  return sameOrigin(wanted, si.base_url) ? wanted : trimSlash(si.base_url);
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

/** The current sign-in first, then the earlier ones. */
export function signIns(cfg: LoginConfig | null): SignIn[] {
  if (!cfg) return [];
  const { previous, ...current } = cfg;
  return [current, ...(previous ?? [])];
}

/**
 * Save a fresh sign-in. The one it replaces moves to `previous` (with its
 * folder-key records) instead of being dropped, so its keys can still be
 * listed and revoked.
 */
export function saveNewLogin(env: Env, cfg: LoginConfig, opts: { dropKey?: string } = {}): void {
  const old = readLogin(env);
  // `dropKey`: a sign-in the server refused (revoked). It can't revoke anything any more.
  const keep = signIns(old).filter((s) => s.api_key !== cfg.api_key && s.api_key !== opts.dropKey);
  const { previous: _ignored, ...fresh } = cfg;
  writeLogin(env, keep.length ? { ...fresh, previous: keep } : fresh);
}

/** Remove the login file. `removed: false` without an error means there was none. */
export function deleteLogin(env: Env): { removed: boolean; error?: string } {
  try {
    fs.unlinkSync(configFile(env));
    return { removed: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { removed: false };
    return { removed: false, error: `${code ?? "error"}: ${(err as Error).message}` };
  }
}

/** The id part of a key (`<prefix>_<env>_<id>.<secret>` → before the dot); never the secret. */
export function keyIdOf(key: string): string | null {
  const i = key.indexOf(".");
  return i > 0 ? key.slice(0, i) : null;
}

/**
 * Remember a project key this login made (id and label only). An older
 * record for the same folder stays until its key is revoked: forgetting it
 * would leave a live key nobody can find.
 */
export function recordProjectKey(env: Env, rec: ProjectKeyRecord): void {
  const cfg = readLogin(env);
  if (!cfg) return;
  const keys = (cfg.project_keys ?? []).filter((k) => k.api_key_id !== rec.api_key_id);
  keys.push(rec);
  writeLogin(env, { ...cfg, project_keys: keys });
}

/** Forget a project key record (after it was revoked), in whichever sign-in holds it. */
export function forgetProjectKey(env: Env, apiKeyId: string): void {
  const cfg = readLogin(env);
  if (!signIns(cfg).some((s) => s.project_keys?.some((k) => k.api_key_id === apiKeyId))) return;
  const drop = (keys?: ProjectKeyRecord[]) => keys?.filter((k) => k.api_key_id !== apiKeyId);
  writeLogin(env, { ...cfg!, project_keys: drop(cfg!.project_keys), ...(cfg!.previous ? { previous: cfg!.previous.map((s) => ({ ...s, project_keys: drop(s.project_keys) })) } : {}) });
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
