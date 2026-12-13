import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequestListener, isRequestAuthorized } from "../../src/server/routes.js";
import { ModelRegistry } from "../../src/config/models.js";
import { normalizeAnthropicRequest } from "../../src/normalization/anthropic.js";
import { normalizeResponsesRequest } from "../../src/normalization/responses.js";
import type { AppConfig } from "../../src/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const toolFixture = path.resolve(here, "../fixtures/fake-tool-cli.mjs");

const anthropicTools = [
  {
    name: "Bash",
    description: "Execute a shell command",
    input_schema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
  {
    name: "WebFetch",
    description: "Fetch a URL",
    input_schema: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
  },
];

const responsesTools = [
  {
    type: "function",
    name: "Bash",
    description: "Execute a shell command",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
  {
    type: "function",
    name: "WebFetch",
    description: "Fetch a URL",
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
  },
];

function parseNamedSse(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
  const out: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const frame of raw.split("\n\n")) {
    const lines = frame.split("\n").map((l) => l.trim()).filter(Boolean);
    let event = "";
    let data = "";
    for (const line of lines) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (data && data !== "[DONE]") {
      out.push({ event, data: JSON.parse(data) as Record<string, unknown> });
    }
  }
  return out;
}

describe("request auth (Bearer and x-api-key)", () => {
  it("accepts either Authorization Bearer or Anthropic x-api-key", () => {
    expect(isRequestAuthorized({}, "secret")).toBe(false);
    expect(isRequestAuthorized({ authorization: "Bearer secret" }, "secret")).toBe(true);
    expect(isRequestAuthorized({ "x-api-key": "secret" }, "secret")).toBe(true);
    expect(isRequestAuthorized({ "x-api-key": "wrong" }, "secret")).toBe(false);
  });
});

describe("format normalizers", () => {
  it("normalizes Anthropic Messages requests with system blocks, tool_use, and tool_result", () => {
    const req = normalizeAnthropicRequest({
      model: "claude-cli",
      max_tokens: 1024,
      system: [{ type: "text", text: "System rules." }],
      tools: anthropicTools,
      tool_choice: { type: "tool", name: "Bash" },
      messages: [
        { role: "user", content: "Who am I?" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Checking..." },
            { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "id" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "uid=1000(kali)" }] },
          ],
        },
      ],
    });
    expect(req.messages[0]).toEqual({ role: "system", content: "System rules." });
    expect(req.messages[2]!.tool_calls).toHaveLength(1);
    expect(req.messages[2]!.tool_calls![0]!.id).toBe("toolu_1");
    expect(req.messages[3]).toEqual({
      role: "tool",
      tool_call_id: "toolu_1",
      content: "uid=1000(kali)",
    });
    expect(req.toolChoice).toEqual({ type: "function", function: { name: "Bash" } });
  });

  it("normalizes OpenAI Responses requests with instructions, function_call, and function_call_output", () => {
    const req = normalizeResponsesRequest({
      model: "claude-cli",
      instructions: "Be concise.",
      max_output_tokens: 2048,
      tools: responsesTools,
      tool_choice: { type: "function", name: "Bash" },
      input: [
        { role: "user", content: "Run id" },
        { role: "assistant", content: "Running id." },
        { type: "function_call", call_id: "call_r1", name: "Bash", arguments: '{"command":"id"}' },
        { type: "function_call_output", call_id: "call_r1", output: "uid=1000(kali)" },
      ],
    });
    expect(req.maxTokens).toBe(2048);
    expect(req.messages[0]).toEqual({ role: "system", content: "Be concise." });
    expect(req.messages[2]!.role).toBe("assistant");
    expect(req.messages[2]!.tool_calls![0]!.id).toBe("call_r1");
    expect(req.messages[3]).toEqual({
      role: "tool",
      tool_call_id: "call_r1",
      content: "uid=1000(kali)",
    });
  });
});

describe("Multi-format HTTP end-to-end (/v1/messages, /v1/responses, /v1/chat/completions)", () => {
  let srv: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const appCfg: AppConfig = {
      sandboxes: {},
      fallbacks: {},
      server: {
        host: "127.0.0.1",
        port: 0,
        request_body_limit_bytes: 16_777_216,
        max_output_bytes: 1_048_576,
        kill_grace_seconds: 1,
        queue_size: 8,
        debug_log_prompts: false,
        fallback_cooldown_seconds: 300,
        api_key: "test-gw-key",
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
        "xml-invoke": {
          adapter: "claude",
          executable: toolFixture,
          tools: "none",
          extra_args: ["--append-system-prompt", "scenario=xml-invoke"],
          timeout_seconds: 15,
          max_concurrency: 2,
        },
        "with-usage": {
          adapter: "claude",
          executable: toolFixture,
          tools: "none",
          extra_args: ["--append-system-prompt", "scenario=with-usage"],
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
        unauth: {
          adapter: "claude",
          executable: toolFixture,
          tools: "none",
          extra_args: ["--append-system-prompt", "scenario=unauth"],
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

  it("serves Anthropic /v1/messages and /v1/v1/messages non-streaming with tool_use", async () => {
    const resp = await fetch(`${baseUrl}/v1/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "test-gw-key" },
      body: JSON.stringify({
        model: "single-tool",
        max_tokens: 1024,
        tools: anthropicTools,
        messages: [{ role: "user", content: "Scan" }],
      }),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      type: string;
      stop_reason: string;
      content: Array<{ type: string; text?: string; name?: string; input?: Record<string, unknown> }>;
    };
    expect(body.type).toBe("message");
    expect(body.stop_reason).toBe("tool_use");
    expect(body.content).toHaveLength(2);
    expect(body.content[0]).toEqual({ type: "text", text: "Let me run nmap first." });
    expect(body.content[1]!.type).toBe("tool_use");
    expect(body.content[1]!.name).toBe("Bash");
    expect(body.content[1]!.input).toEqual({ command: "nmap -sV 10.0.0.1" });
  });

  it("streams Anthropic /v1/messages with parallel tool_use and multi-turn completion", async () => {
    const resp = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "test-gw-key" },
      body: JSON.stringify({
        model: "xml-invoke",
        max_tokens: 1024,
        stream: true,
        tools: anthropicTools,
        messages: [{ role: "user", content: "Run both" }],
      }),
    });
    expect(resp.status).toBe(200);
    const events = parseNamedSse(await resp.text());
    expect(events[0]!.event).toBe("message_start");
    const toolStarts = events.filter(
      (e) =>
        e.event === "content_block_start" &&
        (e.data.content_block as { type?: string })?.type === "tool_use",
    );
    expect(toolStarts).toHaveLength(2);
    expect((toolStarts[0]!.data.content_block as { name: string }).name).toBe("Bash");
    expect((toolStarts[1]!.data.content_block as { name: string }).name).toBe("WebFetch");
    const msgDelta = events.find((e) => e.event === "message_delta");
    expect((msgDelta?.data.delta as { stop_reason: string })?.stop_reason).toBe("tool_use");
    expect(events.at(-1)!.event).toBe("message_stop");
  });

  it("serves OpenAI Responses /v1/responses non-streaming and streaming with function_call", async () => {
    const resp = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-gw-key" },
      body: JSON.stringify({
        model: "parallel-tools",
        instructions: "Pentest carefully.",
        tools: responsesTools,
        input: "Check id and example.com",
      }),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      object: string;
      status: string;
      output: Array<{ type: string; name?: string; call_id?: string; arguments?: string }>;
    };
    expect(body.object).toBe("response");
    expect(body.status).toBe("completed");
    const calls = body.output.filter((o) => o.type === "function_call");
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.name)).toEqual(["Bash", "WebFetch"]);

    // Streaming Responses API
    const sResp = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-gw-key" },
      body: JSON.stringify({
        model: "single-tool",
        stream: true,
        tools: responsesTools,
        input: [{ role: "user", content: "Scan" }],
      }),
    });
    expect(sResp.status).toBe(200);
    const events = parseNamedSse(await sResp.text());
    expect(events[0]!.event).toBe("response.created");
    expect(events.some((e) => e.event === "response.output_text.delta")).toBe(true);
    expect(
      events.some(
        (e) =>
          e.event === "response.output_item.added" &&
          (e.data.item as { type?: string })?.type === "function_call",
      ),
    ).toBe(true);
    expect(events.some((e) => e.event === "response.function_call_arguments.delta")).toBe(true);
    expect(events.at(-1)!.event).toBe("response.completed");
  });

  it("forwards real Claude CLI token usage across OpenAI, Anthropic, and Responses formats", async () => {
    // OpenAI
    const rOai = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-gw-key" },
      body: JSON.stringify({ model: "with-usage", messages: [{ role: "user", content: "hi" }] }),
    });
    const bOai = (await rOai.json()) as {
      usage: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens: number } };
    };
    expect(bOai.usage.prompt_tokens).toBe(500);
    expect(bOai.usage.completion_tokens).toBe(25);
    expect(bOai.usage.prompt_tokens_details?.cached_tokens).toBe(400);

    // Anthropic
    const rAnt = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "test-gw-key" },
      body: JSON.stringify({ model: "with-usage", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
    });
    const bAnt = (await rAnt.json()) as {
      usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number };
    };
    expect(bAnt.usage).toEqual({
      input_tokens: 10,
      output_tokens: 25,
      cache_read_input_tokens: 400,
      cache_creation_input_tokens: 90,
    });

    // Responses
    const rRes = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-gw-key" },
      body: JSON.stringify({ model: "with-usage", input: "hi" }),
    });
    const bRes = (await rRes.json()) as {
      usage: { input_tokens: number; output_tokens: number; input_tokens_details: { cached_tokens: number } };
    };
    expect(bRes.usage.input_tokens).toBe(500);
    expect(bRes.usage.output_tokens).toBe(25);
    expect(bRes.usage.input_tokens_details.cached_tokens).toBe(400);
  });

  it("defers SSE headers so fast CLI auth failures return HTTP 401 JSON instead of 200 SSE", async () => {
    const rOai = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-gw-key" },
      body: JSON.stringify({
        model: "unauth",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(rOai.status).toBe(401);
    const errOai = (await rOai.json()) as { error: { type: string } };
    expect(errOai.error.type).toBe("authentication_error");

    const rAnt = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "test-gw-key" },
      body: JSON.stringify({
        model: "unauth",
        stream: true,
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(rAnt.status).toBe(401);
    const errAnt = (await rAnt.json()) as { type: string; error: { type: string } };
    expect(errAnt.type).toBe("error");
    expect(errAnt.error.type).toBe("authentication_error");
  });

  it("serves /v1/v1/models with x-api-key auth for Anthropic clients with /v1 base URL", async () => {
    const resp = await fetch(`${baseUrl}/v1/v1/models`, {
      headers: { "x-api-key": "test-gw-key" },
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { data: Array<{ id: string }> };
    expect(body.data.some((m) => m.id === "single-tool")).toBe(true);
  });
});
