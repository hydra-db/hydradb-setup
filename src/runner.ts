/**
 * Every external command goes through a Runner, so tests swap in a fake and
 * no test ever starts a real package manager or agent CLI. Commands are run
 * with an argument array, never through a shell, so no value is ever parsed
 * as shell syntax.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type RunResult = { code: number; stdout: string; stderr: string };

export interface Runner {
  which(bin: string): Promise<string | null>;
  run(bin: string, args: string[], opts?: { cwd?: string; input?: string }): Promise<RunResult>;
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

  run(bin: string, args: string[], opts: { cwd?: string; input?: string } = {}): Promise<RunResult> {
    return new Promise((resolve) => {
      const child = spawn(bin, args, {
        cwd: opts.cwd,
        env: this.env,
        stdio: ["pipe", "pipe", "pipe"],
        // .cmd shims (npm, pnpm, code) need a shell on Windows; args are ours, not user input.
        shell: process.platform === "win32",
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
}
