/**
 * Approve from any device (OAuth device authorization, RFC 8628).
 *
 * The browser sign-in in login.ts ends with a redirect to 127.0.0.1, so it only
 * works when the browser runs on this machine. In a cloud agent or over SSH the
 * tool shows a link and a short code instead; the user approves on any device,
 * and the tool asks the dashboard until the answer is there.
 *
 * Many agents only see a command's output once it ends, so a `login` that
 * printed the link and then waited would hide it until too late. The request is
 * therefore kept in ~/.hydradb/pending-login.json (0600) until it is answered or
 * expires, and the next `login` waits for that same request.
 */
import fs from "node:fs";
import path from "node:path";
import type { FetchFn } from "./api";
import { configDir, type Env } from "./config";
import { readText, writeAtomic } from "./fsutil";
import { CLIENT_ID, type TokenResponse } from "./login";

const GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
const REQUEST_TIMEOUT_MS = 15_000;
/** Don't resume a request about to expire: the user could not answer it in time. */
const MIN_LEFT_MS = 60_000;

/** What was asked for: a saved request is only resumed for the same sign-in. */
export type DeviceTarget = { dashboard: string; resource: string; workspaceId?: string; database?: string };

export type DeviceRequest = {
  target: DeviceTarget;
  device_code: string;
  user_code: string;
  /** The approval page with the code filled in. */
  link: string;
  interval_s: number;
  expires_at: number;
};

export class LoginPending extends Error {
  constructor(readonly request: DeviceRequest) {
    super("Waiting for the user to approve.");
    this.name = "LoginPending";
  }
}

const pendingFile = (env: Env) => path.join(configDir(env), "pending-login.json");

const sameTarget = (a: DeviceTarget, b: DeviceTarget) =>
  a.dashboard === b.dashboard && a.resource === b.resource && a.workspaceId === b.workspaceId && a.database === b.database;

export function readPending(env: Env, target: DeviceTarget, now = Date.now()): DeviceRequest | null {
  try {
    const saved = JSON.parse(readText(pendingFile(env)) ?? "null") as DeviceRequest | null;
    if (!saved?.device_code || !saved.target || !sameTarget(saved.target, target)) return null;
    return saved.expires_at - now > MIN_LEFT_MS ? saved : null;
  } catch {
    return null;
  }
}

export function savePending(env: Env, request: DeviceRequest): void {
  fs.mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
  writeAtomic(pendingFile(env), JSON.stringify(request, null, 2) + "\n", 0o600);
}

export function clearPending(env: Env): void {
  fs.rmSync(pendingFile(env), { force: true });
}

async function post(fetchFn: FetchFn, url: string, form: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

/** Null when this dashboard has no such sign-in (an older one) or can't be reached. */
export async function startDevice(fetchFn: FetchFn, target: DeviceTarget, deviceName: string): Promise<DeviceRequest | null> {
  const form: Record<string, string> = { client_id: CLIENT_ID, scope: "hydradb", resource: target.resource, device_name: deviceName };
  if (target.workspaceId) form.workspace_id = target.workspaceId;
  if (target.database) form.database = target.database;
  try {
    const { status, body } = await post(fetchFn, `${target.dashboard}/api/oauth/device`, form);
    const { device_code, user_code, verification_uri_complete: link } = body;
    if (status !== 200 || typeof device_code !== "string" || typeof user_code !== "string" || typeof link !== "string") return null;
    return {
      target,
      device_code,
      user_code,
      link,
      interval_s: Number(body.interval) || 5,
      expires_at: Date.now() + (Number(body.expires_in) || 600) * 1000,
    };
  } catch {
    return null;
  }
}

export type DeviceAnswer = { token: TokenResponse } | { waiting: true } | { used: true };

/**
 * Ask until the user answers, `timeoutMs` passes ("waiting"), or `signal` stops
 * it. "used": the key was already handed out, to another `login` run here.
 */
export async function waitForDevice(
  fetchFn: FetchFn,
  request: DeviceRequest,
  o: { timeoutMs: number; signal?: AbortSignal; sleep?: (ms: number) => Promise<void> },
): Promise<DeviceAnswer> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const until = Date.now() + o.timeoutMs;
  let wait = request.interval_s * 1000;
  while (!o.signal?.aborted) {
    let reply: Awaited<ReturnType<typeof post>> | null = null;
    try {
      reply = await post(fetchFn, `${request.target.dashboard}/api/oauth/token`, {
        grant_type: GRANT_TYPE,
        device_code: request.device_code,
        client_id: CLIENT_ID,
      });
    } catch {
      // A dropped request says nothing about the answer: ask again.
    }
    if (reply) {
      const token = reply.body as TokenResponse;
      if (reply.status === 200 && token.hydradb_api_key) return { token };
      if (token.error === "slow_down" || reply.status === 429) wait += 5000;
      else if (token.error === "invalid_grant") return { used: true };
      else if (token.error === "access_denied") throw new Error("Sign-in was not approved: the request was declined.");
      else if (token.error === "expired_token") throw new Error("The sign-in code expired before it was approved. Run login again for a new one.");
      else if (token.error !== "authorization_pending" && reply.status < 500) {
        throw new Error(`Sign-in failed: ${token.error_description || token.error || `HTTP ${reply.status}`}`);
      }
    }
    if (Date.now() + wait > until) return { waiting: true };
    await sleep(wait);
  }
  return { waiting: true };
}
