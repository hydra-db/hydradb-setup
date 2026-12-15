#!/usr/bin/env node
"use strict";
require("../dist/cli.js").main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (err) => { process.stderr.write(`hydradb: ${err && err.message ? err.message : String(err)}\n`); process.exitCode = 1; },
);
