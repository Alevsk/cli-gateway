import { randomUUID } from "node:crypto";
import type { OpenAIToolCall, TokenUsage } from "../types.js";

export type SseToolCallDelta = {
  index: number;
  id?: string;
  type?: "function";
  function: {
    name?: string;
    arguments: string;
  };
};

export function makeCompletionId(): string {
  return `chatcmpl-local-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

export function formatOpenAIUsage(usage: TokenUsage) {
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    ...(usage.cachedInputTokens
      ? { prompt_tokens_details: { cached_tokens: usage.cachedInputTokens } }
      : {}),
  };
}

export function buildNonStreamingResponse(opts: {
  id: string;
  model: string;
  content: string | null;
  created?: number;
  toolCalls?: OpenAIToolCall[];
  finishReason?: "stop" | "tool_calls" | "length";
  usage?: TokenUsage;
}) {
  const hasCalls = Boolean(opts.toolCalls && opts.toolCalls.length > 0);
  const message: Record<string, unknown> = {
    role: "assistant",
    content: hasCalls && !opts.content ? null : (opts.content ?? ""),
  };
  if (hasCalls) {
    message.tool_calls = opts.toolCalls;
  }
  return {
    id: opts.id,
    object: "chat.completion",
    created: opts.created ?? Math.floor(Date.now() / 1000),
    model: opts.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: opts.finishReason ?? (hasCalls ? "tool_calls" : "stop"),
      },
    ],
    ...(opts.usage ? { usage: formatOpenAIUsage(opts.usage) } : {}),
  };
}

export function buildSseChunk(opts: {
  id: string;
  model: string;
  created: number;
  content?: string;
  role?: "assistant";
  toolCalls?: SseToolCallDelta[];
  finishReason?: "stop" | "tool_calls" | "length" | null;
  usage?: TokenUsage;
}): string {
  const delta: Record<string, unknown> = {};
  if (opts.role) delta.role = opts.role;
  if (opts.content !== undefined) delta.content = opts.content;
  if (opts.toolCalls && opts.toolCalls.length > 0) delta.tool_calls = opts.toolCalls;

  const payload = {
    id: opts.id,
    object: "chat.completion.chunk",
    created: opts.created,
    model: opts.model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: opts.finishReason ?? null,
      },
    ],
    ...(opts.usage ? { usage: formatOpenAIUsage(opts.usage) } : {}),
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export function buildSseDone(): string {
  return "data: [DONE]\n\n";
}

export function buildErrorBody(type: string, message: string) {
  return {
    error: {
      message,
      type,
    },
  };
}
