/**
 * The project folder: what kind it is, its link file (.hydradb), its env file
 * (.env.local, or .env for Python), its .gitignore, and the SDK install.
 */
import path from "node:path";
import { DEFAULT_BASE_URL } from "./config";
import { eolOf, readText, writeIfChanged, exists, type Action, type Change } from "./fsutil";
import type { Runner } from "./runner";

export type Language = "node" | "python" | "unknown";
export type PackageManager = "pnpm" | "yarn" | "bun" | "npm" | "uv" | "poetry" | "pip";

export type ProjectInfo = {
  language: Language;
  packageManager: PackageManager | null;
  /** True when the SDK is already a dependency. */
  hasSdk: boolean;
  envFile: ".env.local" | ".env";
};

export const NODE_SDK = "@hydradb/sdk";
export const PYTHON_SDK = "hydradb-sdk";

export function detectProject(dir: string): ProjectInfo {
  const pkg = readText(path.join(dir, "package.json"));
  if (pkg !== null) {
    let hasSdk = false;
    try {
      const obj = JSON.parse(pkg) as Record<string, Record<string, string> | undefined>;
      hasSdk = Boolean(obj.dependencies?.[NODE_SDK] || obj.devDependencies?.[NODE_SDK]);
    } catch {
      // A broken package.json is the user's to fix; treat the SDK as absent.
    }
    const pm: PackageManager = exists(path.join(dir, "pnpm-lock.yaml"))
      ? "pnpm"
      : exists(path.join(dir, "yarn.lock"))
        ? "yarn"
        : exists(path.join(dir, "bun.lockb")) || exists(path.join(dir, "bun.lock"))
          ? "bun"
          : "npm";
    return { language: "node", packageManager: pm, hasSdk, envFile: ".env.local" };
  }
  const pyproject = readText(path.join(dir, "pyproject.toml"));
  const requirements = readText(path.join(dir, "requirements.txt"));
  if (pyproject !== null || requirements !== null) {
    const text = `${pyproject ?? ""}\n${requirements ?? ""}`;
    const hasSdk = /(^|["'\s])hydradb-sdk\b/m.test(text);
    const pm: PackageManager = exists(path.join(dir, "uv.lock"))
      ? "uv"
      : exists(path.join(dir, "poetry.lock")) || /\[tool\.poetry\]/.test(pyproject ?? "")
        ? "poetry"
        : "pip";
    return { language: "python", packageManager: pm, hasSdk, envFile: ".env" };
  }
  return { language: "unknown", packageManager: null, hasSdk: false, envFile: ".env.local" };
}

/** The install command for the SDK, or null when nothing should be installed. */
export function sdkInstallCommand(info: ProjectInfo): [string, string[]] | null {
  if (info.hasSdk || !info.packageManager) return null;
  switch (info.packageManager) {
    case "pnpm":
      return ["pnpm", ["add", NODE_SDK]];
    case "yarn":
      return ["yarn", ["add", NODE_SDK]];
    case "bun":
      return ["bun", ["add", NODE_SDK]];
    case "npm":
      return ["npm", ["install", NODE_SDK]];
    case "uv":
      return ["uv", ["add", PYTHON_REQUIREMENT]];
    case "poetry":
      return ["poetry", ["add", `${PYTHON_SDK}@>=2,<3`]];
    case "pip":
      return ["python3", ["-m", "pip", "install", PYTHON_REQUIREMENT]];
  }
}

export const PYTHON_REQUIREMENT = `${PYTHON_SDK}>=2,<3`;

/**
 * pip installs into the current interpreter only, so for pip projects the SDK
 * is also written into the project's own manifest: requirements.txt, else the
 * `[project]` dependencies of pyproject.toml. With neither, nothing is
 * invented: the change says which line to add. (uv and poetry record it
 * themselves.)
 */
export function recordPythonDependency(dir: string, info: ProjectInfo): Change | null {
  if (info.language !== "python" || info.packageManager !== "pip" || info.hasSdk) return null;
  const reqFile = path.join(dir, "requirements.txt");
  const req = readText(reqFile);
  if (req !== null) {
    const eol = eolOf(req);
    const next = req + (req === "" || req.endsWith("\n") ? "" : eol) + PYTHON_REQUIREMENT + eol;
    return { path: "requirements.txt", action: writeIfChanged(reqFile, next), note: `added ${PYTHON_REQUIREMENT}` };
  }
  const pyFile = path.join(dir, "pyproject.toml");
  const py = readText(pyFile);
  if (py !== null) {
    const section = /^\[project\][ \t]*\r?$/m.exec(py);
    if (section) {
      const after = section.index + section[0].length;
      const nextHeader = /^\[/m.exec(py.slice(after));
      const end = nextHeader ? after + nextHeader.index : py.length;
      const dep = /^dependencies[ \t]*=[ \t]*\[/m.exec(py.slice(after, end));
      if (dep) {
        const at = after + dep.index + dep[0].length;
        const rest = py.slice(at);
        const eol = eolOf(py);
        const quoted = JSON.stringify(PYTHON_REQUIREMENT);
        const insert = /^[ \t]*\r?\n/.test(rest) ? `${eol}    ${quoted},` : /^[ \t]*\]/.test(rest) ? quoted : `${quoted}, `;
        return { path: "pyproject.toml", action: writeIfChanged(pyFile, py.slice(0, at) + insert + rest), note: `added ${PYTHON_REQUIREMENT} to [project] dependencies` };
      }
    }
  }
  return { action: "skipped", note: `add "${PYTHON_REQUIREMENT}" to your project's dependencies so it is installed wherever the app runs` };
}

export async function installSdk(dir: string, info: ProjectInfo, runner: Runner): Promise<Change> {
  const cmd = sdkInstallCommand(info);
  const name = info.language === "python" ? PYTHON_SDK : NODE_SDK;
  if (!cmd) {
    return info.hasSdk
      ? { path: info.language === "python" ? "pyproject.toml" : "package.json", action: "unchanged", note: `${name} already a dependency` }
      : { action: "skipped", note: "no package.json or pyproject.toml: SDK not installed" };
  }
  const line = [cmd[0], ...cmd[1]].join(" ");
  if (!(await runner.which(cmd[0]))) {
    return { command: line, action: "skipped", note: `${cmd[0]} not found; run it yourself` };
  }
  const res = await runner.run(cmd[0], cmd[1], { cwd: dir });
  if (res.code !== 0) return { command: line, action: "skipped", note: `failed (exit ${res.code}); run it yourself` };
  return { command: line, action: "updated", note: `added ${name}` };
}

// ---------------------------------------------------------------- env file

export type EnvLine = { key: string; value: string };

/**
 * Parse KEY=VALUE lines the way dotenv does: a quoted value ends at its
 * closing quote (a `#` inside is kept); in an unquoted value, ` #` starts a
 * comment. Comment lines and blanks are ignored; a repeated key's last value wins.
 */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    out[m[1]!] = dotenvValue(m[2]!);
  }
  return out;
}

function dotenvValue(raw: string): string {
  const q = raw[0];
  if (q === '"' || q === "'" || q === "`") {
    for (let i = 1; i < raw.length; i++) {
      if (raw[i] === "\\" && q === '"') {
        i++;
        continue;
      }
      if (raw[i] === q) return raw.slice(1, i);
    }
  }
  return raw.replace(/\s+#.*$/, "").trim();
}

export type EnvWriteResult = {
  action: Action;
  added: string[];
  kept: string[];
  replaced: string[];
};

/**
 * Add the variables that are missing. An existing different value is kept
 * (reported) unless `force`. Other lines, comments and line endings stay.
 * Values are never logged by the caller: the result carries names only.
 */
export function upsertEnvFile(file: string, vars: EnvLine[], force = false): EnvWriteResult {
  const before = readText(file);
  const eol = eolOf(before);
  const lines = before === null || before === "" ? [] : before.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const added: string[] = [];
  const kept: string[] = [];
  const replaced: string[] = [];
  for (const { key, value } of vars) {
    const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
    const at = lines.flatMap((l, i) => (re.test(l) ? [i] : []));
    if (!at.length) {
      lines.push(`${key}=${value}`);
      added.push(key);
      continue;
    }
    // Readers take the last assignment, so that is the one compared and replaced.
    const last = at[at.length - 1]!;
    const current = parseDotenv(lines[last]!)[key];
    if (current === value) continue;
    if (force) {
      lines[last] = `${key}=${value}`;
      for (const i of at.slice(0, -1).reverse()) lines.splice(i, 1);
      replaced.push(key);
    } else {
      kept.push(key);
    }
  }
  const next = lines.join(eol) + eol;
  const action = added.length || replaced.length ? writeIfChanged(file, next, 0o600) : before === null ? "unchanged" : "unchanged";
  return { action, added, kept, replaced };
}

/** Remove every `KEY=` line for one variable; other lines and line endings stay. */
export function removeEnvVar(file: string, key: string): Action {
  const before = readText(file);
  if (before === null) return "unchanged";
  const eol = eolOf(before);
  const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  const lines = before.split(/\r?\n/);
  const kept = lines.filter((l) => !re.test(l));
  if (kept.length === lines.length) return "unchanged";
  return writeIfChanged(file, kept.join(eol), 0o600);
}

// ---------------------------------------------------------------- .gitignore

/**
 * Make sure .gitignore ignores each entry. An entry counts as present only
 * when its last mention is not a `!entry` negation; `reassert` entries are
 * appended again regardless (used when git itself says the file is still not
 * ignored, e.g. because of a wildcard negation further down).
 */
export function ensureGitignore(dir: string, entries: string[], reassert: string[] = []): { action: Action; added: string[] } {
  const file = path.join(dir, ".gitignore");
  const before = readText(file);
  const eol = eolOf(before);
  const lines = (before ?? "").split(/\r?\n/).map((l) => l.trim());
  const ignored = (e: string) => {
    let on = false;
    for (const l of lines) {
      if (l === e || l === `/${e}`) on = true;
      else if (l === `!${e}` || l === `!/${e}`) on = false;
    }
    return on;
  };
  const missing = entries.filter((e) => !ignored(e) || reassert.includes(e));
  if (!missing.length) return { action: "unchanged", added: [] };
  let text = before ?? "";
  if (text && !text.endsWith("\n")) text += eol;
  if (text) text += eol;
  text += ["# HydraDB (keys stay out of git)", ...missing].join(eol) + eol;
  return { action: writeIfChanged(file, text), added: missing };
}

/** Which of `files` git tracks in `dir`; null when git is missing or `dir` is not in a repository. */
export async function trackedByGit(dir: string, files: string[], runner: Runner): Promise<string[] | null> {
  if (!files.length || !(await runner.which("git"))) return null;
  const r = await runner.run("git", ["ls-files", "--", ...files], { cwd: dir });
  if (r.code !== 0) return null;
  return r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** Which of `files` git would not ignore (git check-ignore exits 1 for those). */
export async function notIgnoredByGit(dir: string, files: string[], runner: Runner): Promise<string[]> {
  const out: string[] = [];
  for (const f of files) {
    const r = await runner.run("git", ["check-ignore", "-q", "--", f], { cwd: dir });
    if (r.code === 1) out.push(f);
  }
  return out;
}

// ---------------------------------------------------------------- .hydradb

export type Link = { workspace_id?: string; database: string; collection?: string; base_url?: string };

export const LINK_FILE = ".hydradb";

/** The link file: which workspace and database this folder uses. No secret. */
export function writeLink(dir: string, link: Link): Action {
  const obj: Record<string, string> = {};
  if (link.workspace_id) obj.workspace_id = link.workspace_id;
  obj.database = link.database;
  if (link.collection) obj.collection = link.collection;
  if (link.base_url && link.base_url !== DEFAULT_BASE_URL) obj.base_url = link.base_url;
  return writeIfChanged(path.join(dir, LINK_FILE), JSON.stringify(obj, null, 2) + "\n");
}

export function readLink(dir: string): Link | null {
  const text = readText(path.join(dir, LINK_FILE));
  if (!text) return null;
  try {
    const obj = JSON.parse(text) as Link;
    return obj && typeof obj.database === "string" ? obj : null;
  } catch {
    return null;
  }
}
