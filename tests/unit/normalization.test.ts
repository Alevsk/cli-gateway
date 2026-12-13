import { describe, it, expect } from "vitest";
import {
  normalizeChatRequest,
  serializeMessagesFallback,
} from "../../src/normalization/request.js";
import {
  buildNonStreamingResponse,
  buildSseChunk,
  buildSseDone,
  buildErrorBody,
} from "../../src/normalization/response.js";
import { GatewayError } from "../../src/types.js";

describe("normalizeChatRequest", () => {
  it("normalizes string content messages", () => {
    const req = normalizeChatRequest({
      model: "claude-cli",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
      stream: true,
    });
    expect(req.model).toBe("claude-cli");
    expect(req.stream).toBe(true);
    expect(req.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ]);
  });

  it("flattens array content parts", () => {
    const req = normalizeChatRequest({
      model: "x",
      messages: [{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }],
    });
    expect(req.messages[0]!.content).toBe("ab");
  });

  it("rejects unknown role and missing model", () => {
    expect(() => normalizeChatRequest({ messages: [{ role: "user", content: "x" }] })).toThrow(
      GatewayError,
    );
    expect(() =>
      normalizeChatRequest({ model: "m", messages: [{ role: "nope", content: "x" }] }),
    ).toThrow(GatewayError);
  });
});

describe("serializeMessagesFallback", () => {
  it("preserves roles", () => {
    const s = serializeMessagesFallback([
      { role: "system", content: "S" },
      { role: "user", content: "U" },
      { role: "assistant", content: "A" },
    ]);
    expect(s).toContain("[SYSTEM]\nS");
    expect(s).toContain("[USER]\nU");
    expect(s).toContain("[ASSISTANT]\nA");
  });
});

describe("SSE / response formatting", () => {
  it("builds non-streaming completion without fabricated usage", () => {
    const body = buildNonStreamingResponse({
      id: "chatcmpl-local-1",
      model: "claude-cli",
      content: "hello",
      created: 1,
    });
    expect(body.choices[0]!.message.content).toBe("hello");
    expect(body).not.toHaveProperty("usage");
  });

  it("formats SSE chunks and DONE", () => {
    const chunk = buildSseChunk({
      id: "id",
      model: "m",
      created: 1,
      content: "Hi",
    });
    expect(chunk.startsWith("data: ")).toBe(true);
    expect(chunk.endsWith("\n\n")).toBe(true);
    expect(JSON.parse(chunk.slice(6).trim()).choices[0].delta.content).toBe("Hi");
    expect(buildSseDone()).toBe("data: [DONE]\n\n");
  });

  it("builds structured errors", () => {
    expect(buildErrorBody("cli_not_found", "missing")).toEqual({
      error: { message: "missing", type: "cli_not_found" },
    });
  });
});
