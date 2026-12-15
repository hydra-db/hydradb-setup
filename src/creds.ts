/**
 * Where the key and database come from, in one order shared by `doctor`,
 * `status` and the `mcp` launcher (and, later, the plugin and SDKs):
 *
 *   1. the process environment (HYDRADB_API_KEY, HYDRADB_DATABASE, …)
 *   2. .env.local, then .env, in the folder
 *   3. the folder's .hydradb link file (database, collection, base URL; no key)
 *   4. the CLI login, ~/.hydradb/config.json
 *
 * Each field is taken from the first source that has it, so a project's
 * database wins over the login's while the login can still supply the key.
 */
import path from "node:path";
import { baseUrl as defaultBase, readLogin, type Env } from "./config";
import { readText } from "./fsutil";
import { parseDotenv, readLink } from "./project";

export type Source = "env" | ".env.local" | ".env" | ".hydradb" | "login";

export type Creds = {
  apiKey?: string;
  database?: string;
  collection?: string;
  baseUrl: string;
  from: { apiKey?: Source; database?: Source; collection?: Source; baseUrl?: Source };
};

export function resolveCreds(dir: string, env: Env): Creds {
  const layers: { src: Source; vals: Record<string, string | undefined> }[] = [];
  layers.push({
    src: "env",
    vals: {
      apiKey: env.HYDRADB_API_KEY,
      database: env.HYDRADB_DATABASE,
      collection: env.HYDRADB_COLLECTION,
      baseUrl: env.HYDRADB_BASE_URL,
    },
  });
  for (const name of [".env.local", ".env"] as const) {
    const text = readText(path.join(dir, name));
    if (text === null) continue;
    const v = parseDotenv(text);
    layers.push({
      src: name,
      vals: { apiKey: v.HYDRADB_API_KEY, database: v.HYDRADB_DATABASE, collection: v.HYDRADB_COLLECTION, baseUrl: v.HYDRADB_BASE_URL },
    });
  }
  const link = readLink(dir);
  if (link) layers.push({ src: ".hydradb", vals: { database: link.database, collection: link.collection, baseUrl: link.base_url } });
  const login = readLogin(env);
  if (login) layers.push({ src: "login", vals: { apiKey: login.api_key, database: login.database, baseUrl: login.base_url } });

  const out: Creds = { baseUrl: defaultBase({}), from: {} };
  for (const field of ["apiKey", "database", "collection", "baseUrl"] as const) {
    for (const l of layers) {
      const v = l.vals[field];
      if (v && v.trim()) {
        out[field] = v.trim();
        out.from[field] = l.src;
        break;
      }
    }
  }
  out.baseUrl = out.baseUrl.replace(/\/+$/, "");
  return out;
}

/** The environment the MCP server is started with. */
export function mcpEnv(creds: Creds, base: Env): Env {
  const env: Env = { ...base, HYDRADB_API_KEY: creds.apiKey, HYDRADB_BASE_URL: creds.baseUrl };
  if (creds.database) env.HYDRADB_DATABASE = creds.database;
  if (creds.collection) env.HYDRADB_COLLECTION = creds.collection;
  return env;
}
