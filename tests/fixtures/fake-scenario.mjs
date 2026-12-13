#!/usr/bin/env node
/**
 * Scenario fixture for execute-level unit tests (Claude stream-json shapes).
 * The scenario is `scenario=<name>` from the model's
 * `extra_args: ["--append-system-prompt", "scenario=<name>"]` (per model, for
 * fallback lists whose members all get the same prompt), else from the prompt
 * on stdin (as every adapter delivers it).
 *
 *   claude-unauth  - replays the stream-json output observed from
 *                    `claude -p --output-format stream-json --verbose` (2.1.280)
 *                    with an empty HOME/CLAUDE_CONFIG_DIR, then exits 1.
 *   grok-unauth    - replays grok 1.0.30 `--output-format streaming-json` unauth output.
 *   print-cwd      - emits the process cwd as a Claude-style result and exits 0.
 *   write-cwd-file - writes marker.txt into cwd, emits the cwd, exits 0.
 *   ok-401-stderr  - emits a valid Claude-style answer, writes an unrelated
 *                    "401 Unauthorized" warning (e.g. from an MCP server) to stderr, exits 0.
 */
import fs from "node:fs";
import path from "node:path";

// Read all of stdin (also drains it so the parent's write never EPIPEs).
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
const systemPrompt = process.argv[process.argv.indexOf("--append-system-prompt") + 1] ?? "";
const scenario = (/^scenario=([\w-]+)$/.exec(systemPrompt) ?? /scenario=([\w-]+)/.exec(prompt))?.[1];

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

switch (scenario) {
  case "claude-unauth":
    emit({ type: "system", subtype: "init", apiKeySource: "none" });
    emit({
      type: "assistant",
      message: {
        model: "<synthetic>",
        role: "assistant",
        type: "message",
        content: [{ type: "text", text: "Not logged in · Please run /login" }],
      },
      error: "authentication_failed",
      is_api_error_message: true,
    });
    emit({
      type: "result",
      subtype: "success",
      is_error: true,
      terminal_reason: "api_error",
      api_error_status: null,
      result: "Not logged in · Please run /login",
    });
    process.exit(1);
    break;
  case "grok-unauth": {
    const msg =
      "Not signed in. To authenticate without a browser, run:\n  grok login --device-code\n\n" +
      "Alternatively, set the XAI_API_KEY environment variable or run `grok login` on a machine with a browser.";
    emit({ type: "error", message: msg });
    process.stderr.write(`Error: ${msg}\n`);
    process.exit(1);
    break;
  }
  case "print-cwd":
    emit({ type: "result", result: process.cwd(), is_error: false });
    process.exit(0);
    break;
  case "write-cwd-file":
    fs.writeFileSync(path.join(process.cwd(), "marker.txt"), "x");
    emit({ type: "result", result: process.cwd(), is_error: false });
    process.exit(0);
    break;
  case "ok-401-stderr":
    process.stderr.write("warning: MCP server 'docs' returned 401 Unauthorized; continuing without it\n");
    emit({ type: "result", result: "hello", is_error: false });
    process.exit(0);
    break;
  case "ok":
    emit({ type: "result", result: "answer from ok", is_error: false });
    process.exit(0);
    break;
  case "claude-quota":
    // Claude Code 2.1.x when the login's 5-hour limit is spent (stream-json, -p).
    emit({ type: "system", subtype: "init", apiKeySource: "none" });
    emit({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: 4102444800, rateLimitType: "five_hour" },
    });
    emit({
      type: "assistant",
      message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your 5-hour limit · resets 1:50pm" }] },
      error: "rate_limit",
      is_api_error_message: true,
    });
    emit({ type: "result", subtype: "success", is_error: true, result: "You've hit your 5-hour limit · resets 1:50pm" });
    process.exit(1);
    break;
  case "text-then-quota":
    // Some answer text streamed, then the limit hit: must not be retried elsewhere.
    emit({ type: "stream_event", event: { delta: { type: "text_delta", text: "partial " } } });
    emit({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "limit reached" });
    process.exit(1);
    break;
  case "cli-error":
    emit({ type: "result", subtype: "success", is_error: true, result: "model overloaded" });
    process.exit(1);
    break;
  default:
    process.stderr.write(`unknown scenario ${scenario}\n`);
    process.exit(2);
}
