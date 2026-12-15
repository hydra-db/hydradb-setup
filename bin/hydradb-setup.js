#!/usr/bin/env node
"use strict";
const { needsRestart, restartWithProxy } = require("../dist/proxy.js");
const argv = process.argv.slice(2);
(needsRestart(process.env) ? restartWithProxy(__filename, argv, process.env) : require("../dist/cli.js").main(argv)).then(
  (code) => { process.exitCode = code; },
  (err) => { process.stderr.write(`hydradb: ${err && err.message ? err.message : String(err)}\n`); process.exitCode = 1; },
);
