import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { login } from "../src/login";
import { behindProxy, needsRestart, nodeCanUseProxy, restartWithProxy } from "../src/proxy";
import { FakeRunner } from "../src/runner";
import { sandbox } from "./helpers";

test("restarts only behind a proxy, once, and where Node supports it", () => {
  assert.equal(needsRestart({}, "22.21.0"), false);
  assert.equal(needsRestart({ HTTPS_PROXY: "http://p:1" }, "22.21.0"), true);
  assert.equal(needsRestart({ https_proxy: "http://p:1", NODE_USE_ENV_PROXY: "1" }, "22.21.0"), false);
  assert.equal(behindProxy({ HTTPS_PROXY: "" }), false);
  assert.deepEqual(["18.20.0", "20.20.2", "22.20.0", "22.21.0", "24.4.0", "24.5.0", "25.0.0"].map((v) => nodeCanUseProxy(v)), [false, false, false, true, false, true, true]);
});

test("the restarted command goes through the proxy and keeps its exit code", { skip: !nodeCanUseProxy() }, async (t) => {
  const s = sandbox();
  const asked: string[] = [];
  const proxy = http.createServer((req, res) => {
    asked.push(req.url ?? "");
    res.end("ok");
  });
  // Plain http is proxied as an absolute URL by some versions and as CONNECT by others.
  proxy.on("connect", (req, socket) => {
    asked.push(req.url ?? "");
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    proxy.close();
    s.cleanup();
  });
  const script = path.join(s.dir, "ask.js");
  fs.writeFileSync(script, `fetch("http://hydradb.invalid/x").catch(() => {}).then(() => { process.exitCode = process.argv[2] === "a b" ? 2 : 9; });`);
  const env = { PATH: process.env.PATH, HTTP_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` };
  assert.equal(await restartWithProxy(script, ["a b"], env), 2);
  assert.equal(asked.length, 1);
  assert.match(asked[0]!, /hydradb\.invalid/);
});

test("a cloud agent that can't reach HydraDB is told which hosts to allow", async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const blocked = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(
    login({ env: s.env, fetchFn: blocked, runner: new FakeRunner([]), log: () => {}, noBrowser: true }),
    /Could not reach dashboard\.hydradb\.com and api\.hydradb\.com.*allow \*\.hydradb\.com/,
  );
});
