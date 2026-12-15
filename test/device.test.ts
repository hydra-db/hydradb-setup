import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { run, VERSION } from "../src/cli";
import { readLogin } from "../src/config";
import { hasLocalBrowser, login, type LoginOptions } from "../src/login";
import { FakeRunner } from "../src/runner";
import { fakeFetch, KEY, sandbox } from "./helpers";

type Answer = { status: number; body: unknown };
const PENDING: Answer = { status: 400, body: { error: "authorization_pending" } };
const APPROVED: Answer = { status: 200, body: { access_token: "a", hydradb_api_key: KEY, workspace_id: "ws1", database: "my-first-db" } };

/** A dashboard with code sign-in: each poll takes the next answer, then the last one repeats. */
function dashboard(answers: Answer[]) {
  let n = 0;
  return fakeFetch({
    "POST /api/oauth/device": () => ({
      status: 200,
      body: { device_code: `dev-${n}`, user_code: "BCDF-1234", verification_uri_complete: "https://d.example/device?user_code=BCDF-1234", expires_in: 600, interval: 5 },
    }),
    "POST /api/oauth/token": () => answers[Math.min(n++, answers.length - 1)]!,
  });
}
const starts = (ff: ReturnType<typeof fakeFetch>) => ff.calls.filter((c) => c.url.pathname === "/api/oauth/device").length;

function setup(t: { after(fn: () => void): void }, answers: Answer[], over: Partial<LoginOptions> = {}) {
  const s = sandbox();
  t.after(s.cleanup);
  const ff = dashboard(answers);
  const logs: string[] = [];
  const opts: LoginOptions = {
    env: s.env, fetchFn: ff.fn, runner: new FakeRunner([]), log: (l) => logs.push(l), dashboardFlag: "https://d.example",
    noBrowser: true, timeoutMs: 60_000, sleep: async () => {}, ...over,
  };
  return { s, ff, logs, opts, pending: path.join(s.env.HYDRADB_CONFIG_DIR!, "pending-login.json") };
}

test("an agent's first login shows the link and code and ends; the second waits for that same request", async (t) => {
  const { s, ff, logs, opts, pending } = setup(t, [PENDING, PENDING, APPROVED]);
  await assert.rejects(login(opts), { name: "LoginPending" });
  assert.match(logs.join("\n"), /https:\/\/d\.example\/device\?user_code=BCDF-1234/);
  assert.match(logs.join("\n"), /BCDF-1234/);
  if (process.platform !== "win32") assert.equal(fs.statSync(pending).mode & 0o777, 0o600);
  const cfg = await login(opts);
  assert.equal(cfg.api_key, KEY);
  assert.equal(starts(ff), 1, "no second code while the first can still be approved");
  assert.equal(readLogin(s.env)?.database, "my-first-db");
  assert.ok(!fs.existsSync(pending), "cleared once signed in");
  assert.ok(!logs.join("\n").includes(KEY), "key never logged");
});

test("a person at a terminal gets the link and the wait in one run", async (t) => {
  const { opts } = setup(t, [PENDING, { status: 429, body: {} }, { status: 502, body: {} }, APPROVED], { interactive: true });
  assert.equal((await login(opts)).api_key, KEY);
});

test("a run that ends without an answer keeps the request; a different database asks again", async (t) => {
  const { ff, opts } = setup(t, [PENDING], { timeoutMs: 1 });
  await assert.rejects(login(opts), { name: "LoginPending" });
  await assert.rejects(login(opts), { name: "LoginPending" });
  assert.equal(starts(ff), 1);
  await assert.rejects(login({ ...opts, database: "other" }), { name: "LoginPending" });
  assert.equal(starts(ff), 2);
});

for (const [error, message] of [["access_denied", /declined/], ["expired_token", /expired/]] as const) {
  test(`${error} ends the wait, and the next login starts over`, async (t) => {
    const { ff, opts, pending } = setup(t, [{ status: 400, body: { error } }]);
    await assert.rejects(login(opts), { name: "LoginPending" });
    await assert.rejects(login(opts), message);
    assert.ok(!fs.existsSync(pending));
    await assert.rejects(login(opts), { name: "LoginPending" });
    assert.equal(starts(ff), 2);
  });
}

test("two runs waiting at once: the one that comes second uses the sign-in the first saved", async (t) => {
  const { opts } = setup(t, [APPROVED, { status: 400, body: { error: "invalid_grant" } }]);
  await assert.rejects(login(opts), { name: "LoginPending" });
  const [a, b] = await Promise.all([login(opts), login(opts)]);
  assert.deepEqual([a.api_key, b.api_key], [KEY, KEY]);
});

const DESKTOP = { DISPLAY: ":0" };
const openingRunner = () => new FakeRunner(["xdg-open", "open", "rundll32"]);

test("on a computer with a browser the popup still opens and its approval comes straight back", async (t) => {
  const { opts, logs, pending, s } = setup(t, [PENDING]);
  const ff = fakeFetch({
    "POST /api/oauth/device": () => ({ status: 200, body: { device_code: "d", user_code: "BCDF-1234", verification_uri_complete: "https://d.example/device?user_code=BCDF-1234", expires_in: 600, interval: 5 } }),
    "POST /api/oauth/token": (_u, init) => (String(init?.body).includes("authorization_code") ? APPROVED : PENDING),
  });
  const cfg = await login({
    ...opts, fetchFn: ff.fn, env: { ...s.env, ...DESKTOP }, noBrowser: false, runner: openingRunner(), sleep: () => new Promise((r) => setTimeout(r, 5)),
    onUrl: (url) => {
      const q = new URL(url).searchParams;
      http.get(`${q.get("redirect_uri")}?code=c&state=${q.get("state")}`, (r) => r.resume());
    },
  });
  assert.equal(cfg.api_key, KEY);
  assert.match(logs[0]!, /Opened your browser/);
  assert.ok(!fs.existsSync(pending));
});

test("on a computer where no window appeared, the link works too, in the same run", async (t) => {
  const { opts, s } = setup(t, [PENDING, APPROVED], { noBrowser: false, runner: openingRunner() });
  assert.equal((await login({ ...opts, env: { ...s.env, ...DESKTOP } })).api_key, KEY);
});

test("a dashboard without code sign-in still gets the browser link", async (t) => {
  const { opts, logs } = setup(t, [PENDING], { fetchFn: fakeFetch({}).fn, timeoutMs: 50 });
  await assert.rejects(login(opts), /Timed out/);
  assert.match(logs.join("\n"), /\/oauth\/authorize\?/);
});

test("a browser here is only the user's own off SSH and, on Linux, with a display", () => {
  assert.equal(hasLocalBrowser({}, "darwin"), true);
  assert.equal(hasLocalBrowser({ SSH_CONNECTION: "x" }, "darwin"), false);
  assert.equal(hasLocalBrowser({}, "linux"), false);
  assert.equal(hasLocalBrowser(DESKTOP, "linux"), true);
  assert.equal(hasLocalBrowser({ WSL_DISTRO_NAME: "Ubuntu" }, "linux"), true);
});

test("the command says what to do next and exits 2, so `login && init` stops", async (t) => {
  const { s, ff } = setup(t, [PENDING]);
  const out: string[] = [];
  const io = { env: s.env, cwd: s.dir, out: (x: string) => void out.push(x), err: () => {}, runner: new FakeRunner([]), fetchFn: ff.fn, isTTY: false };
  assert.equal(await run(["login", "--json", "--no-browser", "--dashboard-url", "https://d.example"], io), 2);
  const r = JSON.parse(out.join(""));
  assert.deepEqual([r.ok, r.pending, r.code, r.link], [false, true, "BCDF-1234", "https://d.example/device?user_code=BCDF-1234"]);
  assert.match(r.next, /same login command again/);
  assert.ok(!out.join("").includes("dev-0"), "the secret half is not printed");
});

test("--version is the package's version", () => {
  assert.equal(VERSION, JSON.parse(fs.readFileSync("package.json", "utf8")).version);
});
