import { randomUUID } from "node:crypto";
import type {
  NormalizedRequest,
  OpenAIToolCall,
  ToolChoice,
  ToolDefinition,
} from "../types.js";

export function makeToolCallId(): string {
  return `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

export function hasActiveTools(req: Pick<NormalizedRequest, "tools" | "toolChoice">): boolean {
  return Boolean(req.tools && req.tools.length > 0 && req.toolChoice !== "none");
}

/**
 * Resolve the set of tool names permitted for this turn. When `toolChoice` forces
 * a specific function, restrict extraction to that function only.
 */
export function resolveAllowedToolNames(
  req: Pick<NormalizedRequest, "tools" | "toolChoice">,
): Set<string> | undefined {
  if (!hasActiveTools(req)) return undefined;
  if (
    req.toolChoice &&
    typeof req.toolChoice === "object" &&
    req.toolChoice.type === "function" &&
    req.toolChoice.function.name
  ) {
    return new Set([req.toolChoice.function.name]);
  }
  return new Set(req.tools!.map((t) => t.function.name));
}

export function buildToolSchemaMap(
  tools?: ToolDefinition[],
): Map<string, Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  const map = new Map<string, Record<string, unknown>>();
  for (const t of tools) {
    if (t.function.parameters && typeof t.function.parameters === "object") {
      map.set(t.function.name, t.function.parameters);
    }
  }
  return map.size > 0 ? map : undefined;
}

export function buildToolSystemPrompt(
  tools: ToolDefinition[],
  toolChoice?: ToolChoice,
): string {
  const lines: string[] = [
    "# External Tool Calling Protocol",
    "",
    "You have access to external tools executed by the caller. Do NOT attempt to invoke any built-in CLI tools or shell directly — invoke the caller's tools exclusively using the exact tag format below.",
    "",
    "To call a tool, emit one or more `<tool_call>` blocks containing a single valid JSON object with `\"name\"` and `\"arguments\"`:",
    "",
    "<tool_call>",
    '{"name": "tool_name", "arguments": {"param": "value"}}',
    "</tool_call>",
    "",
    "Rules:",
    "- You may include brief reasoning before `<tool_call>`, or emit multiple `<tool_call>` blocks to invoke tools in parallel.",
    "- NEVER use `<invoke>`, `<parameter>`, or `<function_calls>` XML tags — ALWAYS use `<tool_call>{\"name\":...,\"arguments\":...}</tool_call>` JSON blocks.",
    "- `arguments` MUST be a valid JSON object matching the tool's parameter schema (use `{}` if a tool takes no arguments).",
    "- After emitting `<tool_call>...</tool_call>`, STOP immediately and wait for the caller to return the `[TOOL]` result. Never fabricate tool output.",
    "- When you do not need to call a tool, reply directly in plain text without `<tool_call>` tags.",
  ];

  if (toolChoice === "required") {
    lines.push("- REQUIREMENT: You MUST call at least one tool in this response.");
  } else if (toolChoice && typeof toolChoice === "object" && toolChoice.type === "function") {
    lines.push(
      `- REQUIREMENT: You MUST call the tool \`${toolChoice.function.name}\` in this response.`,
    );
  }

  lines.push("", "## Available Tools", "");
  for (const t of tools) {
    const fn = t.function;
    lines.push(`### ${fn.name}`);
    if (fn.description) {
      lines.push(fn.description.trim());
    }
    if (fn.parameters && Object.keys(fn.parameters).length > 0) {
      lines.push(`Parameters JSON Schema: ${JSON.stringify(fn.parameters)}`);
    } else {
      lines.push("Parameters JSON Schema: {}");
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

function stripOptionalCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const m = /^```(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/i.exec(trimmed);
  return m ? m[1]!.trim() : trimmed;
}

/**
 * Escape raw control characters (\n, \r, \t) appearing inside double-quoted JSON
 * string literals. Models frequently emit multi-line shell scripts or markdown
 * unescaped inside `"arguments": {"command": "..."}`.
 */
function repairJsonControlChars(src: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === "\\") {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inString = false;
      } else if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        out += "\\r";
      } else if (ch === "\t") {
        out += "\\t";
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }
  return out;
}

function parseJsonLenient(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    try {
      return JSON.parse(repairJsonControlChars(raw));
    } catch {
      return undefined;
    }
  }
}

function normalizeArguments(rawArgs: unknown): string {
  if (rawArgs === undefined || rawArgs === null) {
    return "{}";
  }
  if (typeof rawArgs === "string") {
    const t = rawArgs.trim();
    if (!t) return "{}";
    const parsed = parseJsonLenient(t);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return JSON.stringify(parsed);
    }
    return "{}";
  }
  if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return JSON.stringify(rawArgs);
  }
  return "{}";
}

function parseToolCallObjects(
  rawJson: string,
  allowedNames?: ReadonlySet<string>,
): OpenAIToolCall[] {
  const cleaned = stripOptionalCodeFence(rawJson);
  if (!cleaned) return [];
  const parsed = parseJsonLenient(cleaned);
  if (parsed === undefined) return [];

  const items = Array.isArray(parsed) ? parsed : [parsed];
  const calls: OpenAIToolCall[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    // Support both {"name": "...", "arguments": {...}} and {"function": {"name": "...", "arguments": {...}}}
    const fnObj =
      obj.function && typeof obj.function === "object" && !Array.isArray(obj.function)
        ? (obj.function as Record<string, unknown>)
        : obj;
    const name = typeof fnObj.name === "string" ? fnObj.name.trim() : "";
    if (!name) continue;
    if (allowedNames && allowedNames.size > 0 && !allowedNames.has(name)) continue;

    const rawArgs =
      fnObj.arguments !== undefined
        ? fnObj.arguments
        : fnObj.parameters !== undefined
          ? fnObj.parameters
          : fnObj.input;

    calls.push({
      id: makeToolCallId(),
      type: "function",
      function: {
        name,
        arguments: normalizeArguments(rawArgs),
      },
    });
  }
  return calls;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function getParamSchemaType(
  toolSchema: Record<string, unknown> | undefined,
  paramName: string,
): string | undefined {
  if (!toolSchema) return undefined;
  const props = toolSchema.properties as Record<string, unknown> | undefined;
  if (!props || typeof props !== "object") return undefined;
  const prop = props[paramName] as Record<string, unknown> | undefined;
  if (!prop || typeof prop !== "object") return undefined;
  if (typeof prop.type === "string") return prop.type;
  if (Array.isArray(prop.type)) {
    const nonNull = prop.type.find((t) => typeof t === "string" && t !== "null");
    if (typeof nonNull === "string") return nonNull;
  }
  return undefined;
}

function coerceXmlParamValue(rawVal: string, expectedType?: string): unknown {
  // Preserve exact string content when the schema explicitly expects a string.
  if (expectedType === "string") {
    return rawVal;
  }
  const trimmed = rawVal.trim();
  if (expectedType === "boolean") {
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    return rawVal;
  }
  if (expectedType === "integer" || expectedType === "number") {
    if (trimmed !== "" && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
    return rawVal;
  }
  if (expectedType === "object" || expectedType === "array") {
    const parsed = parseJsonLenient(trimmed);
    if (parsed !== undefined) return parsed;
    return rawVal;
  }
  // No schema hint: parse clear JSON objects/arrays/booleans/null/numbers, else keep string.
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    const parsed = parseJsonLenient(trimmed);
    if (parsed !== undefined) return parsed;
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isSafeInteger(n) || (trimmed.includes(".") && Number.isFinite(n))) {
      return n;
    }
  }
  return rawVal;
}

/**
 * Parse Anthropic-style XML tool calls that Claude models occasionally revert to
 * under long contexts:
 *   <invoke name="ToolName">
 *     <parameter name="arg">value</parameter>
 *   </invoke>
 * Supports optional `antml:` namespace prefix and surrounding `<function_calls>`.
 */
function extractXmlInvokeCalls(
  text: string,
  allowedNames?: ReadonlySet<string>,
  toolSchemas?: ReadonlyMap<string, Record<string, unknown>>,
): { remaining: string; calls: OpenAIToolCall[] } {
  const calls: OpenAIToolCall[] = [];
  const invokeRe =
    /<(?:[a-z0-9_-]+:)?invoke\s+name\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?invoke>/gi;
  const paramRe =
    /<(?:[a-z0-9_-]+:)?parameter\s+name\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?parameter>/gi;

  let remaining = text.replace(invokeRe, (fullMatch, rawName: string, body: string) => {
    const name = rawName.trim();
    if (!name) return fullMatch;
    if (allowedNames && allowedNames.size > 0 && !allowedNames.has(name)) {
      return fullMatch;
    }

    const args: Record<string, unknown> = {};
    const schema = toolSchemas?.get(name);
    paramRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = paramRe.exec(body)) !== null) {
      const pName = m[1]!.trim();
      const rawVal = decodeXmlEntities(m[2]!);
      if (pName) {
        const expectedType = getParamSchemaType(schema, pName);
        args[pName] = coerceXmlParamValue(rawVal, expectedType);
      }
    }

    calls.push({
      id: makeToolCallId(),
      type: "function",
      function: {
        name,
        arguments: JSON.stringify(args),
      },
    });
    return "";
  });

  if (calls.length > 0) {
    // Strip empty or stray wrapper tags left behind after extracting <invoke> blocks
    remaining = remaining
      .replace(/<(?:[a-z0-9_-]+:)?function_calls>\s*<\/(?:[a-z0-9_-]+:)?function_calls>/gi, "")
      .replace(/<\/?(?:[a-z0-9_-]+:)?function_calls>/gi, "");
  }

  return { remaining, calls };
}

export type ExtractedToolCalls = {
  content: string;
  toolCalls: OpenAIToolCall[];
};

/**
 * Extracts structured tool calls from model text output.
 *
 * Supported formats (in priority order):
 * 1. `<tool_call>...</tool_call>` (and `<tool_use>` / `<function_call>` JSON tags),
 *    including parallel blocks, JSON arrays, fenced JSON inside tags, unescaped
 *    newlines in JSON strings, and truncated trailing `<tool_call>{...}` at EOF.
 * 2. Anthropic XML `<invoke name="..."><parameter name="...">...</parameter></invoke>`
 *    (with optional `<function_calls>` / `antml:` wrappers), coercing parameter
 *    values according to the tool's JSON Schema when available.
 * 3. Fallback: standalone ```json fenced block matching `{name, arguments|parameters|input}`
 *    (or array thereof) for allowed tools only, when no tag-based calls matched.
 */
export function extractToolCalls(
  rawText: string,
  allowedNames?: ReadonlySet<string>,
  toolSchemas?: ReadonlyMap<string, Record<string, unknown>>,
): ExtractedToolCalls {
  const toolCalls: OpenAIToolCall[] = [];
  const tagRe = /<(tool_call|tool_use|function_call)>\s*([\s\S]*?)\s*<\/\1>/gi;

  let remaining = rawText.replace(tagRe, (fullMatch, _tag: string, inner: string) => {
    const parsed = parseToolCallObjects(inner, allowedNames);
    if (parsed.length === 0) {
      return fullMatch;
    }
    toolCalls.push(...parsed);
    return "";
  });

  // Handle a truncated trailing `<tool_call>{...}` missing its closing tag at EOF
  // (runs even if earlier parallel tool calls already matched).
  const unclosedRe = /<(?:tool_call|tool_use|function_call)>\s*([\s\S]+)$/i;
  const unclosedMatch = unclosedRe.exec(remaining);
  if (unclosedMatch) {
    const parsed = parseToolCallObjects(unclosedMatch[1]!, allowedNames);
    if (parsed.length > 0) {
      toolCalls.push(...parsed);
      remaining = remaining.slice(0, unclosedMatch.index);
    }
  }

  // Anthropic XML <invoke name="..."><parameter name="...">...</parameter></invoke>
  const xmlResult = extractXmlInvokeCalls(remaining, allowedNames, toolSchemas);
  if (xmlResult.calls.length > 0) {
    toolCalls.push(...xmlResult.calls);
    remaining = xmlResult.remaining;
  }

  // Fallback: standalone ```json {"name": "<allowed>", "arguments": {...}} ``` block
  if (toolCalls.length === 0 && allowedNames && allowedNames.size > 0) {
    const fenceRe = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*/gi;
    const validKeySet = new Set(["name", "arguments", "parameters", "input"]);
    remaining = remaining.replace(fenceRe, (fullMatch, inner: string) => {
      const obj = parseJsonLenient(inner.trim());
      if (!obj || typeof obj !== "object") {
        return fullMatch;
      }
      const items = Array.isArray(obj) ? obj : [obj];
      if (items.length === 0) return fullMatch;
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return fullMatch;
        }
        const rec = item as Record<string, unknown>;
        const keys = Object.keys(rec);
        const strictKeys = keys.every((k) => validKeySet.has(k));
        if (!strictKeys || typeof rec.name !== "string" || !allowedNames.has(rec.name)) {
          return fullMatch;
        }
      }
      const parsed = parseToolCallObjects(inner, allowedNames);
      if (parsed.length === 0) return fullMatch;
      toolCalls.push(...parsed);
      return "";
    });
  }

  // Collapse excess blank lines left behind by stripped blocks
  const content = toolCalls.length > 0 ? remaining.replace(/\n{3,}/g, "\n\n").trim() : rawText;
  return { content, toolCalls };
}
