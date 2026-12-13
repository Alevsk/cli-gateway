#!/usr/bin/env node
process.env.FAKE_CLI_NAME = "opencode";
process.env.FAKE_CLI_MODE = process.env.FAKE_CLI_MODE || "opencode-json";
await import("./fake-cli.mjs");
