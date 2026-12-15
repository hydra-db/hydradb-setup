# hydradb (setup tool)

`npx -y hydradb@latest <command>` sets up HydraDB in a project and in the user's coding agent. It is what the dashboard's "paste this into your agent" prompt runs. Node 18+, no runtime dependencies.

## Commands

| Command | What it does |
|---|---|
| `login` | Browser sign-in (OAuth 2.1 code + PKCE S256, client `hydradb-cli`, redirect to `http://127.0.0.1:<port>/callback`). The dashboard returns a workspace key once; it is saved to `~/.hydradb/config.json` (folder 0700, file 0600). The sign-in link is always printed to stderr; `--no-browser` only prints it. `--workspace`/`--database` preselect on the consent page. Times out after 5 minutes (`--timeout <s>`). |
| `init` | Links the folder (`.hydradb`: workspace, database, optional collection; no secret), writes `HYDRADB_API_KEY` and `HYDRADB_DATABASE` to `.env.local` (`.env` for Python) without printing them, git-ignores the key files, installs `@hydradb/sdk` or `hydradb-sdk` with the project's package manager, and sets up the agent named by `--agent`. Re-running changes nothing. Refuses `$HOME` and `/` unless `--force`. |
| `doctor` | Finds the key (env → `.env.local` → `.env` → `.hydradb` → CLI login), checks it, checks the database is ready, stores a memory in the collection `hydradb-setup-check` and recalls it. 401, 402 (`PLAN_LIMITED`, `DAILY_READ_LIMIT`, `DAILY_LIMIT`), 404 and 429 come back in plain words. Exit 1 on any failure. |
| `status` | Signed-in user, linked database, masked key and where it came from, which agents have HydraDB tooling. |
| `mcp` | The MCP launcher every agent config points at: resolves the key like `doctor` and starts `npx -y @hydradb/mcp@^1.1.0` with it in the environment. stdio, exit code and signals pass through. |
| `logout` | Deletes `~/.hydradb/config.json`. The key stays valid until revoked in the dashboard. |

Global: `--json` (machine output on stdout; progress on stderr), `-y/--yes`, `--help`, `--version`, `--dashboard-url`, `--base-url` (or `HYDRADB_DASHBOARD_URL`, `HYDRADB_BASE_URL`). `HYDRADB_CONFIG_DIR` moves `~/.hydradb`.

`init` flags: `--agent <id>`, `--workspace`, `--database`, `--collection`, `--goal agent|knowledge|coding|explore` (`coding` skips the SDK), `--key-from-env` (cloud agents: use `HYDRADB_API_KEY` from the environment, write no key anywhere), `--no-sdk`, `--dir`, `--force`.

Without a login, an interactive `init` runs `login` first. With `-y` or `--json` and no terminal it stops and says to run `npx -y hydradb@latest login`, because an agent must show the user the sign-in link itself.

## What each `--agent` writes

Every MCP entry is `{"command": "npx", "args": ["-y", "hydradb@0", "mcp"]}`: no agent config file ever holds a key. JSON files keep their other entries, indentation and line endings; a file that isn't valid JSON is reported and left alone. Notes in shared files sit between `<!-- hydradb:start -->` and `<!-- hydradb:end -->` and are replaced in place on re-run.

| `--agent` | Writes / runs |
|---|---|
| `claude-code` | `claude plugin marketplace add hydra-db/hydradb-claude-code` + `claude plugin install hydradb@hydradb --scope user --yes` if `claude` is on PATH, else `~/.claude/settings.json` (`extraKnownMarketplaces.hydradb`, `enabledPlugins["hydradb@hydradb"]`); `.mcp.json` (`type: "stdio"`); `CLAUDE.md` section; git-ignored `.hydradb-plugin.local.json` `{apiKey, tenantId}` until the plugin reads `.env.local`. With `--key-from-env`: only `.mcp.json` and `CLAUDE.md`. |
| `codex` | `codex mcp add hydradb -- npx -y hydradb@0 mcp` if `codex` is on PATH (or the command fails → fallback), else appends `[mcp_servers.hydradb]` to `~/.codex/config.toml` without touching the rest; `~/.agents/skills/hydradb/SKILL.md`; `AGENTS.md` section. With `--key-from-env`: only `AGENTS.md`. |
| `cursor` | `.cursor/mcp.json` (`mcpServers`), `.cursor/rules/hydradb.mdc`. With `--key-from-env`: only the rule. |
| `vscode` | `.vscode/mcp.json` (`servers`, `type: "stdio"`), `.github/instructions/hydradb.instructions.md`. |
| `copilot-cli` | `~/.copilot/mcp-config.json` (`mcpServers`, `type: "local"`, `tools: ["*"]`), `.github/instructions/hydradb.instructions.md`. |
| `copilot-agent` | `.github/instructions/hydradb.instructions.md`; prints the repository secrets and MCP JSON to paste in GitHub settings. |
| `windsurf` | `~/.config/devin/mcp_config.json`; the legacy `~/.codeium/windsurf/mcp_config.json` only if it already exists; `.devin/rules/hydradb.md`. |
| `gemini` | `.agents/mcp_config.json` (Antigravity), `.agents/skills/hydradb/SKILL.md`, `GEMINI.md` section; `.gemini/settings.json` only if `gemini` is on PATH. |
| `openclaw` | `openclaw plugins install npm:@hydradb/openclaw --force` if `openclaw` is on PATH, else says to run it on the gateway machine. |
| `generic` | `AGENTS.md` section, `.agents/skills/hydradb/SKILL.md`; prints the MCP config. |

After setup, `init` makes one authenticated read (`GET /databases/status`) with the header `X-HydraDB-Setup-Agent: <id>` so the dashboard can see the agent connect. A network failure there is a warning.

## Security

- The key is never printed: output shows `hdb_…last4` at most, and `--json` output holds no key.
- `~/.hydradb/config.json` and the env file are written 0600 through a temp file and rename.
- Agent configs hold only the launcher; the key is read at MCP start-up.
- `.env.local`/`.env` and `.hydradb-plugin.local.json` are added to `.gitignore`. `.hydradb` holds no secret and is meant to be committed.
- The browser is opened with an argument array (`open`, `xdg-open`, `rundll32`), never a shell string. The OAuth `state` is checked; the loopback server listens on 127.0.0.1 only and closes after one callback.

## Develop

```sh
npm install
npm test            # compiles src + test to dist-test, runs node --test
npm run typecheck
npm run build       # dist/
```

`docs/prompt.md` is the hosted instruction file the dashboard prompt points at.
