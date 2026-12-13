import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatRequestPrompt,
  normalizeChatRequest,
  serializeMessagesFallback,
} from "../../src/normalization/request.js";
import {
  buildToolSchemaMap,
  buildToolSystemPrompt,
  extractToolCalls,
  hasActiveTools,
  resolveAllowedToolNames,
} from "../../src/normalization/tools.js";
import { buildNonStreamingResponse, buildSseChunk } from "../../src/normalization/response.js";
import { createRequestListener } from "../../src/server/routes.js";
import { ModelRegistry } from "../../src/config/models.js";
import { GatewayError, type AppConfig, type ToolDefinition } from "../../src/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const toolFixture = path.resolve(here, "../fixtures/fake-tool-cli.mjs");

const sampleTools: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "Bash",
      description: "Execute a shell command",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "WebFetch",
      description: "Fetch a URL",
      parameters: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
    },
  },
];

describe("normalizeChatRequest with tools", () => {
  it("parses tools, tool_choice, assistant tool_calls, and tool result messages", () => {
    const req = normalizeChatRequest({
      model: "claude-cli",
      tools: sampleTools,
      tool_choice: "auto",
      messages: [
        { role: "system", content: "You are a pentester." },
        { role: "user", content: "Check host." },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_abc",
              type: "function",
              function: { name: "Bash", arguments: '{"command":"id"}' },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_abc",
          name: "Bash",
          content: "uid=1000(kali)",
        },
      ],
    });

    expect(req.tools).toHaveLength(2);
    expect(req.toolChoice).toBe("auto");
    expect(req.messages[2]!.content).toBe("");
    expect(req.messages[2]!.tool_calls).toEqual([
      {
        id: "call_abc",
        type: "function",
        function: { name: "Bash", arguments: '{"command":"id"}' },
      },
    ]);
    expect(req.messages[3]!.tool_call_id).toBe("call_abc");
    expect(req.messages[3]!.name).toBe("Bash");
  });

  it("validates malformed tools and tool_choice", () => {
    expect(() =>
      normalizeChatRequest({
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        tools: "not-an-array",
      }),
    ).toThrow(GatewayError);

    expect(() =>
      normalizeChatRequest({
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "code_interpreter" }],
      }),
    ).toThrow(GatewayError);

    expect(() =>
      normalizeChatRequest({
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        tool_choice: "bogus",
      }),
    ).toThrow(GatewayError);
  });

  it("supports specific function tool_choice", () => {
    const req = normalizeChatRequest({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools: sampleTools,
      tool_choice: { type: "function", function: { name: "Bash" } },
    });
    expect(req.toolChoice).toEqual({ type: "function", function: { name: "Bash" } });
    expect(hasActiveTools(req)).toBe(true);
  });

  it("treats tool_choice='none' as inactive tools", () => {
    const req = normalizeChatRequest({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools: sampleTools,
      tool_choice: "none",
    });
    expect(hasActiveTools(req)).toBe(false);
    expect(formatRequestPrompt(req)).toBe("[USER]\nhi");
  });
});

describe("prompt serialization with tools", () => {
  it("injects tool protocol and schemas when tools are active", () => {
    const prompt = formatRequestPrompt({
      model: "claude-cli",
      stream: false,
      tools: sampleTools,
      toolChoice: "required",
      messages: [{ role: "user", content: "Run whoami" }],
    });
    expect(prompt).toContain("# External Tool Calling Protocol");
    expect(prompt).toContain("### Bash");
    expect(prompt).toContain("### WebFetch");
    expect(prompt).toContain("MUST call at least one tool");
    expect(prompt).toContain("[USER]\nRun whoami");
  });

  it("serializes multi-turn assistant tool_calls and tool results", () => {
    const s = serializeMessagesFallback([
      { role: "user", content: "Check user" },
      {
        role: "assistant",
        content: "Running id.",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "Bash", arguments: '{"command":"id"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", name: "Bash", content: "uid=1000(kali)" },
    ]);
    expect(s).toContain("[ASSISTANT]\nRunning id.\n<tool_call>");
    expect(s).toContain('{"name":"Bash","arguments":{"command":"id"}}');
    expect(s).toContain("[TOOL name=Bash id=call_1]\nuid=1000(kali)");
  });

  it("mentions required function name for named tool_choice", () => {
    const sys = buildToolSystemPrompt(sampleTools, {
      type: "function",
      function: { name: "WebFetch" },
    });
    expect(sys).toContain("MUST call the tool `WebFetch`");
  });
});

describe("extractToolCalls", () => {
  const allowed = new Set(["Bash", "WebFetch", "list_assets"]);

  it("extracts a single tool call and preserves preceding prose", () => {
    const res = extractToolCalls(
      'Checking open ports.\n<tool_call>\n{"name": "Bash", "arguments": {"command": "nmap 10.0.0.1"}}\n</tool_call>',
      allowed,
    );
    expect(res.content).toBe("Checking open ports.");
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]!.id).toMatch(/^call_[0-9a-f]{24}$/);
    expect(res.toolCalls[0]!.type).toBe("function");
    expect(res.toolCalls[0]!.function.name).toBe("Bash");
    expect(JSON.parse(res.toolCalls[0]!.function.arguments)).toEqual({ command: "nmap 10.0.0.1" });
  });

  it("extracts multiple parallel tool calls", () => {
    const res = extractToolCalls(
      '<tool_call>{"name":"Bash","arguments":{"command":"id"}}</tool_call>\n<tool_call>{"name":"WebFetch","arguments":{"url":"http://a"}}</tool_call>',
      allowed,
    );
    expect(res.content).toBe("");
    expect(res.toolCalls).toHaveLength(2);
    expect(res.toolCalls.map((t) => t.function.name)).toEqual(["Bash", "WebFetch"]);
    expect(res.toolCalls[0]!.id).not.toBe(res.toolCalls[1]!.id);
  });

  it("handles fenced JSON inside <tool_call>, array of calls, and empty args", () => {
    const res = extractToolCalls(
      '<tool_call>\n```json\n[{"name":"list_assets"},{"name":"Bash","parameters":{"command":"ls"}}]\n```\n</tool_call>',
      allowed,
    );
    expect(res.toolCalls).toHaveLength(2);
    expect(res.toolCalls[0]!.function).toEqual({ name: "list_assets", arguments: "{}" });
    expect(res.toolCalls[1]!.function).toEqual({
      name: "Bash",
      arguments: '{"command":"ls"}',
    });
  });

  it("ignores unknown tool names and malformed JSON", () => {
    const raw =
      'Example: <tool_call>{"name":"NotATool","arguments":{}}</tool_call> and <tool_call>{bad json</tool_call>';
    const res = extractToolCalls(raw, allowed);
    expect(res.toolCalls).toHaveLength(0);
    expect(res.content).toBe(raw);
  });

  it("handles truncated trailing <tool_call> without closing tag", () => {
    const res = extractToolCalls(
      'Starting scan.\n<tool_call>\n{"name":"Bash","arguments":{"command":"whoami"}}',
      allowed,
    );
    expect(res.content).toBe("Starting scan.");
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]!.function.name).toBe("Bash");
  });

  it("falls back to strict fenced JSON for an allowed tool without tags, while ignoring arbitrary JSON", () => {
    const matched = extractToolCalls(
      'Running command:\n```json\n{"name":"Bash","arguments":{"command":"uname -a"}}\n```',
      allowed,
    );
    expect(matched.toolCalls).toHaveLength(1);
    expect(matched.content).toBe("Running command:");

    const ignored = extractToolCalls(
      'Server returned:\n```json\n{"name":"Bash","arguments":{},"status":200}\n```',
      allowed,
    );
    expect(ignored.toolCalls).toHaveLength(0);
  });

  it("extracts Anthropic XML <invoke>/<parameter> calls with schema-aware coercion", () => {
    const xmlTools: ToolDefinition[] = [
      {
        type: "function",
        function: {
          name: "ExecuteExtraTool",
          parameters: {
            type: "object",
            properties: {
              tool_name: { type: "string" },
              params: { type: "object" },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "spawn_task",
          parameters: {
            type: "object",
            properties: {
              task_id: { type: "string" },
              timeout_seconds: { type: "integer" },
              source_task_ids: { type: "array" },
              dry_run: { type: "boolean" },
            },
          },
        },
      },
      { type: "function", function: { name: "list_tasks" } },
    ];
    const allowedXml = new Set(xmlTools.map((t) => t.function.name));
    const schemas = buildToolSchemaMap(xmlTools);

    const raw = [
      "Task 18 is paused. Rewriting AIST-40:",
      "",
      '<function_calls>',
      '<invoke name="ExecuteExtraTool">',
      '<parameter name="tool_name">mcp__paprika__kanban_update</parameter>',
      '<parameter name="params">{"id":"AIST-40","expected_version":1}</parameter>',
      "</invoke>",
      '<antml:invoke name="spawn_task">',
      '<antml:parameter name="task_id">18</antml:parameter>',
      '<antml:parameter name="timeout_seconds">21600</antml:parameter>',
      '<antml:parameter name="source_task_ids">["2","10"]</antml:parameter>',
      '<antml:parameter name="dry_run">false</antml:parameter>',
      "</antml:invoke>",
      '<invoke name="list_tasks">',
      "</invoke>",
      "</function_calls>",
      "<function_calls>",
    ].join("\n");

    const res = extractToolCalls(raw, allowedXml, schemas);
    expect(res.content).toBe("Task 18 is paused. Rewriting AIST-40:");
    expect(res.toolCalls).toHaveLength(3);
    expect(res.toolCalls[0]!.function.name).toBe("ExecuteExtraTool");
    expect(JSON.parse(res.toolCalls[0]!.function.arguments)).toEqual({
      tool_name: "mcp__paprika__kanban_update",
      params: { id: "AIST-40", expected_version: 1 },
    });
    expect(res.toolCalls[1]!.function.name).toBe("spawn_task");
    expect(JSON.parse(res.toolCalls[1]!.function.arguments)).toEqual({
      task_id: "18", // preserved as string because schema type is "string"
      timeout_seconds: 21600,
      source_task_ids: ["2", "10"],
      dry_run: false,
    });
    expect(res.toolCalls[2]!.function).toEqual({ name: "list_tasks", arguments: "{}" });
  });

  it("recovers unescaped newlines in JSON strings and truncated second parallel call", () => {
    const raw =
      '<tool_call>{"name":"Bash","arguments":{"command":"echo line1\necho line2"}}</tool_call>\n' +
      '<tool_call>{"name":"WebFetch","arguments":{"url":"http://example.com"}}';
    const res = extractToolCalls(raw, allowed);
    expect(res.toolCalls).toHaveLength(2);
    expect(JSON.parse(res.toolCalls[0]!.function.arguments)).toEqual({
      command: "echo line1\necho line2",
    });
    expect(JSON.parse(res.toolCalls[1]!.function.arguments)).toEqual({
      url: "http://example.com",
    });
  });

  it("handles fenced JSON arrays with parameter aliases and normalizes invalid string args to {}", () => {
    const res = extractToolCalls(
      '```json\r\n[{"name":"Bash","parameters":{"command":"ls"}},{"name":"list_assets","input":"not-valid-json"}]\r\n```',
      allowed,
    );
    expect(res.toolCalls).toHaveLength(2);
    expect(JSON.parse(res.toolCalls[0]!.function.arguments)).toEqual({ command: "ls" });
    expect(res.toolCalls[1]!.function.arguments).toBe("{}");
  });

  it("restricts allowedToolNames when tool_choice forces a specific function", () => {
    const allowedForced = resolveAllowedToolNames({
      tools: sampleTools,
      toolChoice: { type: "function", function: { name: "WebFetch" } },
    });
    expect(allowedForced).toEqual(new Set(["WebFetch"]));
    const res = extractToolCalls(
      '<tool_call>{"name":"Bash","arguments":{"command":"id"}}</tool_call>',
      allowedForced,
    );
    expect(res.toolCalls).toHaveLength(0);
  });

  it("accepts role='developer' and max_completion_tokens", () => {
    const req = normalizeChatRequest({
      model: "claude-cli",
      max_completion_tokens: 4096,
      messages: [
        { role: "developer", content: "Follow strict JSON." },
        { role: "user", content: "Hi" },
      ],
    });
    expect(req.maxTokens).toBe(4096);
    expect(serializeMessagesFallback(req.messages)).toBe("[SYSTEM]\nFollow strict JSON.\n[USER]\nHi");
  });
});

describe("response builders with tool_calls", () => {
  it("sets finish_reason='tool_calls' and content=null when only tool calls exist", () => {
    const resp = buildNonStreamingResponse({
      id: "id-1",
      model: "claude-cli",
      content: null,
      toolCalls: [
        { id: "call_1", type: "function", function: { name: "Bash", arguments: '{"command":"id"}' } },
      ],
    });
    expect(resp.choices[0]!.finish_reason).toBe("tool_calls");
    expect(resp.choices[0]!.message.content).toBeNull();
    expect(resp.choices[0]!.message.tool_calls).toHaveLength(1);
  });

  it("formats SSE delta.tool_calls chunks", () => {
    const chunk = buildSseChunk({
      id: "id-1",
      model: "claude-cli",
      created: 1,
      toolCalls: [{ index: 0, id: "call_1", type: "function", function: { name: "Bash", arguments: "" } }],
    });
    const parsed = JSON.parse(chunk.slice(6).trim());
    expect(parsed.choices[0].delta.tool_calls[0].id).toBe("call_1");
    expect(parsed.choices[0].delta.tool_calls[0].function.name).toBe("Bash");
  });
});

describe("HTTP end-to-end tool_calls (streaming and non-streaming)", () => {
  let srv: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const appCfg: AppConfig = {
      sandboxes: {},
      fallbacks: {},
      server: {
        host: "127.0.0.1",
        port: 0,
        request_body_limit_bytes: 1_048_576,
        max_output_bytes: 1_048_576,
        kill_grace_seconds: 1,
        queue_size: 8,
        debug_log_prompts: false,
        fallback_cooldown_seconds: 300,
      },
      models: {
        "single-tool": {
          adapter: "claude",
          executable: toolFixture,
          tools: "none",
          extra_args: ["--append-system-prompt", "scenario=single-tool"],
          timeout_seconds: 15,
          max_concurrency: 2,
        },
        "parallel-tools": {
          adapter: "claude",
          executable: toolFixture,
          tools: "none",
          extra_args: ["--append-system-prompt", "scenario=parallel-tools"],
          timeout_seconds: 15,
          max_concurrency: 2,
        },
        "plain-answer": {
          adapter: "claude",
          executable: toolFixture,
          tools: "none",
          extra_args: ["--append-system-prompt", "scenario=plain-answer"],
          timeout_seconds: 15,
          max_concurrency: 2,
        },
        "multi-turn": {
          adapter: "claude",
          executable: toolFixture,
          tools: "none",
          extra_args: ["--append-system-prompt", "scenario=multi-turn"],
          timeout_seconds: 15,
          max_concurrency: 2,
        },
      },
    };
    const registry = new ModelRegistry(appCfg.models, appCfg.server.queue_size);
    srv = http.createServer(createRequestListener(appCfg, registry));
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("returns structured tool_calls in non-streaming mode", async () => {
    const resp = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "single-tool",
        stream: false,
        tools: sampleTools,
        messages: [{ role: "user", content: "Scan 10.0.0.1" }],
      }),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      choices: Array<{
        finish_reason: string;
        message: { content: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> };
      }>;
    };
    expect(body.choices[0]!.finish_reason).toBe("tool_calls");
    expect(body.choices[0]!.message.content).toBe("Let me run nmap first.");
    expect(body.choices[0]!.message.tool_calls).toHaveLength(1);
    expect(body.choices[0]!.message.tool_calls![0]!.function.name).toBe("Bash");
    expect(JSON.parse(body.choices[0]!.message.tool_calls![0]!.function.arguments)).toEqual({
      command: "nmap -sV 10.0.0.1",
    });
  });

  it("streams parallel tool_calls in OpenAI SSE delta format", async () => {
    const resp = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "parallel-tools",
        stream: true,
        tools: sampleTools,
        messages: [{ role: "user", content: "Run id and fetch example.com" }],
      }),
    });
    expect(resp.status).toBe(200);
    const raw = await resp.text();
    const frames = raw
      .split("\n\n")
      .map((f) => f.trim())
      .filter((f) => f.startsWith("data: "))
      .map((f) => f.slice(6));
    expect(frames[frames.length - 1]).toBe("[DONE]");

    const chunks = frames.slice(0, -1).map((d) => JSON.parse(d));
    const tcDeltas = chunks.flatMap((c) => c.choices[0].delta.tool_calls ?? []);
    // 2 calls x 2 chunks (start + arguments) = 4 delta entries
    expect(tcDeltas).toHaveLength(4);
    expect(tcDeltas[0].index).toBe(0);
    expect(tcDeltas[0].function.name).toBe("Bash");
    expect(JSON.parse(tcDeltas[1].function.arguments)).toEqual({ command: "id" });
    expect(tcDeltas[2].index).toBe(1);
    expect(tcDeltas[2].function.name).toBe("WebFetch");
    expect(JSON.parse(tcDeltas[3].function.arguments)).toEqual({ url: "http://example.com" });

    const lastChunk = chunks[chunks.length - 1];
    expect(lastChunk.choices[0].finish_reason).toBe("tool_calls");
  });

  it("returns plain text with finish_reason='stop' when no tool is called", async () => {
    const resp = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "plain-answer",
        stream: true,
        tools: sampleTools,
        messages: [{ role: "user", content: "Summarize" }],
      }),
    });
    const raw = await resp.text();
    const frames = raw
      .split("\n\n")
      .map((f) => f.trim())
      .filter((f) => f.startsWith("data: ") && f !== "data: [DONE]")
      .map((f) => JSON.parse(f.slice(6)));
    const text = frames.map((c) => c.choices[0].delta.content ?? "").join("");
    expect(text).toBe("No tools needed; target looks clean.");
    expect(frames[frames.length - 1].choices[0].finish_reason).toBe("stop");
  });

  it("completes a multi-turn tool call -> tool result -> final answer cycle", async () => {
    // Turn 1: model requests Bash(id)
    const r1 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "multi-turn",
        stream: false,
        tools: sampleTools,
        messages: [{ role: "user", content: "Who am I?" }],
      }),
    });
    const b1 = (await r1.json()) as {
      choices: Array<{
        finish_reason: string;
        message: {
          content: string | null;
          tool_calls: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
        };
      }>;
    };
    expect(b1.choices[0]!.finish_reason).toBe("tool_calls");
    const call = b1.choices[0]!.message.tool_calls[0]!;
    expect(call.function.name).toBe("Bash");

    // Turn 2: feed back assistant tool_calls + tool output
    const r2 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "multi-turn",
        stream: false,
        tools: sampleTools,
        messages: [
          { role: "user", content: "Who am I?" },
          { role: "assistant", content: b1.choices[0]!.message.content, tool_calls: [call] },
          { role: "tool", tool_call_id: call.id, name: "Bash", content: "uid=1000(kali)" },
        ],
      }),
    });
    const b2 = (await r2.json()) as {
      choices: Array<{ finish_reason: string; message: { content: string; tool_calls?: unknown } }>;
    };
    expect(b2.choices[0]!.finish_reason).toBe("stop");
    expect(b2.choices[0]!.message.tool_calls).toBeUndefined();
    expect(b2.choices[0]!.message.content).toBe("Confirmed user is kali from tool output.");
  });
});
