import { randomUUID } from "node:crypto";
import {
  GatewayError,
  type NormalizedAttachment,
  type NormalizedMessage,
  type NormalizedRequest,
  type OpenAIToolCall,
  type Role,
  type TokenUsage,
  type ToolChoice,
  type ToolDefinition,
} from "../types.js";
import {
  type AttachmentLimits,
  type FileResolver,
  parseImageUrlAttachment,
  parseInputAudioAttachment,
  parseOpenAIFileAttachment,
  validateRequestAttachments,
} from "./attachments.js";

export function makeResponseId(): string {
  return `resp_local_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

export function makeItemId(prefix: "msg" | "fc"): string {
  return `${prefix}_local_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

function extractResponsesContentAndAttachments(
  content: unknown,
  counter: { next: number },
  fileResolver?: FileResolver,
): { text: string; attachments: NormalizedAttachment[] } {
  if (typeof content === "string") return { text: content, attachments: [] };
  if (content == null) return { text: "", attachments: [] };
  if (Array.isArray(content)) {
    const textParts: string[] = [];
    const attachments: NormalizedAttachment[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        textParts.push(part);
        continue;
      }
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      if (rec.type === "input_image" || rec.type === "image_url") {
        attachments.push(parseImageUrlAttachment(rec, counter.next++));
      } else if (rec.type === "input_file" || rec.type === "file") {
        attachments.push(parseOpenAIFileAttachment(rec, counter.next++, fileResolver));
      } else if (rec.type === "input_audio") {
        attachments.push(parseInputAudioAttachment(rec, counter.next++));
      } else if (typeof rec.text === "string") {
        textParts.push(rec.text);
      }
    }
    return { text: textParts.join(""), attachments };
  }
  return { text: String(content), attachments: [] };
}

function normalizeResponsesTools(raw: unknown): ToolDefinition[] | undefined {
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
    if (t.type !== "function") {
      throw new GatewayError(
        "invalid_request_error",
        `tools[${i}].type must be 'function'.`,
      );
    }
    // Responses API uses flattened {type:"function", name, description, parameters},
    // but also tolerate Chat Completions nested {type:"function", function:{...}}.
    const fnObj =
      t.function && typeof t.function === "object" && !Array.isArray(t.function)
        ? (t.function as Record<string, unknown>)
        : t;
    const name = typeof fnObj.name === "string" ? fnObj.name.trim() : "";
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
    if (typeof fnObj.description === "string" && fnObj.description.trim()) {
      def.function.description = fnObj.description;
    }
    if (
      fnObj.parameters &&
      typeof fnObj.parameters === "object" &&
      !Array.isArray(fnObj.parameters)
    ) {
      def.function.parameters = fnObj.parameters as Record<string, unknown>;
    }
    tools.push(def);
  }
  return tools.length > 0 ? tools : undefined;
}

function normalizeResponsesToolChoice(raw: unknown): ToolChoice | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    if (raw === "none" || raw === "auto" || raw === "required") {
      return raw;
    }
    throw new GatewayError(
      "invalid_request_error",
      "Field 'tool_choice' string must be one of none|auto|required.",
    );
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.type === "function") {
      const fn = obj.function as Record<string, unknown> | undefined;
      const name =
        typeof obj.name === "string" && obj.name.trim()
          ? obj.name.trim()
          : fn && typeof fn.name === "string" && fn.name.trim()
            ? fn.name.trim()
            : "";
      if (name) {
        return { type: "function", function: { name } };
      }
    }
  }
  throw new GatewayError("invalid_request_error", "Invalid 'tool_choice' value.");
}

const INPUT_ROLES = new Set<Role>(["system", "developer", "user", "assistant"]);

export function normalizeResponsesRequest(
  body: unknown,
  opts?: { fileResolver?: FileResolver; attachmentLimits?: AttachmentLimits },
): NormalizedRequest {
  if (!body || typeof body !== "object") {
    throw new GatewayError("invalid_request_error", "Request body must be a JSON object.");
  }
  const req = body as Record<string, unknown>;
  if (typeof req.model !== "string" || !req.model.trim()) {
    throw new GatewayError("invalid_request_error", "Missing required field 'model'.");
  }
  if (req.input === undefined || req.input === null) {
    throw new GatewayError("invalid_request_error", "Missing required field 'input'.");
  }

  const messages: NormalizedMessage[] = [];
  const attachmentCounter = { next: 1 };
  if (typeof req.instructions === "string" && req.instructions.trim()) {
    messages.push({ role: "system", content: req.instructions });
  }

  if (typeof req.input === "string") {
    messages.push({ role: "user", content: req.input });
  } else if (Array.isArray(req.input)) {
    if (req.input.length === 0) {
      throw new GatewayError("invalid_request_error", "Field 'input' must not be empty.");
    }
    for (const [i, raw] of req.input.entries()) {
      if (!raw || typeof raw !== "object") {
        throw new GatewayError("invalid_request_error", `input[${i}] must be an object.`);
      }
      const item = raw as Record<string, unknown>;
      const type = item.type;

      if (type === "reasoning") {
        continue;
      }

      if (type === "input_image" || type === "image_url") {
        messages.push({
          role: "user",
          content: "",
          attachments: [parseImageUrlAttachment(item, attachmentCounter.next++)],
        });
        continue;
      }

      if (type === "input_file" || type === "file") {
        messages.push({
          role: "user",
          content: "",
          attachments: [parseOpenAIFileAttachment(item, attachmentCounter.next++, opts?.fileResolver)],
        });
        continue;
      }

      if (type === "function_call") {
        const name = typeof item.name === "string" ? item.name.trim() : "";
        if (!name) {
          throw new GatewayError(
            "invalid_request_error",
            `input[${i}].name must be a non-empty string.`,
          );
        }
        const callId =
          typeof item.call_id === "string" && item.call_id.trim()
            ? item.call_id.trim()
            : typeof item.id === "string" && item.id.trim()
              ? item.id.trim()
              : `call_${i}`;
        const argsStr =
          typeof item.arguments === "string"
            ? item.arguments
            : item.arguments != null
              ? JSON.stringify(item.arguments)
              : "{}";
        const tc: OpenAIToolCall = {
          id: callId,
          type: "function",
          function: { name, arguments: argsStr },
        };
        const prev = messages[messages.length - 1];
        if (prev && prev.role === "assistant") {
          prev.tool_calls = [...(prev.tool_calls ?? []), tc];
        } else {
          messages.push({ role: "assistant", content: "", tool_calls: [tc] });
        }
        continue;
      }

      if (type === "function_call_output") {
        const callId =
          typeof item.call_id === "string" && item.call_id.trim()
            ? item.call_id.trim()
            : undefined;
        const output =
          typeof item.output === "string"
            ? item.output
            : item.output != null
              ? JSON.stringify(item.output)
              : "";
        messages.push({
          role: "tool",
          content: output,
          ...(callId ? { tool_call_id: callId } : {}),
        });
        continue;
      }

      // Standard role message (type omitted or type === "message")
      const role = item.role;
      if (typeof role !== "string" || !INPUT_ROLES.has(role as Role)) {
        throw new GatewayError(
          "invalid_request_error",
          `input[${i}].role must be one of system|developer|user|assistant.`,
        );
      }
      const { text, attachments } = extractResponsesContentAndAttachments(
        item.content,
        attachmentCounter,
        opts?.fileResolver,
      );
      messages.push({
        role: role as Role,
        content: text,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
    }
  } else {
    throw new GatewayError(
      "invalid_request_error",
      "Field 'input' must be a string or an array of input items.",
    );
  }

  if (messages.length === 0) {
    throw new GatewayError("invalid_request_error", "Field 'input' produced no messages.");
  }

  validateRequestAttachments({ messages }, opts?.attachmentLimits);

  const tools = normalizeResponsesTools(req.tools);
  const toolChoice = normalizeResponsesToolChoice(req.tool_choice);

  return {
    model: req.model.trim(),
    messages,
    stream: Boolean(req.stream),
    temperature: typeof req.temperature === "number" ? req.temperature : undefined,
    maxTokens: typeof req.max_output_tokens === "number" ? req.max_output_tokens : undefined,
    ...(tools ? { tools } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
  };
}

export function formatResponsesUsage(usage: TokenUsage) {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    input_tokens_details: {
      cached_tokens: usage.cachedInputTokens ?? 0,
    },
  };
}

export function buildResponsesResponse(opts: {
  id: string;
  model: string;
  content: string;
  createdAt?: number;
  toolCalls?: OpenAIToolCall[];
  usage?: TokenUsage;
}) {
  const hasCalls = Boolean(opts.toolCalls && opts.toolCalls.length > 0);
  const output: Array<Record<string, unknown>> = [];

  if (opts.content || !hasCalls) {
    output.push({
      id: makeItemId("msg"),
      type: "message",
      status: "completed",
      role: "assistant",
      content: [
        {
          type: "output_text",
          text: opts.content,
          annotations: [],
        },
      ],
    });
  }

  if (hasCalls) {
    for (const tc of opts.toolCalls!) {
      output.push({
        id: makeItemId("fc"),
        type: "function_call",
        status: "completed",
        call_id: tc.id,
        name: tc.function.name,
        arguments: tc.function.arguments,
      });
    }
  }

  return {
    id: opts.id,
    object: "response",
    created_at: opts.createdAt ?? Math.floor(Date.now() / 1000),
    status: "completed",
    model: opts.model,
    output,
    output_text: opts.content,
    ...(opts.usage ? { usage: formatResponsesUsage(opts.usage) } : {}),
  };
}

export function buildResponsesSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
