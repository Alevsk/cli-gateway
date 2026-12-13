import {
  GatewayError,
  type NormalizedAttachment,
  type NormalizedMessage,
  type NormalizedRequest,
  type OpenAIToolCall,
  type Role,
  type ToolChoice,
  type ToolDefinition,
} from "../types.js";
import { buildToolSystemPrompt, hasActiveTools } from "./tools.js";
import {
  type AttachmentLimits,
  type AttachmentPromptMode,
  buildStagedAttachmentsInstruction,
  collectRequestAttachments,
  type FileResolver,
  formatMessageAttachmentsNote,
  parseImageUrlAttachment,
  parseInputAudioAttachment,
  parseOpenAIFileAttachment,
  validateRequestAttachments,
} from "./attachments.js";

const ROLES = new Set<Role>(["system", "developer", "user", "assistant", "tool"]);

function extractContentAndAttachments(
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
      const p = part as Record<string, unknown>;
      if (p.type === "image_url") {
        attachments.push(parseImageUrlAttachment(p, counter.next++));
      } else if (p.type === "file") {
        attachments.push(parseOpenAIFileAttachment(p, counter.next++, fileResolver));
      } else if (p.type === "input_audio") {
        attachments.push(parseInputAudioAttachment(p, counter.next++));
      } else if ("text" in p) {
        textParts.push(String(p.text ?? ""));
      }
    }
    return { text: textParts.join(""), attachments };
  }
  return { text: String(content), attachments: [] };
}

function normalizeToolCalls(raw: unknown, msgIdx: number): OpenAIToolCall[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new GatewayError(
      "invalid_request_error",
      `messages[${msgIdx}].tool_calls must be an array.`,
    );
  }
  const out: OpenAIToolCall[] = [];
  for (const [j, item] of raw.entries()) {
    if (!item || typeof item !== "object") {
      throw new GatewayError(
        "invalid_request_error",
        `messages[${msgIdx}].tool_calls[${j}] must be an object.`,
      );
    }
    const tc = item as Record<string, unknown>;
    const fn = tc.function as Record<string, unknown> | undefined;
    if (!fn || typeof fn !== "object" || typeof fn.name !== "string" || !fn.name.trim()) {
      throw new GatewayError(
        "invalid_request_error",
        `messages[${msgIdx}].tool_calls[${j}].function.name must be a non-empty string.`,
      );
    }
    const argsStr =
      typeof fn.arguments === "string"
        ? fn.arguments
        : fn.arguments != null
          ? JSON.stringify(fn.arguments)
          : "{}";
    out.push({
      id: typeof tc.id === "string" && tc.id.trim() ? tc.id.trim() : `call_${msgIdx}_${j}`,
      type: "function",
      function: {
        name: fn.name.trim(),
        arguments: argsStr,
      },
    });
  }
  return out.length > 0 ? out : undefined;
}

function normalizeTools(raw: unknown): ToolDefinition[] | undefined {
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
    const fn = t.function as Record<string, unknown> | undefined;
    if (!fn || typeof fn !== "object" || typeof fn.name !== "string" || !fn.name.trim()) {
      throw new GatewayError(
        "invalid_request_error",
        `tools[${i}].function.name must be a non-empty string.`,
      );
    }
    const def: ToolDefinition = {
      type: "function",
      function: {
        name: fn.name.trim(),
      },
    };
    if (typeof fn.description === "string" && fn.description.trim()) {
      def.function.description = fn.description;
    }
    if (fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters)) {
      def.function.parameters = fn.parameters as Record<string, unknown>;
    }
    tools.push(def);
  }
  return tools.length > 0 ? tools : undefined;
}

function normalizeToolChoice(raw: unknown): ToolChoice | undefined {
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
    const fn = obj.function as Record<string, unknown> | undefined;
    if (obj.type === "function" && fn && typeof fn.name === "string" && fn.name.trim()) {
      return { type: "function", function: { name: fn.name.trim() } };
    }
  }
  throw new GatewayError("invalid_request_error", "Invalid 'tool_choice' value.");
}

export type NormalizeRequestOptions = {
  fileResolver?: FileResolver;
  attachmentLimits?: AttachmentLimits;
};

export function normalizeChatRequest(
  body: unknown,
  opts?: NormalizeRequestOptions,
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
  for (const [i, raw] of req.messages.entries()) {
    if (!raw || typeof raw !== "object") {
      throw new GatewayError("invalid_request_error", `messages[${i}] must be an object.`);
    }
    const m = raw as Record<string, unknown>;
    const role = m.role;
    if (typeof role !== "string" || !ROLES.has(role as Role)) {
      throw new GatewayError(
        "invalid_request_error",
        `messages[${i}].role must be one of system|developer|user|assistant|tool.`,
      );
    }
    const { text, attachments } = extractContentAndAttachments(
      m.content,
      attachmentCounter,
      opts?.fileResolver,
    );
    const msg: NormalizedMessage = {
      role: role as Role,
      content: text,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
    if (typeof m.name === "string" && m.name.trim()) {
      msg.name = m.name.trim();
    }
    if (typeof m.tool_call_id === "string" && m.tool_call_id.trim()) {
      msg.tool_call_id = m.tool_call_id.trim();
    }
    const toolCalls = normalizeToolCalls(m.tool_calls, i);
    if (toolCalls) {
      msg.tool_calls = toolCalls;
    }
    messages.push(msg);
  }

  validateRequestAttachments({ messages }, opts?.attachmentLimits);

  const tools = normalizeTools(req.tools);
  const toolChoice = normalizeToolChoice(req.tool_choice);

  return {
    model: req.model.trim(),
    messages,
    stream: Boolean(req.stream),
    temperature: typeof req.temperature === "number" ? req.temperature : undefined,
    maxTokens:
      typeof req.max_tokens === "number"
        ? req.max_tokens
        : typeof req.max_completion_tokens === "number"
          ? req.max_completion_tokens
          : typeof req.maxTokens === "number"
            ? req.maxTokens
            : undefined,
    ...(tools ? { tools } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
  };
}

function serializeToolCallBlock(tc: OpenAIToolCall): string {
  let argsVal: unknown = {};
  try {
    argsVal = JSON.parse(tc.function.arguments || "{}");
  } catch {
    argsVal = tc.function.arguments;
  }
  return `<tool_call>\n${JSON.stringify({ name: tc.function.name, arguments: argsVal })}\n</tool_call>`;
}

/** Role-preserving fallback serialization used when a CLI lacks structured input. */
export function serializeMessagesFallback(
  messages: NormalizedMessage[],
  opts?: { attachmentMode?: AttachmentPromptMode },
): string {
  const mode = opts?.attachmentMode ?? "staged-files";
  return messages
    .map((m) => {
      const attNote =
        m.attachments && m.attachments.length > 0
          ? formatMessageAttachmentsNote(m.attachments, mode)
          : "";
      const withAtt = (body: string) =>
        attNote ? (body ? `${body}\n${attNote}` : attNote) : body;

      if (m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0) {
        const blocks = m.tool_calls.map(serializeToolCallBlock).join("\n");
        const body = m.content ? `${m.content}\n${blocks}` : blocks;
        return `[ASSISTANT]\n${withAtt(body)}`;
      }
      if (m.role === "tool") {
        const meta: string[] = [];
        if (m.name) meta.push(`name=${m.name}`);
        if (m.tool_call_id) meta.push(`id=${m.tool_call_id}`);
        const header = meta.length > 0 ? `[TOOL ${meta.join(" ")}]` : "[TOOL]";
        return `${header}\n${withAtt(m.content)}`;
      }
      if (m.role === "developer") {
        return `[SYSTEM]\n${withAtt(m.content)}`;
      }
      return `[${m.role.toUpperCase()}]\n${withAtt(m.content)}`;
    })
    .join("\n");
}

/** Flatten to a single user-facing prompt string (system first, then dialogue). */
export function flattenPrompt(
  messages: NormalizedMessage[],
  opts?: { attachmentMode?: AttachmentPromptMode },
): string {
  return serializeMessagesFallback(messages, opts);
}

/**
 * Format a full NormalizedRequest into the prompt passed to a CLI adapter.
 * When OpenAI `tools` are supplied (and `tool_choice !== "none"`), prepends
 * the tool-calling protocol and tool schemas as a leading `[SYSTEM]` block.
 * When staged binary/media attachments exist (in `staged-files` mode), prepends
 * an `[SYSTEM]` instruction pointing the CLI to the staged files.
 */
export function formatRequestPrompt(
  request: NormalizedRequest,
  opts?: { attachmentMode?: AttachmentPromptMode; includeStagedInstructions?: boolean },
): string {
  const mode = opts?.attachmentMode ?? "staged-files";
  const includeStaged = opts?.includeStagedInstructions ?? mode === "staged-files";
  const dialogue = flattenPrompt(request.messages, { attachmentMode: mode });

  const leadingSystem: string[] = [];
  if (hasActiveTools(request)) {
    leadingSystem.push(buildToolSystemPrompt(request.tools!, request.toolChoice));
  }
  if (includeStaged) {
    const allAtts = collectRequestAttachments(request.messages);
    const stagedInstr = buildStagedAttachmentsInstruction(allAtts);
    if (stagedInstr) {
      leadingSystem.push(stagedInstr);
    }
  }
  if (leadingSystem.length === 0) {
    return dialogue;
  }
  return `[SYSTEM]\n${leadingSystem.join("\n\n")}\n${dialogue}`;
}
