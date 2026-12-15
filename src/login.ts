/**
 * `hydradb login`: OAuth 2.1 authorization code + PKCE (S256) against the
 * dashboard, with a one-shot callback server on 127.0.0.1 (RFC 8252).
 *
 * The dashboard's built-in "HydraDB setup" client (client_id `hydradb-cli`)
 * answers the code exchange with the usual token fields plus, once, a normal
 * workspace API key (`hydradb_api_key`) minted when the user approved. That
 * key is what this tool stores; the OAuth tokens themselves are not kept.
 */
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import type { AddressInfo } from "node:net";
import { baseUrl, dashboardUrl, readLogin, sameOrigin, sanitizeDeviceName, saveNewLogin, type Env, type LoginConfig } from "./config";
import { HydraApi, type FetchFn } from "./api";
import type { Runner } from "./runner";

export const CLIENT_ID = "hydradb-cli";
export const CALLBACK_PATH = "/callback";

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("base64url"); // 43 chars
  const challenge = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge };
}

export function buildAuthorizeUrl(p: {
  dashboard: string;
  redirectUri: string;
  challenge: string;
  state: string;
  resource: string;
  deviceName: string;
  workspaceId?: string;
  database?: string;
}): string {
  const u = new URL(`${p.dashboard}/oauth/authorize`);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", CLIENT_ID);
  u.searchParams.set("redirect_uri", p.redirectUri);
  u.searchParams.set("code_challenge", p.challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("scope", "hydradb");
  u.searchParams.set("resource", p.resource);
  u.searchParams.set("state", p.state);
  u.searchParams.set("device_name", p.deviceName);
  if (p.workspaceId) u.searchParams.set("workspace_id", p.workspaceId);
  if (p.database) u.searchParams.set("database", p.database);
  return u.toString();
}

export type CallbackResult = { code: string } | { error: string; description?: string };

export type Loopback = {
  port: number;
  redirectUri: string;
  /** Resolves with the first callback whose state matches; rejects on timeout. */
  result: Promise<CallbackResult>;
  close(): void;
};

const PAGE_STYLE =
  "body{background:#111;color:#eee;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}" +
  ".c{max-width:520px;border:1px solid #2a2a2a;border-radius:12px;padding:28px;background:#181818}h1{font-size:24px;font-weight:500;margin:0 0 10px}p{color:#aaa;line-height:1.5}";

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>${PAGE_STYLE}</style></head><body><div class="c"><h1>${title}</h1><p>${body}</p><p style="font-size:13px;color:#777">You can close this window.</p></div></body></html>`;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/**
 * Listen on 127.0.0.1. Tries `startPort` and the next few ports when one is
 * taken; port 0 means "any free port". Only GET /callback with the expected
 * state completes the flow; anything else is answered and ignored, so a
 * stray request can't end the login.
 */
export async function startLoopback(opts: { state: string; timeoutMs: number; startPort?: number; attempts?: number }): Promise<Loopback> {
  let settle!: (r: CallbackResult) => void;
  let fail!: (e: Error) => void;
  const result = new Promise<CallbackResult>((res, rej) => {
    settle = res;
    fail = rej;
  });
  let done = false;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method !== "GET" || url.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      return;
    }
    if (url.searchParams.get("state") !== opts.state) {
      res.writeHead(400, { "Content-Type": "text/html" }).end(page("Sign-in link did not match", "This window doesn't belong to the sign-in your terminal is waiting for. Run the login again."));
      return;
    }
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    if (done) {
      res.writeHead(409, { "Content-Type": "text/html" }).end(page("Already signed in", "Head back to your terminal."));
      return;
    }
    done = true;
    if (error || !code) {
      const desc = url.searchParams.get("error_description") || undefined;
      res.writeHead(400, { "Content-Type": "text/html" }).end(page("Sign-in didn't finish", escapeHtml(desc || error || "No authorization code was returned.") + " Head back to your terminal."));
      settle({ error: error || "invalid_request", description: desc });
    } else {
      res.writeHead(200, { "Content-Type": "text/html" }).end(page("You're signed in to HydraDB", "Head back to your terminal. Your agent will carry on and link this folder."));
      settle({ code });
    }
  });
  const attempts = opts.attempts ?? 10;
  let port = opts.startPort ?? 0;
  for (let i = 0; i < attempts; i++) {
    try {
      await new Promise<void>((res, rej) => {
        server.once("error", rej);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", rej);
          res();
        });
      });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE" || i === attempts - 1 || port === 0) throw err;
      port += 1;
    }
  }
  const actual = (server.address() as AddressInfo).port;
  const timer = setTimeout(() => {
    if (!done) {
      done = true;
      fail(new Error(`Timed out after ${Math.round(opts.timeoutMs / 1000)} s waiting for the browser approval.`));
    }
  }, opts.timeoutMs);
  timer.unref();
  const close = () => {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections?.();
  };
  result.then(close, close);
  return { port: actual, redirectUri: `http://127.0.0.1:${actual}${CALLBACK_PATH}`, result, close };
}

export type TokenResponse = {
  access_token?: string;
  token_type?: string;
  hydradb_api_key?: string;
  workspace_id?: string;
  workspace_name?: string;
  database?: string;
  user_email?: string;
  error?: string;
  error_description?: string;
};

export async function exchangeCode(fetchFn: FetchFn, p: { dashboard: string; code: string; verifier: string; redirectUri: string; resource: string }): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: p.code,
    code_verifier: p.verifier,
    redirect_uri: p.redirectUri,
    client_id: CLIENT_ID,
    resource: p.resource,
  });
  const res = await fetchFn(`${p.dashboard}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: body.toString(),
  });
  let json: TokenResponse = {};
  try {
    json = (await res.json()) as TokenResponse;
  } catch {
    json = {};
  }
  if (!res.ok || json.error) {
    throw new Error(`Sign-in failed at the token step: ${json.error_description || json.error || `HTTP ${res.status}`}`);
  }
  if (!json.hydradb_api_key) {
    throw new Error("Sign-in succeeded but the dashboard returned no API key. The dashboard may not support the HydraDB setup tool yet.");
  }
  return json;
}

/** Open a URL in the default browser. Argument array only: the URL is never parsed by a shell. */
export async function openBrowser(url: string, runner: Runner, platform = process.platform): Promise<boolean> {
  if (platform === "darwin") return (await runner.run("open", [url])).code === 0;
  if (platform === "win32") return (await runner.run("rundll32", ["url.dll,FileProtocolHandler", url])).code === 0;
  if (!(await runner.which("xdg-open"))) return false;
  return (await runner.run("xdg-open", [url])).code === 0;
}

export type LoginOptions = {
  env: Env;
  fetchFn: FetchFn;
  runner: Runner;
  log: (line: string) => void;
  dashboardFlag?: string;
  baseFlag?: string;
  workspaceId?: string;
  database?: string;
  noBrowser?: boolean;
  /** Sign in again even when this computer is already signed in to that server and workspace. */
  force?: boolean;
  timeoutMs?: number;
  startPort?: number;
  /** Hook for tests: called with the authorize URL once the server listens. */
  onUrl?: (url: string) => void;
};

export async function login(o: LoginOptions): Promise<LoginConfig> {
  const dashboard = dashboardUrl(o.env, o.dashboardFlag);
  const resource = baseUrl(o.env, o.baseFlag);
  // One sign-in per computer: reuse it rather than mint another login key.
  const saved = readLogin(o.env);
  // A key the server refuses (revoked) is not reused, and not kept either.
  let refusedKey: string | undefined;
  if (saved && !o.force && sameOrigin(saved.base_url, resource) && (!o.workspaceId || o.workspaceId === saved.workspace_id)) {
    const check = await new HydraApi(saved.base_url, saved.api_key, o.fetchFn).listDatabases();
    if (!check.ok && check.error.status === 401) {
      refusedKey = saved.api_key;
      o.log("Your saved sign-in was revoked; signing in again.");
    } else {
      o.log(`Already signed in${saved.email ? ` as ${saved.email}` : ""}${saved.workspace_name ? ` (${saved.workspace_name})` : ""}. Pass --force to sign in again.`);
      return saved;
    }
  }
  const { verifier, challenge } = pkcePair();
  const state = crypto.randomBytes(16).toString("base64url");
  const lb = await startLoopback({ state, timeoutMs: o.timeoutMs ?? 5 * 60_000, startPort: o.startPort });
  const url = buildAuthorizeUrl({
    dashboard,
    redirectUri: lb.redirectUri,
    challenge,
    state,
    resource,
    deviceName: sanitizeDeviceName(os.hostname()),
    workspaceId: o.workspaceId,
    database: o.database,
  });
  let opened = false;
  if (!o.noBrowser) opened = await openBrowser(url, o.runner).catch(() => false);
  o.log(opened ? "Opened your browser to approve the HydraDB setup tool. If it didn't open, use this link:" : "Open this link in a browser to sign in to HydraDB:");
  o.log(`  ${url}`);
  o.log("Waiting for approval…");
  o.onUrl?.(url);
  let cb: CallbackResult;
  try {
    cb = await lb.result;
  } finally {
    lb.close();
  }
  if ("error" in cb) throw new Error(`Sign-in was not approved: ${cb.description || cb.error}`);
  const tok = await exchangeCode(o.fetchFn, { dashboard, code: cb.code, verifier, redirectUri: lb.redirectUri, resource });
  const cfg: LoginConfig = {
    version: 1,
    api_key: tok.hydradb_api_key!,
    api_key_source: "cli",
    base_url: resource,
    dashboard_url: dashboard,
    workspace_id: tok.workspace_id,
    workspace_name: tok.workspace_name,
    database: tok.database ?? o.database,
    email: tok.user_email,
    created_at: new Date().toISOString(),
  };
  saveNewLogin(o.env, cfg, { dropKey: refusedKey });
  return readLogin(o.env) ?? cfg;
}
