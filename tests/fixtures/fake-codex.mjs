#!/usr/bin/env node
process.env.FAKE_CLI_NAME = "codex";
process.env.FAKE_CLI_MODE = process.env.FAKE_CLI_MODE || "stream-json";
await import("./fake-cli.mjs");
