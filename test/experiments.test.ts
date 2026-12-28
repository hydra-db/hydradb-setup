import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { run } from "../src/cli";
import { loadExperiments, setAnalyticsFetch, FUNNEL_EVENTS } from "../src/analytics";
import { MCP_SIGNUP_URL } from "../src/experiments";
import { FakeRunner } from "../src/runner";
import { sandbox, fakeFetch } from "./helpers";

const TKEY = "hdb_live_TEMP0001.tempsecrettempsecret1111";
const LINK = "https://dashboard.hydradb.com/claim#link-one";
const DAY = 24 * 60 * 60_000;
const inDays = (d: number) => new Date(Date.now() + d * DAY).toISOString();
const start = ["init", "-y", "--agent", "codex", "--database", "support-bot", "--claimable", "--email", "sam@acme.com"];

type Flags = { claim?: string | false; door?: string | false; fail?: boolean; hang?: boolean };
type Event = { event: string; distinct_id?: string; properties: Record<string, unknown> };

function posthog(flags: Flags, events: Event[]) {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    if (flags.hang) {
      await new Promise((_, reject) => {
        const t = setTimeout(() => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" })), 5);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    }
    if (flags.fail) throw new Error("offline");
    const u = new URL(url);
    if (u.pathname === "/decide" || u.pathname.startsWith("/decide")) {
      const featureFlags: Record<string, unknown> = {};
      if (flags.claim !== undefined) featureFlags["exp-agent-claim-flow"] = flags.claim;
      if (flags.door !== undefined) featureFlags["exp-signup-door"] = flags.door;
      return new Response(JSON.stringify({ featureFlags }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.pathname === "/batch" || u.pathname === "/batch/") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { batch?: Event[] };
      for (const e of body.batch ?? []) events.push(e);
      return new Response("1", { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
}

function hydra() {
  return fakeFetch({
    "POST /databases/claimable": (_u, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.database === "?") return { status: 400, body: { error: { code: "BAD_REQUEST" } } };
      return {
        status: 201,
        body: {
          database: body.database ?? "my-first-db",
          api_key: TKEY,
          api_key_id: "x",
          workspace_id: "tmp1",
          claim_url: LINK,
          expires_at: inDays(30),
          claim_email: typeof body.email === "string" ? body.email : undefined,
          emailed: typeof body.email === "string",
        },
      };
    },
    "GET /databases/claimable": () => ({ status: 200, body: { status: "live", database: "support-bot", expires_at: inDays(30), documents: 0, memories: 0 } }),
    "POST /databases/claimable/link": () => ({ status: 200, body: { database: "support-bot", claim_url: `${LINK}-new`, expires_at: inDays(30) } }),
    "GET /databases/status": () => ({ status: 200, body: { data: { infra: { ready_for_ingestion: true } } } }),
    "GET /databases": () => ({ status: 200, body: { data: {} } }),
    "POST /context/ingest": () => ({ status: 200, body: { data: { results: [{ id: "hydradb_setup_check" }] } } }),
    "GET /context/status": () => ({ status: 200, body: { data: { statuses: [{ indexing_status: "completed" }] } } }),
    "POST /query": () => ({ status: 200, body: { data: { chunks: [{ text: "x" }] } } }),
  });
}

async function cli(s: ReturnType<typeof sandbox>, argv: string[], fetchFn: ReturnType<typeof hydra>["fn"], answers?: (string | undefined)[]) {
  const out: string[] = [];
  const err: string[] = [];
  const left = [...(answers ?? [])];
  const code = await run(argv, {
    env: s.env, cwd: s.dir, out: (x) => out.push(x), err: (x) => err.push(x), runner: new FakeRunner(), fetchFn,
    isTTY: !!answers, prompt: async () => left.shift(),
  });
  return { code, out: out.join(""), err: err.join(""), all: out.join("") + err.join("") };
}

function enable(s: ReturnType<typeof sandbox>, flags: Flags, events: Event[]) {
  delete s.env.HYDRADB_TELEMETRY;
  setAnalyticsFetch(posthog(flags, events));
}

function assertNoSecrets(events: Event[]) {
  for (const e of events) {
    const text = JSON.stringify(e);
    assert.ok(!text.includes(TKEY), e.event);
    assert.ok(!text.includes("claim#"), e.event);
    assert.ok(!text.includes("support-bot"), e.event);
    assert.ok(!text.includes("sam@acme.com"), e.event);
    assert.equal(typeof e.properties["$feature/exp-agent-claim-flow"], "string", e.event);
  }
}

test.afterEach(() => setAnalyticsFetch(undefined));

test("missing, unreachable, timeout, and control keep today's claimable setup", async (t) => {
  for (const flags of [{}, { claim: "control", door: "control" }, { fail: true }, { hang: true }, { claim: false, door: false }, { claim: "not-a-variant", door: "free-to-signup" }] as Flags[]) {
    const s = sandbox(); t.after(s.cleanup);
    const events: Event[] = [];
    enable(s, flags, events);
    const r = await cli(s, [...start, "--json"], hydra().fn);
    assert.equal(r.code, 0, r.all);
    const obj = JSON.parse(r.out);
    assert.equal(obj.claimable.claim_url, LINK);
    assert.match(obj.claimable.tell_user.join("\n"), /claim#link-one/);
  }
});

test("an agent without --email is asked for the person's address, and nothing is made", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  enable(s, { claim: "email-first" }, []);
  const ff = hydra();
  const r = await cli(s, ["init", "-y", "--agent", "codex", "--database", "support-bot", "--claimable", "--json"], ff.fn);
  assert.equal(r.code, 2, r.all);
  const obj = JSON.parse(r.out);
  assert.equal(obj.needs, "email");
  assert.ok(!fs.existsSync(path.join(s.dir, ".env.local")));
});

test("email-first records that an email was entered, without sending the address", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const events: Event[] = [];
  enable(s, { claim: "email-first" }, events);
  const r = await cli(s, start, hydra().fn);
  assert.equal(r.code, 0, r.all);
  const entered = events.filter((e) => e.event === FUNNEL_EVENTS.claimEmailEntered);
  assert.equal(entered.length, 1);
  assert.equal(entered[0]!.properties.entered, true);
  assert.equal(entered[0]!.properties["$feature/exp-agent-claim-flow"], "email-first");
  assertNoSecrets(events);
});

test("claim-after-first-query hides the link until doctor stores and recalls, then prompts and claim regenerates", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const events: Event[] = [];
  enable(s, { claim: "claim-after-first-query" }, events);
  const ff = hydra();
  const made = await cli(s, [...start, "--json"], ff.fn);
  assert.equal(made.code, 0, made.all);
  const obj = JSON.parse(made.out);
  assert.equal(obj.claimable.claim_url, undefined);
  assert.doesNotMatch(made.all, /claim#link-one/);
  assert.match(made.all, /first successful query/);
  const st = await cli(s, ["status"], ff.fn);
  assert.doesNotMatch(st.all, /claim#link-one/);
  const doc = await cli(s, ["doctor"], ff.fn);
  assert.equal(doc.code, 0, doc.all);
  assert.match(doc.out, /Claim it to keep it/);
  assert.match(doc.out, /claim#link-one/);
  const again = await cli(s, ["status"], ff.fn);
  assert.match(again.all, /claim#link-one/);
  const link = await cli(s, ["claim", "--json"], ff.fn);
  assert.equal(JSON.parse(link.out).claim_url, `${LINK}-new`);
  const names = events.map((e) => e.event);
  assert.ok(names.includes(FUNNEL_EVENTS.agentConnected), names.join());
  assert.ok(names.includes(FUNNEL_EVENTS.contextStored), names.join());
  assert.ok(names.includes(FUNNEL_EVENTS.firstQuery), names.join());
  const prompt = events.find((e) => e.event === FUNNEL_EVENTS.claimPromptShown && e.properties.placement === "after_first_query");
  assert.ok(prompt, names.join());
  assertNoSecrets(events.filter((e) => e.event !== "$feature_flag_called"));
});

test("mcp-requires-signup: no claimable database; setup asks for an account and records the sign-up URL", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const events: Event[] = [];
  enable(s, { door: "mcp-requires-signup" }, events);
  const ff = hydra();
  const asked = await cli(s, ["init", "-y", "--agent", "codex", "--database", "support-bot", "--json"], ff.fn);
  assert.equal(asked.code, 1, asked.all);
  assert.match(JSON.parse(asked.out).error, /sign-up\?source=mcp_setup/);
  assert.equal(ff.calls.filter((c) => c.method === "POST" && c.url.pathname === "/databases/claimable").length, 0);
  const refused = await cli(s, start, ff.fn);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /does not make a claimable database/);
  assert.ok(!fs.existsSync(path.join(s.dir, ".env.local")));
  const signup = events.filter((e) => e.event === FUNNEL_EVENTS.signupRequired);
  assert.ok(signup.length >= 1);
  assert.equal(signup[0]!.properties.signup_url, MCP_SIGNUP_URL);
  assert.equal(signup[0]!.properties["$feature/exp-signup-door"], "mcp-requires-signup");
  assertNoSecrets(events);
});

test("signup-door variants other than mcp-requires-signup stay on today's path", async (t) => {
  for (const door of ["free-to-signup", "try-without-account", "control"]) {
    const s = sandbox(); t.after(s.cleanup);
    enable(s, { door }, []);
    const r = await cli(s, ["init", "-y", "--agent", "codex", "--database", "support-bot", "--json"], hydra().fn);
    assert.equal(r.code, 2, door);
    assert.equal(JSON.parse(r.out).choose, true);
  }
});

test("funnel events fire on the control path too, with the variant attached", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const events: Event[] = [];
  enable(s, { claim: "control", door: "control" }, events);
  const ff = hydra();
  assert.equal((await cli(s, start, ff.fn)).code, 0);
  assert.equal((await cli(s, ["doctor"], ff.fn)).code, 0);
  const funnel = events.filter((e) => e.event.startsWith("claimable_"));
  assert.deepEqual(funnel.map((e) => e.event), [FUNNEL_EVENTS.agentConnected, FUNNEL_EVENTS.contextStored, FUNNEL_EVENTS.firstQuery]);
  assert.equal(funnel[0]!.properties.agent, "codex");
  assert.equal(funnel[0]!.properties.exp_signup_door, "control");
  const prompt = events.find((e) => e.event === FUNNEL_EVENTS.claimPromptShown);
  assert.equal(prompt?.properties.placement, "setup_output");
  assertNoSecrets(events);
});

test("$feature_flag_called is sent once per run per flag with the decide distinct_id", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const events: Event[] = [];
  enable(s, { claim: "email-first", door: "mcp-requires-signup" }, events);
  const exp = await loadExperiments(s.env);
  await loadExperiments(s.env);
  const called = events.filter((e) => e.event === "$feature_flag_called");
  assert.equal(called.length, 2);
  assert.deepEqual(called.map((e) => e.properties.$feature_flag).sort(), ["exp-agent-claim-flow", "exp-signup-door"]);
  assert.equal(called.find((e) => e.properties.$feature_flag === "exp-agent-claim-flow")!.properties.$feature_flag_response, "email-first");
  assert.equal(called.find((e) => e.properties.$feature_flag === "exp-signup-door")!.properties.$feature_flag_response, "mcp-requires-signup");
  assert.ok(called.every((e) => e.distinct_id === exp.distinctId));
});

test("telemetry opt-out sends no events", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const events: Event[] = [];
  setAnalyticsFetch(posthog({ claim: "control", door: "control" }, events));
  s.env.HYDRADB_TELEMETRY = "0";
  assert.equal((await cli(s, start, hydra().fn)).code, 0);
  assert.equal(events.length, 0);
});

test("loadExperiments maps unknown values to control", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  enable(s, { claim: "email-first", door: "mcp-requires-signup" }, []);
  const exp = await loadExperiments(s.env);
  assert.equal(exp.claimFlow, "email-first");
  assert.equal(exp.signupDoor, "mcp-requires-signup");
});
