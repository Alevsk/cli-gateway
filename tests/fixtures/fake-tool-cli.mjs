#!/usr/bin/env node
// Fake Claude-style JSONL CLI for testing tools/tool_calls end-to-end.
// Reads prompt from stdin (stream-json envelope), checks which turn it is, and emits
// either parallel <tool_call> blocks, plain text, or echoes prompt markers.
import fs from "node:fs";

const raw = fs.readFileSync(0, "utf8");
// Scenario from the model's `extra_args: ["--append-system-prompt", "scenario=<name>"]`
// (a real claude option, so the gateway's extra_args allowlist accepts it).
const systemPrompt = process.argv[process.argv.indexOf("--append-system-prompt") + 1] ?? "";
const mode = /^scenario=(.+)$/.exec(systemPrompt)?.[1] ?? "single-tool";

let prompt = raw;
for (const line of raw.split("\n")) {
  if (!line.trim()) continue;
  try {
    const obj = JSON.parse(line);
    if (obj?.message?.content?.[0]?.text) {
      prompt = obj.message.content[0].text;
    }
  } catch {
    /* raw text */
  }
}

function emit(text, usage) {
  // Stream in small chunks to exercise buffering in routes.ts
  for (let i = 0; i < text.length; i += 17) {
    const chunk = text.slice(i, i + 17);
    process.stdout.write(
      JSON.stringify({
        type: "stream_event",
        event: { delta: { type: "text_delta", text: chunk } },
      }) + "\n",
    );
  }
  const resultEvt = { type: "result", is_error: false, result: text };
  if (usage) resultEvt.usage = usage;
  process.stdout.write(JSON.stringify(resultEvt) + "\n");
}

if (mode === "single-tool") {
  emit(
    'Let me run nmap first.\n<tool_call>\n{"name":"Bash","arguments":{"command":"nmap -sV 10.0.0.1"}}\n</tool_call>',
  );
} else if (mode === "parallel-tools") {
  emit(
    '<tool_call>\n{"name":"Bash","arguments":{"command":"id"}}\n</tool_call>\n<tool_call>\n{"name":"WebFetch","arguments":{"url":"http://example.com"}}\n</tool_call>',
  );
} else if (mode === "xml-invoke") {
  emit(
    'Running via XML.\n<invoke name="Bash">\n<parameter name="command">uname -a</parameter>\n</invoke>\n<invoke name="WebFetch">\n<parameter name="url">https://example.org</parameter>\n</invoke>\n<function_calls>',
  );
} else if (mode === "with-usage") {
  emit("Usage check OK.", {
    input_tokens: 10,
    cache_read_input_tokens: 400,
    cache_creation_input_tokens: 90,
    output_tokens: 25,
  });
} else if (mode === "unauth") {
  process.stdout.write(
    JSON.stringify({
      type: "assistant",
      message: { model: "<synthetic>", content: [{ type: "text", text: "Not logged in · Please run /login" }] },
      error: "authentication_failed",
      is_api_error_message: true,
    }) + "\n",
  );
  process.stdout.write(
    JSON.stringify({ type: "result", is_error: true, result: "Not logged in · Please run /login" }) + "\n",
  );
  process.exit(1);
} else if (mode === "plain-answer") {
  emit("No tools needed; target looks clean.");
} else if (mode === "multi-turn") {
  if (prompt.includes("[TOOL ") && prompt.includes("uid=1000(kali)")) {
    emit("Confirmed user is kali from tool output.");
  } else {
    emit('<tool_call>\n{"name":"Bash","arguments":{"command":"id"}}\n</tool_call>');
  }
}
