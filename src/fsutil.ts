/**
 * Small file helpers shared by every writer: atomic writes, JSON edits that
 * keep other entries, marked blocks that re-runs replace instead of duplicate,
 * and the change record every command reports.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export type Action = "created" | "updated" | "unchanged" | "skipped";

export type Change = {
  /** A file path (absolute or ~-relative for display) or a command line. */
  path?: string;
  command?: string;
  action: Action;
  note?: string;
};

export function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Write via a temp file and rename, so a crash never leaves half a file.
 * Without an explicit mode an existing file keeps its permissions (an agent
 * config holding other servers' tokens may be 0600); a new one gets the
 * usual default.
 */
export function writeAtomic(file: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let keep = mode;
  if (keep === undefined) {
    try {
      keep = fs.statSync(file).mode & 0o7777;
    } catch {
      // new file
    }
  }
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, content, keep === undefined ? undefined : { mode: keep });
  if (keep !== undefined) fs.chmodSync(tmp, keep);
  fs.renameSync(tmp, file);
}

/** Write only when the content differs. Returns created / updated / unchanged. */
export function writeIfChanged(file: string, content: string, mode?: number): Action {
  const before = readText(file);
  if (before === content) return "unchanged";
  writeAtomic(file, content, mode);
  return before === null ? "created" : "updated";
}

/** The newline a file already uses, so edits keep CRLF files CRLF. */
export function eolOf(text: string | null): string {
  return text && text.includes("\r\n") ? "\r\n" : "\n";
}

export class JsonEditError extends Error {}

/**
 * Read a JSON object file, let `edit` change it, and write it back only if it
 * changed. Comments are not supported: a file that does not parse is left
 * alone and reported, never overwritten.
 */
/** `mode`: the file's permissions from the moment it is written, for a file that holds a key. */
export function editJsonFile(file: string, edit: (obj: Record<string, unknown>) => void, mode?: number): Action {
  const before = readText(file);
  let obj: Record<string, unknown> = {};
  if (before !== null && before.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(before);
    } catch {
      throw new JsonEditError(`${file} is not valid JSON (comments are not supported); left unchanged`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new JsonEditError(`${file} is not a JSON object; left unchanged`);
    }
    obj = parsed as Record<string, unknown>;
  }
  const snapshot = JSON.stringify(obj);
  edit(obj);
  if (before !== null && JSON.stringify(obj) === snapshot) return "unchanged";
  const indent = before && /^\{\r?\n(\t)/.test(before) ? "\t" : 2;
  const eol = eolOf(before);
  const text = JSON.stringify(obj, null, indent).replace(/\n/g, eol) + eol;
  writeAtomic(file, text, mode);
  return before === null ? "created" : "updated";
}

/** obj[key] as an object, created when missing. */
export function child(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  const v = obj[key];
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  const fresh: Record<string, unknown> = {};
  obj[key] = fresh;
  return fresh;
}

export const BLOCK_START = "<!-- hydradb:start -->";
export const BLOCK_END = "<!-- hydradb:end -->";

/**
 * Put `body` between the hydradb markers in a markdown file: replaced in place
 * when the markers exist, appended otherwise. Everything else is untouched.
 */
export function upsertMarkedBlock(file: string, body: string): Action {
  const before = readText(file);
  const eol = eolOf(before);
  const block = [BLOCK_START, ...body.trimEnd().split("\n"), BLOCK_END].join(eol);
  let next: string;
  if (before === null || before === "") {
    next = block + eol;
  } else {
    const start = before.indexOf(BLOCK_START);
    const end = before.indexOf(BLOCK_END, start);
    if (start !== -1 && end !== -1) {
      next = before.slice(0, start) + block + before.slice(end + BLOCK_END.length);
    } else {
      const sep = before.endsWith(eol + eol) ? "" : before.endsWith(eol) ? eol : eol + eol;
      next = before + sep + block + eol;
    }
  }
  return writeIfChanged(file, next);
}

export function exists(p: string): boolean {
  return fs.existsSync(p);
}

/** ~-relative path for display, so logs never spell out a home directory. */
export function display(p: string, home: string, cwd: string): string {
  if (p.startsWith(cwd + path.sep)) return path.relative(cwd, p);
  if (p === home || p.startsWith(home + path.sep)) return "~" + p.slice(home.length);
  return p;
}
