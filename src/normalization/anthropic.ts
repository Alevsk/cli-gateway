import { randomUUID } from "node:crypto";
import {
  GatewayError,
  type NormalizedAttachment,
  type NormalizedMessage,
  type NormalizedRequest,
  type OpenAIToolCall,
  type TokenUsage,
  type ToolChoice,
  type ToolDefinition,
} from "../types.js";
import {
  type AttachmentLimits,
  parseAnthropicMediaAttachment,
  validateRequestAttachments,
} from "./attachments.js";

export function makeAnthropicMessageId(): string {
  return `msg_local_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === "string") return b;
        if (b && typeof b === "object") {
          const rec = b as Record<string, unknown>;
          if (rec.type === "text" && typeof rec.text === "string") return rec.text;
          if (typeof rec.text === "string") return rec.text;
        }
        return "";
      })
      .join("");
  }
  if (content == null) return "";
  return String(content);
}

function normalizeAnthropicTools(raw: unknown): ToolDefinition[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new GatewayError("invalid_request_error", "Field 'tools' must be an array.");
  }
  const tools: ToolDefinition[] = [];
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== "object") {
      throw new GatewayError("invalid_request_error", `tools[${i}] must be an object.`);
    }
    const t = item as Record<string, unknown>;
    const name = typeof t.name === "string" ? t.name.trim() : "";
    if (!name) {
      throw new GatewayError(
        "invalid_request_error",
        `tools[${i}].name must be a non-empty string.`,
      );
    }
    const def: ToolDefinition = {
      type: "function",
      function: { name },
    };
    if (typeof t.description === "string" && t.description.trim()) {
      def.function.description = t.description;
    }
    const schema = t.input_schema ?? t.parameters;
    if (schema && typeof schema === "object" && !Array.isArray(schema)) {
      def.function.parameters = schema as Record<string, unknown>;
    }
    tools.push(def);
  }
  return tools.length > 0 ? tools : undefined;
}

function normalizeAnthropicToolChoice(raw: unknown): ToolChoice | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    if (raw === "auto" || raw === "none") return raw;
    if (raw === "any" || raw === "required") return "required";
    throw new GatewayError("invalid_request_error", "Invalid 'tool_choice' value.");
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.type === "auto") return "auto";
    if (obj.type === "none") return "none";
    if (obj.type === "any") return "required";
    if (obj.type === "tool" && typeof obj.name === "string" && obj.name.trim()) {
      return { type: "function", function: { name: obj.name.trim() } };
    }
  }
  throw new GatewayError("invalid_request_error", "Invalid 'tool_choice' value.");
}

export function normalizeAnthropicRequest(
  body: unknown,
  opts?: { attachmentLimits?: AttachmentLimits },
): NormalizedRequest {
  if (!body || typeof body !== "object") {
    throw new GatewayError("invalid_request_error", "Request body must be a JSON object.");
  }
  const req = body as Record<string, unknown>;
  if (typeof req.model !== "string" || !req.model.trim()) {
    throw new GatewayError("invalid_request_error", "Missing required field 'model'.");
  }
  if (!Array.isArray(req.messages) || req.messages.length === 0) {
    throw new GatewayError("invalid_request_error", "Missing required field 'messages'.");
  }

  const messages: NormalizedMessage[] = [];
  const attachmentCounter = { next: 1 };
  const systemText = extractTextContent(req.system);
  if (systemText) {
    messages.push({ role: "system", content: systemText });
  }

  for (const [i, raw] of req.messages.entries()) {
    if (!raw || typeof raw !== "object") {
      throw new GatewayError("invalid_request_error", `messages[${i}] must be an object.`);
    }
    const m = raw as Record<string, unknown>;
    const role = m.role;
    if (role !== "user" && role !== "assistant") {
      throw new GatewayError(
        "invalid_request_error",
        `messages[${i}].role must be 'user' or 'assistant'.`,
      );
    }

    if (typeof m.content === "string" || m.content == null) {
      messages.push({ role, content: typeof m.content === "string" ? m.content : "" });
      continue;
    }

    if (!Array.isArray(m.content)) {
      throw new GatewayError(
        "invalid_request_error",
        `messages[${i}].content must be a string or array of content blocks.`,
      );
    }

    if (role === "assistant") {
      const textParts: string[] = [];
      const toolCalls: OpenAIToolCall[] = [];
      for (const [j, block] of m.content.entries()) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string") {
          textParts.push(b.text);
        } else if (b.type === "tool_use") {
          const name = typeof b.name === "string" ? b.name.trim() : "";
          if (!name) continue;
          const id =
            typeof b.id === "string" && b.id.trim() ? b.id.trim() : `call_${i}_${j}`;
          const args =
            b.input && typeof b.input === "object"
              ? JSON.stringify(b.input)
              : typeof b.input === "string"
                ? b.input
                : "{}";
          toolCalls.push({
            id,
            type: "function",
            function: { name, arguments: args },
          });
        }
      }
      messages.push({
        role: "assistant",
        content: textParts.join(""),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else {
      // user turn: emit tool_result blocks as `tool` messages; combine text + image/document blocks as `user` messages
      const textParts: string[] = [];
      const pendingAttachments: NormalizedAttachment[] = [];
      const flushUser = () => {
        const joined = textParts.join("");
        if (joined || pendingAttachments.length > 0) {
          messages.push({
            role: "user",
            content: joined,
            ...(pendingAttachments.length > 0 ? { attachments: [...pendingAttachments] } : {}),
          });
          textParts.length = 0;
          pendingAttachments.length = 0;
        }
      };
      for (const block of m.content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "tool_result") {
          flushUser();
          const toolCallId =
            typeof b.tool_use_id === "string" && b.tool_use_id.trim()
              ? b.tool_use_id.trim()
              : undefined;
          const content = extractTextContent(b.content);
          messages.push({
            role: "tool",
            content: b.is_error ? `[ERROR] ${content}` : content,
            ...(toolCallId ? { tool_call_id: toolCallId } : {}),
          });
        } else if (b.type === "image" || b.type === "document") {
          pendingAttachments.push(parseAnthropicMediaAttachment(b, attachmentCounter.next++));
        } else if (b.type === "text" && typeof b.text === "string") {
          textParts.push(b.text);
        }
      }
      flushUser();
    }
  }

  validateRequestAttachments({ messages }, opts?.attachmentLimits);

  const tools = normalizeAnthropicTools(req.tools);
  const toolChoice = normalizeAnthropicToolChoice(req.tool_choice);

  return {
    model: req.model.trim(),
    messages,
    stream: Boolean(req.stream),
    temperature: typeof req.temperature === "number" ? req.temperature : undefined,
    maxTokens: typeof req.max_tokens === "number" ? req.max_tokens : undefined,
    ...(tools ? { tools } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
  };
}

export function formatAnthropicUsage(usage?: TokenUsage) {
  if (!usage) {
    return { input_tokens: 0, output_tokens: 0 };
  }
  const cacheRead = usage.cachedInputTokens ?? 0;
  const cacheCreate = usage.cacheCreationTokens ?? 0;
  const baseInput = Math.max(0, usage.inputTokens - cacheRead - cacheCreate);
  return {
    input_tokens: baseInput,
    output_tokens: usage.outputTokens,
    ...(cacheRead > 0 ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheCreate > 0 ? { cache_creation_input_tokens: cacheCreate } : {}),
  };
}

function parseToolInputObject(argumentsStr: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argumentsStr || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* fallback to empty object */
  }
  return {};
}

export function buildAnthropicResponse(opts: {
  id: string;
  model: string;
  content: string;
  toolCalls?: OpenAIToolCall[];
  usage?: TokenUsage;
}) {
  const hasCalls = Boolean(opts.toolCalls && opts.toolCalls.length > 0);
  const blocks: Array<Record<string, unknown>> = [];
  if (opts.content || !hasCalls) {
    blocks.push({ type: "text", text: opts.content });
  }
  if (hasCalls) {
    for (const tc of opts.toolCalls!) {
      blocks.push({
        type: "tool_use",
        id: tc.id,
        name: tc.function.name,
        input: parseToolInputObject(tc.function.arguments),
      });
    }
  }
  return {
    id: opts.id,
    type: "message",
    role: "assistant",
    model: opts.model,
    content: blocks,
    stop_reason: hasCalls ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: formatAnthropicUsage(opts.usage),
  };
}

export function buildAnthropicSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function buildAnthropicErrorBody(type: string, message: string) {
  return {
    type: "error",
    error: {
      type,
      message,
    },
  };
}
