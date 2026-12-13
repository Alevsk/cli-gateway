#!/usr/bin/env node
process.env.FAKE_CLI_NAME = process.env.FAKE_CLI_NAME || "slow";
process.env.FAKE_CLI_MODE = "slow";
await import("./fake-cli.mjs");
