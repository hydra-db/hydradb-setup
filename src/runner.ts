/**
 * Every external command goes through a Runner, so tests swap in a fake and
 * no test ever starts a real package manager or agent CLI. Commands are run
 * with an argument array, never through a shell, so no value is ever parsed
 * as shell syntax.
 *
 * Windows: native programs (rundll32, git, …) are started directly. Command
 * shims (npm.cmd, pnpm.cmd, code.cmd, npx.cmd) can only run under cmd.exe, so
 * they go through `cmd.exe /d /s /c "<line>"` with every argument quoted for
 * the program and every cmd.exe metacharacter caret-escaped (the scheme
 * cross-spawn uses), so `&`, `|`, `%` or quotes in a value stay data.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type RunResult = { code: number; stdout: string; stderr: string };

export interface Runner {
  which(bin: string): Promise<string | null>;
  run(bin: string, args: string[], opts?: { cwd?: string; input?: string }): Promise<RunResult>;
  /** Start a program that may stay open, like a browser. Whether it started, without waiting for it to end. */
  launch(bin: string, args: string[]): Promise<boolean>;
}

/** xdg-open runs for as long as a browser it had to start; one that fails does so well before this. */
const LAUNCH_MS = 3000;

export type SpawnPlan = { file: string; args: string[]; windowsVerbatimArguments?: boolean };

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/** Quote one argument for the MSVCRT argv rules, then caret-escape it for cmd.exe. */
export function escapeCmdArg(arg: string): string {
  let a = arg.replace(/(\\*)"/g, '$1$1\\"');
  a = a.replace(/(\\*)$/, "$1$1");
  return `"${a}"`.replace(CMD_META, "^$1");
}

/**
 * How to start `bin` with `args`. `resolved` is the PATH lookup (with
 * PATHEXT on Windows). Off Windows, or for a native Windows program, the
 * program is started directly; a .cmd/.bat shim goes through cmd.exe.
 */
export function spawnPlan(bin: string, args: string[], resolved: string | null, platform: NodeJS.Platform = process.platform, comspec = "cmd.exe"): SpawnPlan {
  if (platform !== "win32") return { file: bin, args };
  const target = resolved ?? bin;
  if (!/\.(cmd|bat)$/i.test(target)) return { file: target, args };
  const line = [target, ...args].map(escapeCmdArg).join(" ");
  return { file: comspec, args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}

export class RealRunner implements Runner {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  async which(bin: string): Promise<string | null> {
    const dirs = (this.env.PATH || "").split(path.delimiter).filter(Boolean);
    const exts = process.platform === "win32" ? (this.env.PATHEXT || ".EXE;.CMD;.BAT").split(";") : [""];
    for (const d of dirs) {
      for (const ext of exts) {
        const p = path.join(d, bin + ext);
        try {
          fs.accessSync(p, fs.constants.X_OK);
          return p;
        } catch {
          // not here
        }
      }
    }
    return null;
  }

  async run(bin: string, args: string[], opts: { cwd?: string; input?: string } = {}): Promise<RunResult> {
    const win = process.platform === "win32";
    const plan = spawnPlan(bin, args, win ? await this.which(bin) : null, process.platform, this.env.ComSpec || this.env.COMSPEC || "cmd.exe");
    return new Promise((resolve) => {
      const child = spawn(plan.file, plan.args, {
        cwd: opts.cwd,
        env: this.env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsVerbatimArguments: plan.windowsVerbatimArguments,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      child.on("error", (err) => resolve({ code: 127, stdout, stderr: stderr + String(err) }));
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      if (opts.input) child.stdin.end(opts.input);
      else child.stdin.end();
    });
  }

  launch(bin: string, args: string[]): Promise<boolean> {
    return new Promise((resolve) => {
      const child = spawn(bin, args, { env: this.env, stdio: "ignore", shell: false, detached: process.platform !== "win32" });
      const timer = setTimeout(() => resolve(true), LAUNCH_MS);
      const end = (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      };
      child.on("error", () => end(false));
      child.on("exit", (code) => end(code === 0));
      child.unref();
    });
  }
}

/** Test double: records calls, answers from a table. */
export class FakeRunner implements Runner {
  calls: { bin: string; args: string[]; cwd?: string }[] = [];
  constructor(
    private readonly onPath: string[] = [],
    private readonly results: Record<string, RunResult> = {},
  ) {}
  async which(bin: string): Promise<string | null> {
    return this.onPath.includes(bin) ? `/usr/bin/${bin}` : null;
  }
  async run(bin: string, args: string[], opts: { cwd?: string } = {}): Promise<RunResult> {
    this.calls.push({ bin, args, cwd: opts.cwd });
    return this.results[bin] ?? { code: 0, stdout: "", stderr: "" };
  }
  async launch(bin: string, args: string[]): Promise<boolean> {
    return (await this.run(bin, args)).code === 0;
  }
}
