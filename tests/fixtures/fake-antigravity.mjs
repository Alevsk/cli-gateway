#!/usr/bin/env node
process.env.FAKE_CLI_NAME = "antigravity";
process.env.FAKE_CLI_MODE = process.env.FAKE_CLI_MODE || "stream-json";
await import("./fake-cli.mjs");
