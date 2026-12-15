/**
 * Entry point: `npx hydradb <login|init|doctor|status|mcp|logout>`.
 *
 * Output goes to stdout (human text, or JSON with --json). Progress and the
 * sign-in link go to stderr, so `--json` stdout stays parseable for agents.
 * No command ever prints an API key.
 */
import path from "node:path";
import { deleteLogin, homeDir, maskKey, readLogin, configFile, type Env } from "./config";
import { display } from "./fsutil";
import { login } from "./login";
import { formatInit, InitError, runInit } from "./init";
import { formatDoctor, runDoctor } from "./doctor";
import { runMcp } from "./mcp";
import { resolveCreds } from "./creds";
import { detectTooling, AGENT_IDS } from "./agents";
import { readLink } from "./project";
import { RealRunner, type Runner } from "./runner";
import type { FetchFn } from "./api";

export const VERSION = "0.1.0";

type Flags = Record<string, string | boolean>;

const BOOLEAN = new Set(["json", "yes", "help", "version", "force", "key-from-env", "no-sdk", "no-browser"]);
const SHORT: Record<string, string> = { y: "yes", h: "help", v: "version" };

export function parseArgs(argv: string[]): { cmd?: string; flags: Flags; rest: string[] } {
  const flags: Flags = {};
  const rest: string[] = [];
  let cmd: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (BOOLEAN.has(k)) flags[k] = v === undefined ? true : v !== "false";
      else if (v !== undefined) flags[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1]!.startsWith("-")) flags[k] = argv[++i]!;
      else flags[k] = true;
    } else if (a.startsWith("-") && a.length > 1) {
      for (const ch of a.slice(1)) flags[SHORT[ch] ?? ch] = true;
    } else if (!cmd) cmd = a;
    else rest.push(a);
  }
  return { cmd, flags, rest };
}

const HELP = `hydradb ${VERSION}: set up HydraDB in this project and in your coding agent

Usage: npx -y hydradb@latest <command> [options]

Commands:
  login     Sign in through your browser; saves the CLI login to ~/.hydradb/config.json
  init      Link this folder to a database, write the key to .env.local, install the SDK
            and HydraDB for your agent (--agent ${AGENT_IDS.join("|")})
  doctor    Check the key and database, and store then recall a first memory
  status    Show what's linked here and who is signed in
  mcp       Start the HydraDB MCP server with this folder's key (used by agent configs)
  logout    Remove the CLI login from this computer

Options:
  --agent <id>          init: which agent to set up
  --workspace <id>      login/init: workspace from the dashboard prompt
  --database <name>     login/init: database from the dashboard prompt
  --collection <name>   init: default collection
  --goal <goal>         init: agent|knowledge|coding|explore (coding skips the SDK)
  --key-from-env        init: cloud agents; use HYDRADB_API_KEY from the environment, write no key
  --no-sdk              init: don't install the SDK
  --dir <path>          init/doctor/status: project folder (default: current folder)
  --force               init: allow $HOME, replace existing values
  --no-browser          login: only print the sign-in link
  --timeout <seconds>   login: how long to wait for approval (default 300)
  --dashboard-url <u>   override https://dashboard.hydradb.com
  --base-url <u>        override https://api.hydradb.com
  -y, --yes             never prompt
  --json                machine-readable output
`;

export type Io = {
  env: Env;
  cwd: string;
  out: (s: string) => void;
  err: (s: string) => void;
  runner: Runner;
  fetchFn: FetchFn;
  isTTY: boolean;
};

const str = (v: string | boolean | undefined) => (typeof v === "string" ? v : undefined);

export async function run(argv: string[], io: Io): Promise<number> {
  const { cmd, flags } = parseArgs(argv);
  const json = flags.json === true;
  const emit = (human: string, obj: unknown) => io.out(json ? JSON.stringify(obj, null, 2) + "\n" : human + "\n");
  const fail = (message: string, code = 1) => {
    if (json) io.out(JSON.stringify({ ok: false, error: message }, null, 2) + "\n");
    else io.err(`hydradb: ${message}\n`);
    return code;
  };
  if (flags.version) {
    io.out(VERSION + "\n");
    return 0;
  }
  if (!cmd || flags.help || cmd === "help") {
    io.out(HELP);
    return cmd || flags.help ? 0 : 1;
  }
  const dir = path.resolve(io.cwd, str(flags.dir) ?? ".");
  const home = homeDir(io.env);
  const timeoutS = Number(str(flags.timeout) ?? 300);
  const doLogin = () =>
    login({
      env: io.env,
      fetchFn: io.fetchFn,
      runner: io.runner,
      log: (l) => io.err(l + "\n"),
      dashboardFlag: str(flags["dashboard-url"]),
      baseFlag: str(flags["base-url"]),
      workspaceId: str(flags.workspace),
      database: str(flags.database),
      noBrowser: flags["no-browser"] === true,
      timeoutMs: (Number.isFinite(timeoutS) && timeoutS > 0 ? timeoutS : 300) * 1000,
    });

  try {
    switch (cmd) {
      case "login": {
        const cfg = await doLogin();
        emit(`Signed in${cfg.email ? ` as ${cfg.email}` : ""}${cfg.workspace_name ? ` (${cfg.workspace_name})` : ""}. Saved to ${display(configFile(io.env), home, dir)} (key not displayed).`, {
          ok: true,
          email: cfg.email,
          workspace_id: cfg.workspace_id,
          workspace_name: cfg.workspace_name,
          database: cfg.database,
          config: display(configFile(io.env), home, dir),
        });
        return 0;
      }
      case "init": {
        const interactive = io.isTTY && !json && flags.yes !== true;
        const r = await runInit({
          dir,
          home,
          env: io.env,
          runner: io.runner,
          fetchFn: io.fetchFn,
          agent: str(flags.agent),
          workspace: str(flags.workspace),
          database: str(flags.database),
          collection: str(flags.collection),
          keyFromEnv: flags["key-from-env"] === true,
          noSdk: flags["no-sdk"] === true,
          goal: str(flags.goal),
          force: flags.force === true,
          baseFlag: str(flags["base-url"]),
          // An agent driving init with -y/--json can't approve a browser it
          // didn't open: it must run `login` itself, where the link is printed.
          loginIfNeeded: interactive ? doLogin : undefined,
        });
        emit(formatInit(r, readLogin(io.env)?.workspace_name), r);
        return 0;
      }
      case "doctor": {
        const r = await runDoctor({ dir, env: io.env, fetchFn: io.fetchFn });
        emit(formatDoctor(r), r);
        return r.ok ? 0 : 1;
      }
      case "status": {
        const c = resolveCreds(dir, io.env);
        const lg = readLogin(io.env);
        const link = readLink(dir);
        const tooling = detectTooling(dir, home);
        const obj = {
          ok: true,
          signed_in: !!lg,
          email: lg?.email,
          workspace_id: link?.workspace_id ?? lg?.workspace_id,
          linked_database: link?.database,
          database: c.database,
          key: maskKey(c.apiKey),
          key_from: c.from.apiKey,
          base_url: c.baseUrl,
          agents: tooling,
        };
        emit(
          [
            `Signed in: ${lg ? `yes${lg.email ? ` (${lg.email})` : ""}` : "no"}`,
            `Folder linked: ${link ? `${link.database}${link.workspace_id ? ` in ${link.workspace_id}` : ""}` : "no (run init)"}`,
            `Key: ${maskKey(c.apiKey)}${c.from.apiKey ? ` from ${c.from.apiKey}` : ""}`,
            `API: ${c.baseUrl}`,
            `Agent tooling found: ${tooling.length ? tooling.join(", ") : "none"}`,
          ].join("\n"),
          obj,
        );
        return 0;
      }
      case "mcp":
        return await runMcp(dir, io.env, io.err);
      case "logout": {
        const removed = deleteLogin(io.env);
        emit(removed ? "Signed out on this computer. Revoke the key under API keys → MCP sessions in the dashboard to end it everywhere." : "Not signed in.", { ok: true, removed });
        return 0;
      }
      default:
        return fail(`unknown command "${cmd}". Run \`npx hydradb --help\`.`);
    }
  } catch (err) {
    const msg = err instanceof InitError ? err.message : (err as Error).message || String(err);
    return fail(msg);
  }
}

export function main(argv: string[]): Promise<number> {
  return run(argv, {
    env: process.env,
    cwd: process.cwd(),
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    runner: new RealRunner(),
    fetchFn: fetch,
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  });
}

