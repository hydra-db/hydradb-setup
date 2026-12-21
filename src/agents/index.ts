/**
 * Agent installers for `hydradb init --agent <id>`, one per row of
 * tickets/onboarding-agent-first/agents-matrix.md.
 *
 * Each installer is a pure `plan` (a list of steps) and one shared `apply`.
 * A command step (an agent's own CLI) runs only when that binary is on PATH
 * and the step is not already done; otherwise its file-edit fallback runs.
 *
 * MCP: agents that support a remote MCP server with their own browser OAuth
 * get only the hosted URL (https://mcp.hydradb.com): no key, no env, no local
 * process; the agent asks the user to approve HydraDB in the browser the first
 * time. Shapes checked against each agent's docs on 15 Dec 2026:
 *
 *   claude-code  .mcp.json {type:"http", url}; OAuth via /mcp or `claude mcp login`
 *                https://code.claude.com/docs/en/mcp
 *   codex        ~/.codex/config.toml [mcp_servers.hydradb] url = …; `codex mcp add hydradb --url …`,
 *                OAuth via `codex mcp login hydradb`   https://learn.chatgpt.com/docs/extend/mcp?surface=cli
 *   cursor       .cursor/mcp.json {url}; OAuth (PKCE) on connect   https://docs.grok.com/build/agents-window/mcp
 *   vscode       .vscode/mcp.json {servers:{type:"http", url}}; VS Code runs OAuth
 *                https://code.visualstudio.com/docs/agents/reference/mcp-configuration
 *                (that file belongs to the "Local harness", deprecated, removal Feb 2027)
 *   windsurf     ~/.config/devin/mcp_config.json {url, transport:"http"}; Authenticate in the app or
 *                `devin mcp login hydradb`   https://docs.devin.ai/cli/extensibility/mcp/configuration.md,
 *                https://docs.devin.ai/desktop/cascade/mcp (docs.windsurf.com redirects there)
 *   gemini       Antigravity .agents/mcp_config.json {serverUrl} (httpUrl/url unsupported), /mcp → Authenticate
 *                https://antigravity.google/docs/mcp?tab=cli ; legacy Gemini CLI .gemini/settings.json
 *                {httpUrl}, OAuth discovered on 401, `/mcp auth hydradb`  https://geminicli.com/docs/tools/mcp-server/
 *
 * Fallback, the local launcher `npx -y @hydradb/setup@0 mcp` (reads the key at
 * start-up from .env.local → .env → .hydradb → ~/.hydradb/config.json; no key
 * in the agent config either), only where remote OAuth isn't documented or
 * can't run:
 *   copilot-cli  docs show only header auth for hand-added remote servers
 *                https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers
 *   cloud agents (--key-from-env): no browser to approve in.
 */
import fs from "node:fs";
import path from "node:path";
import { child, editJsonFile, exists, JsonEditError, readText, upsertMarkedBlock, writeIfChanged, eolOf, type Action, type Change } from "../fsutil";
import type { Runner } from "../runner";
import { copilotInstructions, cursorRule, HOSTED_MCP_URL, LAUNCHER, projectNote, SKILL_MD } from "./content";

/** Said wherever setup turns the plugin on, however it does that. */
const PLUGIN_SAVES = "It saves this project's conversations and Markdown files to HydraDB, and searches HydraDB with each prompt. How to turn that off: https://docs.hydradb.com/get-started/prompt#what-the-claude-code-plugin-saves";

export const AGENT_IDS = [
  "claude-code",
  "codex",
  "cursor",
  "vscode",
  "copilot-cli",
  "copilot-agent",
  "windsurf",
  "gemini",
  "openclaw",
  "generic",
] as const;
export type AgentId = (typeof AGENT_IDS)[number];

export function isAgentId(v: string): v is AgentId {
  return (AGENT_IDS as readonly string[]).includes(v);
}

export type InstallContext = {
  dir: string;
  home: string;
  database: string;
  workspaceId?: string;
  /** Present only when the key may be written to the interim plugin file. */
  apiKey?: string;
  /** Cloud agent: the key is already in the environment; nothing local to the user's machine. */
  keyFromEnv: boolean;
  /**
   * The folder's key is a claimable database's. The hosted MCP server signs in
   * to an account, so such a folder gets the launcher, which uses its key.
   */
  claimable?: "live" | "claimed";
  /** --plugin: a HydraDB plugin is installed in this agent and needs the folder's key in its own file. */
  plugin?: boolean;
  runner: Runner;
};

export type Step =
  | { kind: "json"; file: string; note: string; edit: (o: Record<string, unknown>) => void; mode?: number }
  | { kind: "file"; file: string; note: string; content: string; mode?: number }
  | { kind: "block"; file: string; note: string; body: string }
  | { kind: "toml-table"; file: string; note: string; header: string; body: string }
  /** Take out a table this tool added, if nobody changed it since. */
  | { kind: "toml-remove"; file: string; note: string; header: string; body: string }
  | { kind: "only-if-exists"; file: string; step: Step }
  | { kind: "if-binary"; bin: string; step: Step }
  | { kind: "command"; bin: string; args: string[]; note: string; done?: () => boolean; fallback: Step[]; missingNote?: string };

export type Plan = {
  agent: AgentId;
  /** Checklist label, matching the dashboard catalog. */
  tooling: string;
  steps: Step[];
  /** Lines `init` must add to .gitignore for this agent. */
  gitignore: string[];
  restart: string;
  nextSteps: string[];
};

const HOSTED_JSON_SNIPPET = JSON.stringify({ mcpServers: { hydradb: { url: HOSTED_MCP_URL } } }, null, 2);
/**
 * What a claimable database's folder adds to its own .codex/config.toml. Codex
 * merges that file with ~/.codex/config.toml and refuses to start when one
 * server has both a url and a command, so the launcher has its own name, and
 * the hosted server, which works on a signed-in account, is switched off here.
 */
const CODEX_LAUNCHER = { header: "[mcp_servers.hydradb-claimable]", body: `command = "${LAUNCHER.command}"\nargs = ${JSON.stringify(LAUNCHER.args)}` };
const CODEX_HOSTED_OFF = { header: "[mcp_servers.hydradb]", body: `# Works on a signed-in account, not on this folder's database.\nurl = "${HOSTED_MCP_URL}"\nenabled = false` };
const LAUNCHER_JSON_SNIPPET = JSON.stringify({ mcpServers: { hydradb: { ...LAUNCHER } } }, null, 2);
const APPROVE = "The first time your agent uses HydraDB it opens your browser to approve it (no key to copy).";

function setServer(container: string, entry: Record<string, unknown>) {
  return (o: Record<string, unknown>) => {
    const servers = child(o, container);
    const current = servers.hydradb;
    if (JSON.stringify(current) === JSON.stringify(entry)) return;
    servers.hydradb = entry;
  };
}

const launcher = (...more: string[]) => ({ command: LAUNCHER.command, args: [...LAUNCHER.args, ...more] });
const LAUNCHER_NOTE = 'MCP server "hydradb" (launcher reading this folder\'s key; no key in it)';
/** Cursor and VS Code don't promise which folder they start a server in. */
const inWorkspace = () => launcher("--dir", "${workspaceFolder}");

/** The file HydraDB's coding-agent plugins read their key from. They don't read .env.local. */
export const PLUGIN_FILE = ".hydradb-plugin.local.json";

/** Gives a plugin the folder's key and database. Its other settings in the file are kept. */
function pluginKey(dir: string, apiKey: string, database: string, note: string): Step {
  return {
    kind: "json",
    file: path.join(dir, PLUGIN_FILE),
    note,
    mode: 0o600,
    edit: (o) => {
      o.apiKey = apiKey;
      o.tenantId = database;
    },
  };
}

const PLUGIN_KEY_NOTE = `key and database for the HydraDB plugin (git-ignored). The plugin now saves this project's conversations and Markdown files to HydraDB, and searches HydraDB with each prompt. To turn all three off, set "captureMode": "off", "autoIngest": false and "autoRecall": false in this file`;

/**
 * What `init` does for one agent. With --plugin, the agent's HydraDB plugin
 * also gets the key file it reads. Claude Code's plan has that file already.
 */
export function plan(agent: AgentId, ctx: InstallContext): Plan {
  const pl = agentPlan(agent, ctx);
  if (!ctx.plugin || ctx.keyFromEnv || agent === "claude-code") return pl;
  return {
    ...pl,
    steps: [...pl.steps, ...(ctx.apiKey ? [pluginKey(ctx.dir, ctx.apiKey, ctx.database, PLUGIN_KEY_NOTE)] : [])],
    gitignore: [...pl.gitignore, PLUGIN_FILE],
  };
}

function agentPlan(agent: AgentId, ctx: InstallContext): Plan {
  const p = (...parts: string[]) => path.join(ctx.dir, ...parts);
  const h = (...parts: string[]) => path.join(ctx.home, ...parts);
  const other =
    agent === "codex" && ctx.claimable
      ? "MCP tools: use the `hydradb-claimable` server. A server named `hydradb` works on a signed-in account, not on this database."
      : agent === "windsurf" && ctx.claimable === "live"
        ? "Don't use a `hydradb` MCP server here: it works on a signed-in account, not on this database."
        : "";
  const note = projectNote(ctx.database, ctx.claimable === "live", other);
  /** The hosted server, or the launcher in a claimable database's folder. */
  const mcp = (file: string, container: string, hostedNote: string, hosted: Record<string, unknown>, local: Record<string, unknown>): Step => ({
    kind: "json",
    file,
    note: ctx.claimable ? LAUNCHER_NOTE : hostedNote,
    edit: setServer(container, ctx.claimable ? local : hosted),
  });
  const skill = (file: string): Step => ({ kind: "file", file, note: "HydraDB skill", content: SKILL_MD });

  switch (agent) {
    case "claude-code": {
      const settings = h(".claude", "settings.json");
      const steps: Step[] = [
        ctx.keyFromEnv
          ? { kind: "json", file: p(".mcp.json"), note: 'MCP server "hydradb" (launcher reading the environment\'s key; safe to commit)', edit: setServer("mcpServers", { type: "stdio", ...launcher() }) }
          : mcp(p(".mcp.json"), "mcpServers", 'hosted MCP server "hydradb" (URL only, approve in the browser; safe to commit)', { type: "http", url: HOSTED_MCP_URL }, { type: "stdio", ...launcher() }),
        { kind: "block", file: p("CLAUDE.md"), note: "HydraDB section", body: note },
      ];
      if (!ctx.keyFromEnv) {
        const enabled = () => {
          const text = readText(settings);
          if (!text) return false;
          try {
            return (JSON.parse(text) as { enabledPlugins?: Record<string, unknown> }).enabledPlugins?.["hydradb@hydradb"] === true;
          } catch {
            return false;
          }
        };
        const fallback: Step = {
          kind: "json",
          file: settings,
          note: `added the hydradb marketplace, enabled hydradb@hydradb. ${PLUGIN_SAVES}`,
          edit: (o) => {
            const mk = child(o, "extraKnownMarketplaces");
            if (!mk.hydradb) mk.hydradb = { source: { source: "github", repo: "hydra-db/hydradb-claude-code" } };
            child(o, "enabledPlugins")["hydradb@hydradb"] = true;
          },
        };
        steps.unshift(
          { kind: "command", bin: "claude", args: ["plugin", "marketplace", "add", "hydra-db/hydradb-claude-code"], note: "HydraDB marketplace", done: enabled, fallback: [] },
          { kind: "command", bin: "claude", args: ["plugin", "install", "hydradb@hydradb", "--scope", "user", "--yes"], note: `Claude Code plugin hydradb@hydradb (skills, hooks) at user level. ${PLUGIN_SAVES}`, done: enabled, fallback: [fallback] },
        );
        if (ctx.apiKey) {
          steps.push(pluginKey(ctx.dir, ctx.apiKey, ctx.database, "key and database for the plugin's hooks (git-ignored)"));
        }
      }
      return {
        agent,
        tooling: ctx.keyFromEnv ? "Claude Code: MCP server and CLAUDE.md note in the repository" : `Claude Code: ${ctx.claimable ? "" : "hosted "}MCP server, plugin skills and hooks`,
        steps,
        gitignore: ctx.keyFromEnv ? [] : [PLUGIN_FILE],
        restart: ctx.keyFromEnv ? "Commit .mcp.json and CLAUDE.md so every cloud session gets them" : ctx.claimable ? "Restart Claude Code and allow the hydradb MCP server when it asks" : "Restart Claude Code, then run /mcp, pick hydradb and choose Authenticate (or run `claude mcp login hydradb`)",
        nextSteps: ctx.keyFromEnv || ctx.claimable ? [] : [APPROVE],
      };
    }
    case "codex": {
      const toml = h(".codex", "config.toml");
      const steps: Step[] = [{ kind: "block", file: p("AGENTS.md"), note: "HydraDB section", body: note }];
      if (!ctx.keyFromEnv) {
        const local = p(".codex", "config.toml");
        // A "hydradb" the person made themselves, with a command: a url here would break it.
        const ownServer = /^\s*command\s*=/m.test(tomlTable(readText(toml) ?? "", "[mcp_servers.hydradb]")?.body ?? "");
        const servers: Step[] = ctx.claimable
          ? [
              { kind: "toml-table", file: local, note: "added [mcp_servers.hydradb-claimable] (launcher; no key in it)", ...CODEX_LAUNCHER },
              ...(ownServer ? [] : [{ kind: "toml-table", file: local, note: "switched the account's MCP server hydradb off in this folder", ...CODEX_HOSTED_OFF } as const]),
            ]
          : [
              { kind: "toml-remove", file: local, note: "removed [mcp_servers.hydradb-claimable]", ...CODEX_LAUNCHER },
              { kind: "toml-remove", file: local, note: "the MCP server hydradb is on again in this folder", ...CODEX_HOSTED_OFF },
              {
                kind: "command",
                bin: "codex",
                args: ["mcp", "add", "hydradb", "--url", HOSTED_MCP_URL],
                note: "hosted MCP server hydradb in ~/.codex/config.toml (URL only)",
                done: () => /^\s*\[mcp_servers\.hydradb\]\s*$/m.test(readText(toml) ?? ""),
                fallback: [{ kind: "toml-table", file: toml, note: "added [mcp_servers.hydradb] (URL only)", header: "[mcp_servers.hydradb]", body: `url = "${HOSTED_MCP_URL}"` }],
              },
            ];
        steps.unshift(
          ...servers,
          skill(h(".agents", "skills", "hydradb", "SKILL.md")),
        );
      }
      return {
        agent,
        tooling: ctx.keyFromEnv ? "AGENTS.md note and SDK in the repository" : `Codex: ${ctx.claimable ? "" : "hosted "}MCP server, HydraDB skill and AGENTS.md note`,
        steps,
        gitignore: [],
        restart: ctx.keyFromEnv ? "Commit AGENTS.md; Codex cloud tasks have no HydraDB MCP tools yet" : ctx.claimable ? "Start a new Codex session in this folder and trust the project, so it loads .codex/config.toml" : "Run `codex mcp login hydradb` once (it opens your browser to approve HydraDB), then start a new Codex session",
        nextSteps: ctx.keyFromEnv || ctx.claimable ? [] : ["Run `codex mcp login hydradb` in a terminal to approve HydraDB in your browser."],
      };
    }
    case "cursor": {
      const steps: Step[] = [{ kind: "file", file: p(".cursor", "rules", "hydradb.mdc"), note: "HydraDB rule", content: cursorRule(note) }];
      if (!ctx.keyFromEnv) {
        steps.unshift(mcp(p(".cursor", "mcp.json"), "mcpServers", 'hosted MCP server "hydradb" (URL only, approve in the browser; safe to commit)', { url: HOSTED_MCP_URL }, inWorkspace()));
      }
      return {
        agent,
        tooling: ctx.keyFromEnv ? "HydraDB rule and SDK in the repository" : `Cursor: ${ctx.claimable ? "" : "hosted "}MCP server and a HydraDB rule`,
        steps,
        gitignore: [],
        restart: ctx.keyFromEnv
          ? "Add https://mcp.hydradb.com from the cloud agent's MCP menu for HydraDB tools"
          : ctx.claimable
            ? "Open Cursor Settings → MCP and switch hydradb on"
            : "Open Cursor Settings → MCP, switch hydradb on and click Connect to approve HydraDB in your browser",
        nextSteps: ctx.keyFromEnv || ctx.claimable ? [] : [APPROVE],
      };
    }
    case "vscode":
      return {
        agent,
        tooling: `VS Code: ${ctx.claimable ? "" : "hosted "}MCP server and Copilot instructions`,
        steps: [
          mcp(p(".vscode", "mcp.json"), "servers", 'hosted MCP server "hydradb" (URL only, approve in the browser; safe to commit)', { type: "http", url: HOSTED_MCP_URL }, { type: "stdio", ...inWorkspace() }),
          { kind: "file", file: p(".github", "instructions", "hydradb.instructions.md"), note: "Copilot instructions", content: copilotInstructions(note) },
        ],
        gitignore: [],
        restart: `In VS Code, open the Chat view in Agent mode and start the hydradb server${ctx.claimable ? "" : ", then approve HydraDB in the browser when asked"}`,
        nextSteps: ctx.claimable ? [] : [APPROVE],
      };
    case "copilot-cli":
      return {
        agent,
        // Launcher fallback: Copilot CLI's docs show only header auth for hand-added remote servers.
        tooling: "Copilot CLI: MCP server (local launcher) and instructions",
        steps: [
          { kind: "json", file: h(".copilot", "mcp-config.json"), note: 'MCP server "hydradb" (no key in it)', edit: setServer("mcpServers", { type: "local", ...launcher(), tools: ["*"] }) },
          { kind: "file", file: p(".github", "instructions", "hydradb.instructions.md"), note: "Copilot instructions", content: copilotInstructions(note) },
        ],
        gitignore: [],
        restart: "Start a new copilot session to load the HydraDB MCP server",
        nextSteps: [],
      };
    case "copilot-agent":
      return {
        agent,
        tooling: "MCP config, setup steps and instructions in the repository",
        steps: [{ kind: "file", file: p(".github", "instructions", "hydradb.instructions.md"), note: "Copilot instructions", content: copilotInstructions(note) }],
        gitignore: [],
        restart: "Commit .github/instructions/hydradb.instructions.md",
        nextSteps: [
          "In the repository, add Agents secrets COPILOT_MCP_HYDRADB_API_KEY and COPILOT_MCP_HYDRADB_DATABASE (Settings → Secrets and variables → Agents).",
          'Then paste this under Settings → Copilot → MCP servers: {"mcpServers":{"hydradb":{"type":"http","url":"https://mcp.hydradb.com","headers":{"X-HydraDB-Api-Key":"$COPILOT_MCP_HYDRADB_API_KEY","X-HydraDB-Database":"$COPILOT_MCP_HYDRADB_DATABASE"},"tools":["*"]}}}',
        ],
      };
    case "windsurf": {
      // Its MCP settings are for the whole computer, so there is no place for one folder's launcher.
      const unclaimed = ctx.claimable === "live";
      return {
        agent,
        tooling: unclaimed ? "Windsurf: HydraDB rule" : "Windsurf: hosted MCP server and a HydraDB rule",
        steps: [
          ...(unclaimed ? [] : [{ kind: "json", file: h(".config", "devin", "mcp_config.json"), note: 'hosted MCP server "hydradb" (URL only)', edit: setServer("mcpServers", { url: HOSTED_MCP_URL, transport: "http" }) } as const]),
          { kind: "block", file: p(".devin", "rules", "hydradb.md"), note: "HydraDB rule", body: note },
        ],
        gitignore: [],
        restart: unclaimed ? "Reload Windsurf (Devin Desktop) to load the rule" : "Reload Windsurf (Devin Desktop), then click Authenticate on the hydradb server (or run `devin mcp login hydradb`)",
        nextSteps: unclaimed ? ["HydraDB's tools in the Windsurf chat need an account: claim the database, then run this init again."] : [APPROVE],
      };
    }
    case "gemini": {
      const steps: Step[] = [
        mcp(p(".agents", "mcp_config.json"), "mcpServers", 'Antigravity hosted MCP server "hydradb" (URL only)', { serverUrl: HOSTED_MCP_URL }, launcher()),
        skill(p(".agents", "skills", "hydradb", "SKILL.md")),
        { kind: "block", file: p("GEMINI.md"), note: "HydraDB section", body: note },
        {
          kind: "if-binary",
          bin: "gemini",
          step: mcp(p(".gemini", "settings.json"), "mcpServers", 'Gemini CLI hosted MCP server "hydradb" (URL only)', { httpUrl: HOSTED_MCP_URL }, launcher()),
        },
      ];
      return {
        agent,
        tooling: `Antigravity / Gemini CLI: ${ctx.claimable ? "" : "hosted "}MCP server, skill and GEMINI.md note`,
        steps,
        gitignore: [],
        restart: ctx.claimable ? "Start a new session to load the HydraDB MCP server" : "Start a new agy session, run /mcp, pick hydradb and choose Authenticate (Gemini CLI: /mcp auth hydradb)",
        nextSteps: ctx.claimable ? [] : [APPROVE],
      };
    }
    case "openclaw": {
      const cfg = h(".openclaw", "openclaw.json");
      return {
        agent,
        tooling: "OpenClaw plugin @hydradb/openclaw",
        steps: [
          {
            kind: "command",
            bin: "openclaw",
            args: ["plugins", "install", "npm:@hydradb/openclaw", "--force"],
            note: "OpenClaw plugin @hydradb/openclaw",
            done: () => (readText(cfg) ?? "").includes("@hydradb/openclaw"),
            missingNote: "openclaw not on PATH: run `openclaw plugins install npm:@hydradb/openclaw` on the gateway machine",
            fallback: [],
          },
        ],
        gitignore: [],
        restart: "Run `openclaw gateway restart` to load the HydraDB plugin",
        nextSteps: ["Configure the plugin with the same key and database (the plugin will read ~/.hydradb/config.json once it supports it)."],
      };
    }
    case "generic":
      return {
        agent,
        tooling: "AGENTS.md note and the HydraDB skill; MCP config printed",
        steps: [
          { kind: "block", file: p("AGENTS.md"), note: "HydraDB section", body: note },
          skill(p(".agents", "skills", "hydradb", "SKILL.md")),
        ],
        gitignore: [],
        restart: "Add the MCP server below to your agent's MCP settings, if it has them",
        nextSteps: [
          ...(ctx.claimable ? [] : [`If your agent supports remote MCP servers with OAuth, add the hosted server (no key in it; approve in the browser):\n${HOSTED_JSON_SNIPPET}`]),
          `${ctx.claimable ? "If your agent supports MCP, add" : "Otherwise use"} the local launcher (reads this folder's .env.local; no key in it):\n${LAUNCHER_JSON_SNIPPET}`,
        ],
      };
  }
}

/** A table's lines, from its header to the next one. Enough for the plain tables this tool writes. */
function tomlTable(text: string, header: string): { start: number; end: number; lines: string[]; body: string } | null {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === header);
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !lines[end]!.trim().startsWith("[")) end++;
  return { start, end, lines, body: lines.slice(start + 1, end).join("\n").trim() };
}

/** Remove a table that still reads as this tool wrote it. A file with nothing else in it goes too. */
export function removeTomlTable(file: string, header: string, body: string): Action {
  const before = readText(file);
  const t = before === null ? null : tomlTable(before, header);
  if (!t || t.body !== body) return "unchanged";
  const rest = [...t.lines.slice(0, t.start), ...t.lines.slice(t.end)].join(eolOf(before)).trimEnd();
  if (rest) return writeIfChanged(file, rest + eolOf(before));
  fs.unlinkSync(file);
  return "updated";
}

/** Append a TOML table when its header is absent. The rest of the file is left byte for byte. */
export function appendTomlTable(file: string, header: string, body: string): Action {
  const before = readText(file);
  const escaped = header.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (before !== null && new RegExp(`^\\s*${escaped}\\s*$`, "m").test(before)) return "unchanged";
  const eol = eolOf(before);
  let text = before ?? "";
  if (text && !text.endsWith("\n")) text += eol;
  if (text) text += eol;
  text += [header, ...body.split("\n")].join(eol) + eol;
  return writeIfChanged(file, text);
}

export async function applyStep(step: Step, runner: Runner, cwd: string): Promise<Change[]> {
  switch (step.kind) {
    case "json":
      try {
        const action = editJsonFile(step.file, step.edit, step.mode);
        // A file that holds a key is the owner's alone, also when nothing in it changed.
        if (step.mode !== undefined && action === "unchanged") fs.chmodSync(step.file, step.mode);
        return [{ path: step.file, action, note: step.note }];
      } catch (err) {
        if (err instanceof JsonEditError) return [{ path: step.file, action: "skipped", note: err.message }];
        throw err;
      }
    case "file":
      return [{ path: step.file, action: writeIfChanged(step.file, step.content, step.mode), note: step.note }];
    case "block":
      return [{ path: step.file, action: upsertMarkedBlock(step.file, step.body), note: step.note }];
    case "toml-table":
      return [{ path: step.file, action: appendTomlTable(step.file, step.header, step.body), note: step.note }];
    case "toml-remove": {
      const action = removeTomlTable(step.file, step.header, step.body);
      return action === "unchanged" ? [] : [{ path: step.file, action, note: step.note }];
    }
    case "only-if-exists":
      return exists(step.file) ? applyStep(step.step, runner, cwd) : [];
    case "if-binary":
      return (await runner.which(step.bin)) ? applyStep(step.step, runner, cwd) : [];
    case "command": {
      const line = [step.bin, ...step.args].join(" ");
      if (step.done?.()) return [{ command: line, action: "unchanged", note: step.note }];
      if (!(await runner.which(step.bin))) {
        if (step.fallback.length) {
          const out: Change[] = [];
          for (const f of step.fallback) out.push(...(await applyStep(f, runner, cwd)));
          return out;
        }
        return step.missingNote ? [{ command: line, action: "skipped", note: step.missingNote }] : [];
      }
      const res = await runner.run(step.bin, step.args, { cwd });
      if (res.code !== 0) {
        if (step.fallback.length) {
          const out: Change[] = [{ command: line, action: "skipped", note: `exit ${res.code}; used the file fallback` }];
          for (const f of step.fallback) out.push(...(await applyStep(f, runner, cwd)));
          return out;
        }
        return [{ command: line, action: "skipped", note: `failed (exit ${res.code})` }];
      }
      return [{ command: line, action: "updated", note: step.note }];
    }
  }
}

export async function applyPlan(pl: Plan, ctx: InstallContext): Promise<Change[]> {
  const out: Change[] = [];
  for (const s of pl.steps) out.push(...(await applyStep(s, ctx.runner, ctx.dir)));
  return out;
}

/** Which agents' HydraDB tooling is present (for `status`). */
export function detectTooling(dir: string, home: string): string[] {
  const found: string[] = [];
  const has = (f: string, needle = "hydradb") => (readText(f) ?? "").includes(needle);
  if (has(path.join(home, ".claude", "settings.json"), "hydradb@hydradb") || has(path.join(dir, ".mcp.json"))) found.push("claude-code");
  if (/\[mcp_servers\.hydradb\]/.test(readText(path.join(home, ".codex", "config.toml")) ?? "") || has(path.join(dir, ".codex", "config.toml"), CODEX_LAUNCHER.header)) found.push("codex");
  if (has(path.join(dir, ".cursor", "mcp.json"))) found.push("cursor");
  if (has(path.join(dir, ".vscode", "mcp.json"))) found.push("vscode");
  if (has(path.join(home, ".copilot", "mcp-config.json"))) found.push("copilot-cli");
  if (has(path.join(home, ".config", "devin", "mcp_config.json"))) found.push("windsurf");
  if (has(path.join(dir, ".agents", "mcp_config.json"))) found.push("gemini");
  if (has(path.join(home, ".openclaw", "openclaw.json"), "@hydradb/openclaw")) found.push("openclaw");
  return found;
}
