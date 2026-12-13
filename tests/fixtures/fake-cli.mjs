#!/usr/bin/env node
/**
 * Fake CLI fixture for acceptance tests.
 *
 * Env:
 *   FAKE_CLI_NAME       - adapter label echoed in output (default: fake)
 *   FAKE_CLI_MODE       - stream-json | streaming-json | opencode-json | plain | slow | auth-fail
 *   FAKE_CLI_DELAY_MS   - delay between chunks (default 20)
 *   FAKE_CLI_SLOW_MS    - total runtime for slow mode (default 15000)
 *   FAKE_CLI_ECHO_STDIN - if "1", write a marker file with stdin contents
 *   FAKE_CLI_STDIN_FILE - path to write captured stdin (default /tmp/fake-cli-stdin.txt)
 *
 * Reads prompt from stdin (and/or argv). Emits JSONL events on stdout.
 */
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const name = process.env.FAKE_CLI_NAME || "fake";
const mode = process.env.FAKE_CLI_MODE || "stream-json";
const delay = Number(process.env.FAKE_CLI_DELAY_MS || 20);
const slowMs = Number(process.env.FAKE_CLI_SLOW_MS || 15000);
const echoStdin = process.env.FAKE_CLI_ECHO_STDIN === "1";
const stdinFile = process.env.FAKE_CLI_STDIN_FILE || `/tmp/fake-cli-stdin-${name}.txt`;

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

const stdin = await readStdin();
if (echoStdin) {
  fs.writeFileSync(stdinFile, stdin);
}

// Also capture last argv element as possible prompt (opencode style)
const argvPrompt = process.argv.slice(2).filter((a) => !a.startsWith("-")).pop() || "";

let promptText = stdin;
try {
  const parsed = JSON.parse(stdin.trim().split("\n")[0] || "{}");
  if (parsed?.message?.content?.[0]?.text) promptText = parsed.message.content[0].text;
  else if (parsed?.type === "user" && typeof parsed.text === "string") promptText = parsed.text;
} catch {
  /* plain text stdin */
}
if (!promptText.trim() && argvPrompt) promptText = argvPrompt;

if (mode === "auth-fail") {
  process.stderr.write("Error: authentication required. Please log in.\n");
  process.exit(1);
}

if (mode === "slow") {
  const end = Date.now() + slowMs;
  let i = 0;
  while (Date.now() < end) {
    emit({ type: "content", text: `tick-${i}-${name} `, adapter: name });
    i += 1;
    await sleep(200);
  }
  emit({ type: "result", result: `done-${name}` });
  process.exit(0);
}

const reply = `[${name}] ${promptText.trim() || "empty"}`;
const chunks = chunkString(reply, Math.max(1, Math.ceil(reply.length / 4)));

if (mode === "plain") {
  for (const c of chunks) {
    process.stdout.write(c);
    await sleep(delay);
  }
  process.stdout.write("\n");
  process.exit(0);
}

if (mode === "opencode-json") {
  emit({ type: "step_start", sessionID: "ses_fake", part: { type: "step-start" } });
  for (const c of chunks) {
    emit({ type: "text", part: { type: "text", text: c } });
    await sleep(delay);
  }
  emit({
    type: "step_finish",
    part: { type: "step-finish", reason: "stop", tokens: { input: 0, output: 0 } },
  });
  process.exit(0);
}

if (mode === "streaming-json") {
  // Grok-style
  for (const c of chunks) {
    emit({ type: "text", data: c });
    await sleep(delay);
  }
  emit({ type: "end" });
  process.exit(0);
}

// Default: Claude-like stream-json with partials + result
for (const c of chunks) {
  emit({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: c } },
  });
  await sleep(delay);
}
emit({ type: "result", result: reply, is_error: false });
process.exit(0);

function chunkString(s, n) {
  const out = [];
  const size = Math.ceil(s.length / n);
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out.length ? out : [s];
}
