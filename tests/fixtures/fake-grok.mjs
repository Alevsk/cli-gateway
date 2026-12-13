#!/usr/bin/env node
process.env.FAKE_CLI_NAME = "grok";
process.env.FAKE_CLI_MODE = process.env.FAKE_CLI_MODE || "streaming-json";
await import("./fake-cli.mjs");
