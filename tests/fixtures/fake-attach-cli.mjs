#!/usr/bin/env node
// Fake Antigravity-style CLI fixture that inspects `.cli-gateway-attachments`
// inside its cwd and echoes a JSON summary of staged files + cwd path.
import fs from "node:fs";
import path from "node:path";

fs.readFileSync(0, "utf8"); // consume stdin

const cwd = process.cwd();
const attDir = path.join(cwd, ".cli-gateway-attachments");
const files = fs.existsSync(attDir)
  ? fs
      .readdirSync(attDir)
      .sort()
      .map((name) => ({
        name,
        size: fs.statSync(path.join(attDir, name)).size,
      }))
  : [];

const payload = JSON.stringify({ cwd, files });
process.stdout.write(
  JSON.stringify({
    event: "result",
    result: { status: "SUCCESS", response: payload },
  }) + "\n",
);
