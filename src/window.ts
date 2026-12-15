/**
 * The browser sign-in, kept alive across runs.
 *
 * The approval comes back to a listener on this computer. Agents kill a command
 * that runs for long, and signing up can take longer than that: the listener
 * died with the command, the approval went nowhere, and the next run opened a
 * second window. So for an agent the listener runs in a process of its own (the
 * same login command, marked by WAITER_ENV). `login` only watches its state in
 * ~/.hydradb/browser-login.json, and running it again watches the same window.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { configDir, type Env } from "./config";
import { sameTarget, type DeviceTarget } from "./device";
import { readText, writeAtomic } from "./fsutil";

export const WAITER_ENV = "HYDRADB_LOGIN_WAITER";
/** How long the window can be approved. */
export const WINDOW_MS = 10 * 60_000;
/** How long the waiter may take to open the window before `login` does it itself. */
const START_MS = 10_000;
const CHECK_MS = 250;

export type WindowState = {
  target: DeviceTarget;
  pid: number;
  expires_at: number;
  /** open: waiting for the user. no_browser: nothing could be opened here. */
  status: "open" | "no_browser" | "done" | "failed";
  error?: string;
};

/** The window is open and not answered yet; running the same command again goes on waiting. */
export class WindowPending extends Error {
  constructor() {
    super("Waiting for the user to approve in the browser.");
    this.name = "WindowPending";
  }
}

/** No browser could be opened here. */
export class NoBrowser extends Error {}

const stateFile = (env: Env) => path.join(configDir(env), "browser-login.json");

export function writeWindow(env: Env, state: WindowState): void {
  fs.mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
  writeAtomic(stateFile(env), JSON.stringify(state, null, 2) + "\n", 0o600);
}

export function clearWindow(env: Env): void {
  fs.rmSync(stateFile(env), { force: true });
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The window of this sign-in, if one is open or was answered while nobody watched. */
export function readWindow(env: Env, target: DeviceTarget, now = Date.now()): WindowState | null {
  try {
    const s = JSON.parse(readText(stateFile(env)) ?? "null") as WindowState | null;
    if (!s?.target || !sameTarget(s.target, target) || s.expires_at < now) return null;
    return s.status === "open" && !alive(s.pid) ? null : s;
  } catch {
    return null;
  }
}

/** Run this same command as the waiter: its own process group, so it outlives a killed `login`. */
export function spawnWaiter(env: Env): void {
  const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
    env: { ...env, [WAITER_ENV]: "1" },
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => undefined);
  child.unref();
}

/**
 * Have the waiter open the window, or find the one that is open, and watch it.
 * "done": the sign-in is saved. "no_browser": use a link and a code.
 * "no_waiter": a process can't be left running here, so wait in this one.
 */
export async function watchWindow(
  env: Env,
  target: DeviceTarget,
  o: { start: () => void; log: (line: string) => void; timeoutMs: number },
): Promise<"done" | "no_browser" | "no_waiter"> {
  let state = readWindow(env, target);
  if (state?.status === "open") o.log("The browser window from the last run is still waiting for approval. No new window was opened.");
  if (!state) {
    clearWindow(env);
    o.start();
    const until = Date.now() + START_MS;
    while (!(state = readWindow(env, target))) {
      if (Date.now() > until) return "no_waiter";
      await new Promise((r) => setTimeout(r, CHECK_MS));
    }
    if (state.status === "open") o.log("Opened your browser to approve the HydraDB setup tool. Waiting for approval…");
  }
  const until = Date.now() + o.timeoutMs;
  while (state?.status === "open") {
    if (Date.now() > until) throw new WindowPending();
    await new Promise((r) => setTimeout(r, CHECK_MS));
    state = readWindow(env, target);
  }
  clearWindow(env);
  if (!state) throw new Error("The sign-in stopped before it was approved. Run login again.");
  if (state.status === "failed") throw new Error(state.error);
  return state.status === "done" ? "done" : "no_browser";
}
