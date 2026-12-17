/**
 * `hydradb unlink`: revoke this folder's own key and take it out of the
 * folder's env file. The computer stays signed in and every other folder keeps
 * working.
 *
 * Revoking needs the CLI sign-in (DELETE /cli/keys/{id} is signed with it),
 * and the API only lets a sign-in revoke the folder keys it made. So:
 *   - not signed in → nothing changes; say how to sign in or use the dashboard;
 *   - the folder holds the sign-in key itself (init's fallback while the
 *     server had folder keys switched off) → remove it from the folder, but do
 *     not revoke it: that would sign the whole computer out;
 *   - the server refuses (404: made by another sign-in) → nothing changes,
 *     unless this sign-in's own records say it made that key, which means it
 *     was already revoked;
 *   - revoked → remove the line, forget the record.
 * The key is never printed.
 */
import fs from "node:fs";
import path from "node:path";
import { HydraApi, type FetchFn } from "./api";
import { forgetProjectKey, signInBase, keyIdOf, readLogin, signIns, type Env } from "./config";
import { readText, writeAtomic } from "./fsutil";
import { claimableRecord } from "./claimable";
import { parseDotenv, removeEnvVar } from "./project";

export type UnlinkResult = {
  ok: boolean;
  /** "revoked" | "already-revoked" | "login-key-removed" | "no-key" | "claimable" | "refused" | "not-signed-in" */
  outcome: string;
  env_file?: string;
  label?: string;
  message: string;
};

const ENV_FILES = [".env.local", ".env"] as const;
const PLUGIN_FILE = ".hydradb-plugin.local.json";

/**
 * `init` also gives the Claude Code plugin's hooks the folder's key in
 * .hydradb-plugin.local.json. Take that key out too (only when it is the same
 * key); the file goes when nothing else is in it. Returns " and …" for the message.
 */
function removePluginKey(dir: string, key: string): string {
  const file = path.join(dir, PLUGIN_FILE);
  const text = readText(file);
  if (!text) return "";
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return "";
  }
  if (!obj || typeof obj !== "object" || obj.apiKey !== key) return "";
  delete obj.apiKey;
  if (Object.keys(obj).every((k) => k === "tenantId")) fs.unlinkSync(file);
  else writeAtomic(file, JSON.stringify(obj, null, 2) + "\n");
  return ` and ${PLUGIN_FILE}`;
}

export async function runUnlink(o: { dir: string; env: Env; fetchFn: FetchFn; baseFlag?: string }): Promise<UnlinkResult> {
  const found = ENV_FILES.map((name) => ({ name, key: parseDotenv(readText(path.join(o.dir, name)) ?? "").HYDRADB_API_KEY?.trim() })).find((f) => f.key);
  if (!found?.key) {
    return { ok: true, outcome: "no-key", message: "This folder has no HydraDB key in .env.local or .env. Nothing to unlink." };
  }
  const file = path.join(o.dir, found.name);
  const claimable = claimableRecord(o.env, found.key);
  if (claimable && !claimable.claimed_by) {
    return {
      ok: false,
      outcome: "claimable",
      env_file: found.name,
      message: `This folder uses the claimable database ${claimable.database}. No sign-in made its key, so there is nothing to revoke: the key stops working when the database is deleted, unless someone claims it first. Nothing changed. To use another database here, run init with --claimable --force or --account.`,
    };
  }
  const lg = readLogin(o.env);
  if (!lg) {
    return {
      ok: false,
      outcome: "not-signed-in",
      env_file: found.name,
      message: "Revoking this folder's key needs the CLI sign-in on this computer. Run `npx -y @hydradb/setup@latest login`, then unlink again, or revoke the key in the dashboard under API keys.",
    };
  }
  const all = signIns(lg);
  if (all.some((si) => si.api_key === found.key)) {
    removeEnvVar(file, "HYDRADB_API_KEY");
    const also = removePluginKey(o.dir, found.key);
    return {
      ok: true,
      outcome: "login-key-removed",
      env_file: found.name,
      message: `Removed HYDRADB_API_KEY from ${found.name}${also}. It was this computer's sign-in key, not a folder key, so it was not revoked (that would sign the computer out). Use \`logout --revoke\` for that.`,
    };
  }
  const id = keyIdOf(found.key);
  if (!id) {
    return { ok: false, outcome: "refused", env_file: found.name, message: `The HYDRADB_API_KEY in ${found.name} doesn't look like a HydraDB key. Nothing changed.` };
  }
  // Revoke with the sign-in that made the key (only it may); default to the current one.
  const owner = all.find((si) => si.project_keys?.some((k) => k.api_key_id === id));
  const record = owner?.project_keys?.find((k) => k.api_key_id === id);
  const label = record?.label;
  const signer = owner ?? all[0]!;
  const api = new HydraApi(signInBase(o.env, o.baseFlag, signer), signer.api_key, o.fetchFn);
  const r = await api.revokeKey(id);
  if (r.ok || (r.error.status === 404 && record)) {
    removeEnvVar(file, "HYDRADB_API_KEY");
    const also = removePluginKey(o.dir, found.key);
    forgetProjectKey(o.env, id);
    const already = !r.ok;
    return {
      ok: true,
      outcome: already ? "already-revoked" : "revoked",
      env_file: found.name,
      label,
      message: `${already ? "This folder's key was already revoked" : `Revoked this folder's key${label ? ` "${label}"` : ""}`} and removed it from ${found.name}${also}. Run \`npx -y @hydradb/setup@latest init\` to give the folder a new one.`,
    };
  }
  if (r.error.status === 404) {
    return {
      ok: false,
      outcome: "refused",
      env_file: found.name,
      message: `This computer's sign-in didn't make this folder's key (it may come from another computer or the dashboard), so it can't revoke it. Revoke it in the dashboard under API keys. Nothing changed.`,
    };
  }
  return { ok: false, outcome: "refused", env_file: found.name, message: `Couldn't revoke this folder's key: ${r.error.explain} Nothing changed.` };
}
