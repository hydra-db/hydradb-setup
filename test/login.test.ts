import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { buildAuthorizeUrl, exchangeCode, login, pkcePair, startLoopback, CLIENT_ID } from "../src/login";
import { configFile, readLogin, saveNewLogin, writeLogin } from "../src/config";
import { FakeRunner } from "../src/runner";
import { sandbox, fakeFetch, KEY } from "./helpers";

test("PKCE: verifier is 43 url-safe chars and challenge = b64url(sha256(verifier))", () => {
  const { verifier, challenge } = pkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge, crypto.createHash("sha256").update(verifier).digest("base64url"));
  assert.notEqual(pkcePair().verifier, verifier);
});

test("authorize URL carries every parameter the dashboard checks", () => {
  const u = new URL(buildAuthorizeUrl({ dashboard: "https://d.example", redirectUri: "http://127.0.0.1:5555/callback", challenge: "c".repeat(43), state: "st", resource: "https://api.hydradb.com", deviceName: "box", workspaceId: "ws1", database: "db1" }));
  assert.equal(u.origin + u.pathname, "https://d.example/oauth/authorize");
  const q = Object.fromEntries(u.searchParams);
  assert.deepEqual(q, {
    response_type: "code", client_id: CLIENT_ID, redirect_uri: "http://127.0.0.1:5555/callback", code_challenge: "c".repeat(43),
    code_challenge_method: "S256", scope: "hydradb", resource: "https://api.hydradb.com", state: "st", device_name: "box", workspace_id: "ws1", database: "db1",
  });
});

function get(url: string): Promise<{ status: number; body: string }> {
  return new Promise((res, rej) => http.get(url, (r) => { let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => res({ status: r.statusCode ?? 0, body: b })); }).on("error", rej));
}

test("loopback: ignores wrong paths and wrong state, resolves on the right callback", async () => {
  const lb = await startLoopback({ state: "good", timeoutMs: 5000 });
  assert.match(lb.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  assert.equal((await get(`http://127.0.0.1:${lb.port}/other`)).status, 404);
  assert.equal((await get(`${lb.redirectUri}?code=x&state=evil`)).status, 400);
  const ok = await get(`${lb.redirectUri}?code=the-code&state=good`);
  assert.equal(ok.status, 200);
  assert.match(ok.body, /You're signed in to HydraDB/);
  assert.deepEqual(await lb.result, { code: "the-code" });
});

test("loopback: an error from the consent page is reported, and HTML in it is escaped", async () => {
  const lb = await startLoopback({ state: "s", timeoutMs: 5000 });
  const r = await get(`${lb.redirectUri}?error=access_denied&error_description=${encodeURIComponent("<b>no</b>")}&state=s`);
  assert.doesNotMatch(r.body, /<b>no<\/b>/);
  assert.deepEqual(await lb.result, { error: "access_denied", description: "<b>no</b>" });
});

test("loopback: times out", async () => {
  const lb = await startLoopback({ state: "s", timeoutMs: 50 });
  await assert.rejects(lb.result, /Timed out/);
});

test("loopback: a taken port moves to the next one", async (t) => {
  const blocker = http.createServer();
  await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
  t.after(() => blocker.close());
  const taken = (blocker.address() as { port: number }).port;
  const lb = await startLoopback({ state: "s", timeoutMs: 1000, startPort: taken });
  t.after(() => lb.close());
  assert.equal(lb.port, taken + 1);
  lb.result.catch(() => undefined);
});

test("token exchange: form-encoded, refuses a response without a key", async () => {
  let seen = "";
  const ok = fakeFetch({ "POST /api/oauth/token": (_u, init) => { seen = String(init?.body); return { status: 200, body: { access_token: "a", hydradb_api_key: KEY, workspace_id: "ws1" } }; } });
  const tok = await exchangeCode(ok.fn, { dashboard: "https://d.example", code: "c", verifier: "v", redirectUri: "http://127.0.0.1:1/callback", resource: "https://api.hydradb.com" });
  assert.equal(tok.hydradb_api_key, KEY);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(seen)), { grant_type: "authorization_code", code: "c", code_verifier: "v", redirect_uri: "http://127.0.0.1:1/callback", client_id: CLIENT_ID, resource: "https://api.hydradb.com" });
  const nokey = fakeFetch({ "POST /api/oauth/token": () => ({ status: 200, body: { access_token: "a" } }) });
  await assert.rejects(exchangeCode(nokey.fn, { dashboard: "https://d.example", code: "c", verifier: "v", redirectUri: "r", resource: "x" }), /no API key/);
  const bad = fakeFetch({ "POST /api/oauth/token": () => ({ status: 400, body: { error: "invalid_grant", error_description: "PKCE verification failed." } }) });
  await assert.rejects(exchangeCode(bad.fn, { dashboard: "https://d.example", code: "c", verifier: "v", redirectUri: "r", resource: "x" }), /PKCE verification failed/);
});

test("login end to end: prints the URL, receives the code, verifies PKCE at the fake token endpoint, saves 0600 config", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  let challenge = "";
  const ff = fakeFetch({
    "POST /api/oauth/token": (_u, init) => {
      const b = new URLSearchParams(String(init?.body));
      const ok = crypto.createHash("sha256").update(b.get("code_verifier")!).digest("base64url") === challenge && b.get("code") === "code-123";
      return ok ? { status: 200, body: { access_token: "a", hydradb_api_key: KEY, workspace_id: "ws1", workspace_name: "W", database: "db1", user_email: "a@b.c" } } : { status: 400, body: { error: "invalid_grant" } };
    },
  });
  const logs: string[] = [];
  const cfg = await login({
    env: s.env, fetchFn: ff.fn, runner: new FakeRunner([]), log: (l) => logs.push(l), dashboardFlag: "https://d.example", noBrowser: true, timeoutMs: 5000,
    onUrl: (url) => {
      const u = new URL(url);
      challenge = u.searchParams.get("code_challenge")!;
      void get(`${u.searchParams.get("redirect_uri")}?code=code-123&state=${u.searchParams.get("state")}`);
    },
  });
  assert.equal(cfg.api_key, KEY);
  assert.ok(logs.some((l) => l.includes("https://d.example/oauth/authorize?")), "URL printed");
  assert.ok(!logs.join("\n").includes(KEY), "key never logged");
  const saved = readLogin(s.env)!;
  assert.deepEqual([saved.workspace_id, saved.database, saved.email, saved.api_key_source], ["ws1", "db1", "a@b.c", "cli"]);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(configFile(s.env)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(s.env.HYDRADB_CONFIG_DIR!).mode & 0o777, 0o700);
  }
});

test("login reuses a saved sign-in for the same server and workspace; --force or another workspace signs in again", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  writeLogin(s.env, { version: 1, api_key: KEY, api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://d.example", workspace_id: "ws1", created_at: "x", project_keys: [{ api_key_id: "hdb_live_A1", label: "app", folder: "/a", created_at: "x" }] });
  let urls = 0;
  const logs: string[] = [];
  const cfg = await login({ env: s.env, fetchFn: fakeFetch({}).fn, runner: new FakeRunner([]), log: (l) => logs.push(l), noBrowser: true, timeoutMs: 200, workspaceId: "ws1", onUrl: () => urls++ });
  assert.equal(cfg.api_key, KEY);
  assert.equal(urls, 0, "no browser round trip");
  assert.match(logs.join("\n"), /Already signed in/);
  await assert.rejects(login({ env: s.env, fetchFn: fakeFetch({}).fn, runner: new FakeRunner([]), log: () => {}, noBrowser: true, timeoutMs: 200, workspaceId: "ws2", onUrl: () => urls++ }));
  assert.equal(urls, 1, "another workspace starts a real sign-in");
  await assert.rejects(login({ env: s.env, fetchFn: fakeFetch({}).fn, runner: new FakeRunner([]), log: () => {}, noBrowser: true, timeoutMs: 200, force: true, onUrl: () => urls++ }));
  assert.equal(urls, 2, "--force starts a real sign-in");
});

test("a new sign-in keeps the earlier one (its key and folder-key records) for logout --revoke", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  writeLogin(s.env, { version: 1, api_key: KEY, api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://d", created_at: "x", project_keys: [{ api_key_id: "hdb_live_A1", label: "app", folder: "/a", created_at: "x" }] });
  saveNewLogin(s.env, { version: 1, api_key: "hdb_live_N.x", api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://d", created_at: "y" });
  const lg = readLogin(s.env)!;
  assert.equal(lg.api_key, "hdb_live_N.x");
  assert.equal(lg.previous?.[0]?.api_key, KEY);
  assert.deepEqual(lg.previous?.[0]?.project_keys?.map((k) => k.api_key_id), ["hdb_live_A1"]);
});

test("login checks a saved sign-in before reusing it: a revoked key (401) starts a real sign-in", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  writeLogin(s.env, { version: 1, api_key: KEY, api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://d.example", workspace_id: "ws1", created_at: "x" });
  let urls = 0;
  const revoked = fakeFetch({ "GET /databases": () => ({ status: 401, body: { error: { code: "UNAUTHORIZED" } } }) });
  await assert.rejects(login({ env: s.env, fetchFn: revoked.fn, runner: new FakeRunner([]), log: () => {}, noBrowser: true, timeoutMs: 200, onUrl: () => urls++ }));
  assert.equal(urls, 1, "a revoked key is not reported as signed in");
  assert.equal(revoked.calls[0]?.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(revoked.calls[0]?.url.origin, "https://api.hydradb.com");
  const fine = fakeFetch({ "GET /databases": () => ({ status: 200, body: { data: [] } }) });
  const cfg = await login({ env: s.env, fetchFn: fine.fn, runner: new FakeRunner([]), log: () => {}, noBrowser: true, timeoutMs: 200, onUrl: () => urls++ });
  assert.equal(cfg.api_key, KEY);
  assert.equal(urls, 1, "a valid key is reused");
});

test("a sign-in whose key was revoked is not kept for logout --revoke (it can't revoke anything any more)", (t) => {
  const s = sandbox(); t.after(s.cleanup);
  writeLogin(s.env, { version: 1, api_key: KEY, api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://d", created_at: "x" });
  saveNewLogin(s.env, { version: 1, api_key: "hdb_live_N.x", api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://d", created_at: "y" }, { dropKey: KEY });
  assert.equal(readLogin(s.env)!.previous, undefined);
});
