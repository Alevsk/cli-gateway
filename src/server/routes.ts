import http from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import type { ModelRegistry, ModelTarget } from "../config/models.js";
import type { AppConfig, NormalizedRequest, TokenUsage } from "../types.js";
import { GatewayError } from "../types.js";
import { normalizeChatRequest } from "../normalization/request.js";
import {
  buildAnthropicErrorBody,
  buildAnthropicResponse,
  buildAnthropicSseEvent,
  formatAnthropicUsage,
  makeAnthropicMessageId,
  normalizeAnthropicRequest,
} from "../normalization/anthropic.js";
import {
  buildResponsesResponse,
  buildResponsesSseEvent,
  formatResponsesUsage,
  makeItemId,
  makeResponseId,
  normalizeResponsesRequest,
} from "../normalization/responses.js";
import {
  buildToolSchemaMap,
  extractToolCalls,
  hasActiveTools,
  resolveAllowedToolNames,
} from "../normalization/tools.js";
import { collectRequestAttachments } from "../normalization/attachments.js";
import {
  FileStore,
  formatOpenAIFileObject,
  parseMultipartFormData,
} from "./files.js";
import {
  buildErrorBody,
  buildNonStreamingResponse,
  buildSseChunk,
  buildSseDone,
  makeCompletionId,
} from "./openai.js";
import { executeModel } from "./fallback.js";
import { logError, logInfo } from "../logging/logger.js";

/** Delay before flushing SSE headers on buffered tool-capable requests so fast failures return real HTTP status codes. */
const DEFERRED_SSE_HEADER_MS = 10_000;
const SSE_KEEPALIVE_MS = 15_000;

function readBodyBuffer(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new GatewayError("invalid_request_error", "Request body too large.", 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return (await readBodyBuffer(req, limit)).toString("utf8");
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: http.OutgoingHttpHeaders = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

/** Send a model's error; a quota refusal tells clients when to retry (Retry-After, seconds). */
function sendModelError(res: http.ServerResponse, format: WireFormat, err: GatewayError): void {
  const headers: http.OutgoingHttpHeaders = {};
  if (err.retryAt !== undefined) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil((err.retryAt - Date.now()) / 1000)));
  }
  sendJson(res, err.status >= 400 ? err.status : 500, formatErrorBody(format, err.type, err.message), headers);
}

function binaryExists(executable: string): boolean {
  if (executable.includes("/") || executable.includes("\\")) {
    try {
      fs.accessSync(executable, fs.constants.X_OK);
      return true;
    } catch {
      return fs.existsSync(executable);
    }
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, executable), fs.constants.X_OK);
      return true;
    } catch {
      /* not here */
    }
  }
  return false;
}

function constantTimeMatch(candidate: string, expected: string): boolean {
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(candidate), digest(expected));
}

/** Constant-time bearer check. Returns true when no key is configured. */
export function isAuthorized(header: string | undefined, apiKey: string | undefined): boolean {
  if (!apiKey) return true;
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!match) return false;
  return constantTimeMatch(match[1]!.trim(), apiKey);
}

/** Accepts either `Authorization: Bearer <key>` or Anthropic `x-api-key: <key>`. */
export function isRequestAuthorized(
  headers: http.IncomingHttpHeaders,
  apiKey: string | undefined,
): boolean {
  if (!apiKey) return true;
  if (isAuthorized(headers.authorization, apiKey)) return true;
  const xApiKey = headers["x-api-key"];
  const raw = Array.isArray(xApiKey) ? xApiKey[0] : xApiKey;
  if (typeof raw === "string" && raw.trim()) {
    return constantTimeMatch(raw.trim(), apiKey);
  }
  return false;
}

type WireFormat = "openai" | "anthropic" | "openai-responses";

function formatErrorBody(format: WireFormat, type: string, message: string) {
  return format === "anthropic"
    ? buildAnthropicErrorBody(type, message)
    : buildErrorBody(type, message);
}

function parseJsonBody(raw: string): unknown {
  try {
    return JSON.parse(raw || "{}");
  } catch {
    throw new GatewayError("invalid_request_error", "Invalid JSON body.", 400);
  }
}

async function handleCompletionRequest(opts: {
  format: WireFormat;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  config: AppConfig;
  registry: ModelRegistry;
  fileStore: FileStore;
  requestId: string;
}): Promise<void> {
  const { format, req, res, config, registry, fileStore, requestId } = opts;

  const raw = await readBody(req, config.server.request_body_limit_bytes);
  const parsed = parseJsonBody(raw);

  const attachmentLimits = {
    maxCount: config.server.max_attachments_per_request,
    maxBytes: config.server.max_attachment_bytes,
  };
  const fileResolver = (id: string) => fileStore.get(id);

  const normalized: NormalizedRequest =
    format === "anthropic"
      ? normalizeAnthropicRequest(parsed, { attachmentLimits })
      : format === "openai-responses"
        ? normalizeResponsesRequest(parsed, { fileResolver, attachmentLimits })
        : normalizeChatRequest(parsed, { fileResolver, attachmentLimits });

  const toolsActive = hasActiveTools(normalized);
  const allowedToolNames = resolveAllowedToolNames(normalized);
  const toolSchemas = buildToolSchemaMap(normalized.tools);
  const attachmentsCount = collectRequestAttachments(normalized.messages).length;

  logInfo("incoming request", {
    request_id: requestId,
    format,
    model: normalized.model,
    streaming: normalized.stream,
    tools_count: normalized.tools?.length ?? 0,
    ...(attachmentsCount > 0 ? { attachments_count: attachmentsCount } : {}),
  });

  // One model, or a fallback list's members in order.
  const targets = registry.resolve(normalized.model);

  const ac = new AbortController();
  const abortOnDisconnect = () => {
    if (!res.writableEnded) ac.abort();
  };
  res.on("close", abortOnDisconnect);
  req.on("aborted", abortOnDisconnect);
  req.socket?.on("close", abortOnDisconnect);

  if (normalized.stream) {
    await handleStreaming({
      format,
      res,
      requestId,
      normalized,
      toolsActive,
      allowedToolNames,
      toolSchemas,
      targets,
      serverConfig: config.server,
      signal: ac.signal,
    });
    return;
  }

  await new Promise<void>((resolve) => {
    executeModel({
      requestId,
      request: normalized,
      targets,
      server: config.server,
      signal: ac.signal,
      callbacks: {
        onDelta: () => {
          /* buffered */
        },
        onComplete: (fullText, usage) => {
          const extracted = toolsActive
            ? extractToolCalls(fullText, allowedToolNames, toolSchemas)
            : { content: fullText, toolCalls: [] };
          const toolCalls = extracted.toolCalls.length > 0 ? extracted.toolCalls : undefined;

          if (format === "anthropic") {
            sendJson(
              res,
              200,
              buildAnthropicResponse({
                id: makeAnthropicMessageId(),
                model: normalized.model,
                content: extracted.content,
                toolCalls,
                usage,
              }),
            );
          } else if (format === "openai-responses") {
            sendJson(
              res,
              200,
              buildResponsesResponse({
                id: makeResponseId(),
                model: normalized.model,
                content: extracted.content,
                toolCalls,
                usage,
              }),
            );
          } else {
            sendJson(
              res,
              200,
              buildNonStreamingResponse({
                id: makeCompletionId(),
                model: normalized.model,
                content: toolCalls && !extracted.content ? null : extracted.content,
                toolCalls,
                finishReason: toolCalls ? "tool_calls" : "stop",
                usage,
              }),
            );
          }
          resolve();
        },
        onError: (err) => {
          sendModelError(res, format, err);
          resolve();
        },
      },
    }).catch((e) => {
      logError("execute failed", {
        request_id: requestId,
        error: e instanceof Error ? e.message : String(e),
      });
      if (!res.headersSent) {
        sendJson(res, 500, formatErrorBody(format, "api_error", "Internal server error."));
      }
      resolve();
    });
  });
}

async function handleStreaming(opts: {
  format: WireFormat;
  res: http.ServerResponse;
  requestId: string;
  normalized: NormalizedRequest;
  toolsActive: boolean;
  allowedToolNames?: ReadonlySet<string>;
  toolSchemas?: ReadonlyMap<string, Record<string, unknown>>;
  targets: readonly ModelTarget[];
  serverConfig: AppConfig["server"];
  signal: AbortSignal;
}): Promise<void> {
  const {
    format,
    res,
    requestId,
    normalized,
    toolsActive,
    allowedToolNames,
    toolSchemas,
    targets,
    serverConfig,
    signal,
  } = opts;

  const created = Math.floor(Date.now() / 1000);
  const openaiId = makeCompletionId();
  const anthropicId = makeAnthropicMessageId();
  const responseId = makeResponseId();
  const responsesMsgId = makeItemId("msg");

  let headersStarted = false;
  let ended = false;
  let textBlockOpened = false;
  let streamedText = "";
  let keepalive: ReturnType<typeof setInterval> | undefined;
  let headerFlushTimer: ReturnType<typeof setTimeout> | undefined;

  const stopTimers = () => {
    if (headerFlushTimer) {
      clearTimeout(headerFlushTimer);
      headerFlushTimer = undefined;
    }
    if (keepalive) {
      clearInterval(keepalive);
      keepalive = undefined;
    }
  };

  const ensureHeadersStarted = () => {
    if (headersStarted || ended || signal.aborted) return;
    headersStarted = true;
    if (headerFlushTimer) {
      clearTimeout(headerFlushTimer);
      headerFlushTimer = undefined;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Request-Id": requestId,
    });

    if (format === "openai") {
      res.write(
        buildSseChunk({
          id: openaiId,
          model: normalized.model,
          created,
          role: "assistant",
          content: "",
        }),
      );
    } else if (format === "anthropic") {
      res.write(
        buildAnthropicSseEvent("message_start", {
          type: "message_start",
          message: {
            id: anthropicId,
            type: "message",
            role: "assistant",
            content: [],
            model: normalized.model,
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        }),
      );
    } else {
      res.write(
        buildResponsesSseEvent("response.created", {
          type: "response.created",
          response: {
            id: responseId,
            object: "response",
            created_at: created,
            status: "in_progress",
            model: normalized.model,
            output: [],
          },
        }),
      );
    }

    if (toolsActive) {
      keepalive = setInterval(() => {
        if (ended || signal.aborted) return;
        try {
          res.write(": keepalive\n\n");
        } catch {
          /* ignore */
        }
      }, SSE_KEEPALIVE_MS);
    }
  };

  // Defer SSE 200 headers briefly so immediate failures (401 auth, 429 queue full,
  // 503 missing CLI, fast 502 errors) return real HTTP error status codes rather
  // than being buried inside a 200 text/event-stream body. For slow healthy turns,
  // flush headers + keepalives after DEFERRED_SSE_HEADER_MS so proxies stay open.
  headerFlushTimer = setTimeout(() => {
    ensureHeadersStarted();
  }, DEFERRED_SSE_HEADER_MS);

  const endStream = () => {
    stopTimers();
    if (ended) return;
    ended = true;
    try {
      if (format === "openai") {
        res.write(buildSseDone());
      }
      res.end();
    } catch {
      /* ignore */
    }
  };

  const emitCompletion = (fullText: string, usage?: TokenUsage) => {
    ensureHeadersStarted();
    const extracted = toolsActive
      ? extractToolCalls(fullText, allowedToolNames, toolSchemas)
      : { content: fullText, toolCalls: [] };
    const { content, toolCalls } = extracted;

    if (format === "openai") {
      if (toolsActive) {
        if (content) {
          res.write(
            buildSseChunk({
              id: openaiId,
              model: normalized.model,
              created,
              content,
            }),
          );
        }
        for (const [idx, tc] of toolCalls.entries()) {
          res.write(
            buildSseChunk({
              id: openaiId,
              model: normalized.model,
              created,
              toolCalls: [
                {
                  index: idx,
                  id: tc.id,
                  type: "function",
                  function: { name: tc.function.name, arguments: "" },
                },
              ],
            }),
          );
          res.write(
            buildSseChunk({
              id: openaiId,
              model: normalized.model,
              created,
              toolCalls: [
                {
                  index: idx,
                  function: { arguments: tc.function.arguments },
                },
              ],
            }),
          );
        }
      }
      res.write(
        buildSseChunk({
          id: openaiId,
          model: normalized.model,
          created,
          finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
          usage,
        }),
      );
      endStream();
      return;
    }

    if (format === "anthropic") {
      let blockIdx = 0;
      if (toolsActive) {
        if (content) {
          res.write(
            buildAnthropicSseEvent("content_block_start", {
              type: "content_block_start",
              index: blockIdx,
              content_block: { type: "text", text: "" },
            }),
          );
          res.write(
            buildAnthropicSseEvent("content_block_delta", {
              type: "content_block_delta",
              index: blockIdx,
              delta: { type: "text_delta", text: content },
            }),
          );
          res.write(
            buildAnthropicSseEvent("content_block_stop", {
              type: "content_block_stop",
              index: blockIdx,
            }),
          );
          blockIdx += 1;
        }
        for (const tc of toolCalls) {
          res.write(
            buildAnthropicSseEvent("content_block_start", {
              type: "content_block_start",
              index: blockIdx,
              content_block: {
                type: "tool_use",
                id: tc.id,
                name: tc.function.name,
                input: {},
              },
            }),
          );
          res.write(
            buildAnthropicSseEvent("content_block_delta", {
              type: "content_block_delta",
              index: blockIdx,
              delta: { type: "input_json_delta", partial_json: tc.function.arguments },
            }),
          );
          res.write(
            buildAnthropicSseEvent("content_block_stop", {
              type: "content_block_stop",
              index: blockIdx,
            }),
          );
          blockIdx += 1;
        }
      } else if (textBlockOpened) {
        res.write(
          buildAnthropicSseEvent("content_block_stop", {
            type: "content_block_stop",
            index: 0,
          }),
        );
      } else if (content) {
        res.write(
          buildAnthropicSseEvent("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          }),
        );
        res.write(
          buildAnthropicSseEvent("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: content },
          }),
        );
        res.write(
          buildAnthropicSseEvent("content_block_stop", {
            type: "content_block_stop",
            index: 0,
          }),
        );
      }

      res.write(
        buildAnthropicSseEvent("message_delta", {
          type: "message_delta",
          delta: {
            stop_reason: toolCalls.length > 0 ? "tool_use" : "end_turn",
            stop_sequence: null,
          },
          usage: formatAnthropicUsage(usage),
        }),
      );
      res.write(buildAnthropicSseEvent("message_stop", { type: "message_stop" }));
      endStream();
      return;
    }

    // OpenAI Responses API streaming
    let outputIdx = 0;
    const outputItems: Array<Record<string, unknown>> = [];

    if (toolsActive) {
      if (content) {
        const msgItem = {
          id: responsesMsgId,
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: content, annotations: [] }],
        };
        res.write(
          buildResponsesSseEvent("response.output_item.added", {
            type: "response.output_item.added",
            output_index: outputIdx,
            item: {
              id: responsesMsgId,
              type: "message",
              status: "in_progress",
              role: "assistant",
              content: [],
            },
          }),
        );
        res.write(
          buildResponsesSseEvent("response.output_text.delta", {
            type: "response.output_text.delta",
            output_index: outputIdx,
            content_index: 0,
            delta: content,
          }),
        );
        res.write(
          buildResponsesSseEvent("response.output_text.done", {
            type: "response.output_text.done",
            output_index: outputIdx,
            content_index: 0,
            text: content,
          }),
        );
        res.write(
          buildResponsesSseEvent("response.output_item.done", {
            type: "response.output_item.done",
            output_index: outputIdx,
            item: msgItem,
          }),
        );
        outputItems.push(msgItem);
        outputIdx += 1;
      }

      for (const tc of toolCalls) {
        const fcId = makeItemId("fc");
        res.write(
          buildResponsesSseEvent("response.output_item.added", {
            type: "response.output_item.added",
            output_index: outputIdx,
            item: {
              id: fcId,
              type: "function_call",
              status: "in_progress",
              call_id: tc.id,
              name: tc.function.name,
              arguments: "",
            },
          }),
        );
        res.write(
          buildResponsesSseEvent("response.function_call_arguments.delta", {
            type: "response.function_call_arguments.delta",
            output_index: outputIdx,
            call_id: tc.id,
            delta: tc.function.arguments,
          }),
        );
        res.write(
          buildResponsesSseEvent("response.function_call_arguments.done", {
            type: "response.function_call_arguments.done",
            output_index: outputIdx,
            call_id: tc.id,
            arguments: tc.function.arguments,
          }),
        );
        const fcItem = {
          id: fcId,
          type: "function_call",
          status: "completed",
          call_id: tc.id,
          name: tc.function.name,
          arguments: tc.function.arguments,
        };
        res.write(
          buildResponsesSseEvent("response.output_item.done", {
            type: "response.output_item.done",
            output_index: outputIdx,
            item: fcItem,
          }),
        );
        outputItems.push(fcItem);
        outputIdx += 1;
      }
    } else {
      const finalText = textBlockOpened ? streamedText : content;
      if (!textBlockOpened && finalText) {
        res.write(
          buildResponsesSseEvent("response.output_item.added", {
            type: "response.output_item.added",
            output_index: 0,
            item: {
              id: responsesMsgId,
              type: "message",
              status: "in_progress",
              role: "assistant",
              content: [],
            },
          }),
        );
        res.write(
          buildResponsesSseEvent("response.output_text.delta", {
            type: "response.output_text.delta",
            output_index: 0,
            content_index: 0,
            delta: finalText,
          }),
        );
        textBlockOpened = true;
      }
      if (textBlockOpened) {
        const msgItem = {
          id: responsesMsgId,
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: finalText, annotations: [] }],
        };
        res.write(
          buildResponsesSseEvent("response.output_text.done", {
            type: "response.output_text.done",
            output_index: 0,
            content_index: 0,
            text: finalText,
          }),
        );
        res.write(
          buildResponsesSseEvent("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: msgItem,
          }),
        );
        outputItems.push(msgItem);
      }
    }

    res.write(
      buildResponsesSseEvent("response.completed", {
        type: "response.completed",
        response: {
          id: responseId,
          object: "response",
          created_at: created,
          status: "completed",
          model: normalized.model,
          output: outputItems,
          output_text: content,
          ...(usage ? { usage: formatResponsesUsage(usage) } : {}),
        },
      }),
    );
    endStream();
  };

  try {
    await executeModel({
      requestId,
      request: normalized,
      targets,
      server: serverConfig,
      signal,
      callbacks: {
        onDelta: (text) => {
          if (ended || signal.aborted) return;
          if (toolsActive) return; // buffered until completion for tool extraction
          ensureHeadersStarted();
          if (format === "openai") {
            res.write(
              buildSseChunk({
                id: openaiId,
                model: normalized.model,
                created,
                content: text,
              }),
            );
          } else if (format === "anthropic") {
            if (!textBlockOpened) {
              textBlockOpened = true;
              res.write(
                buildAnthropicSseEvent("content_block_start", {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" },
                }),
              );
            }
            res.write(
              buildAnthropicSseEvent("content_block_delta", {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text },
              }),
            );
          } else {
            if (!textBlockOpened) {
              textBlockOpened = true;
              res.write(
                buildResponsesSseEvent("response.output_item.added", {
                  type: "response.output_item.added",
                  output_index: 0,
                  item: {
                    id: responsesMsgId,
                    type: "message",
                    status: "in_progress",
                    role: "assistant",
                    content: [],
                  },
                }),
              );
            }
            streamedText += text;
            res.write(
              buildResponsesSseEvent("response.output_text.delta", {
                type: "response.output_text.delta",
                output_index: 0,
                content_index: 0,
                delta: text,
              }),
            );
          }
        },
        onComplete: (fullText, usage) => {
          if (ended || signal.aborted) return;
          emitCompletion(fullText, usage);
        },
        onError: (err) => {
          stopTimers();
          if (ended) return;
          if (err.status === 499 || signal.aborted) {
            ended = true;
            try {
              res.end();
            } catch {
              /* ignore */
            }
            return;
          }
          if (!headersStarted) {
            ended = true;
            sendModelError(res, format, err);
            return;
          }
          if (format === "anthropic") {
            res.write(
              buildAnthropicSseEvent("error", buildAnthropicErrorBody(err.type, err.message)),
            );
          } else if (format === "openai-responses") {
            res.write(
              buildResponsesSseEvent("error", {
                type: "error",
                error: { type: err.type, message: err.message },
              }),
            );
          } else {
            res.write(`data: ${JSON.stringify(buildErrorBody(err.type, err.message))}\n\n`);
          }
          endStream();
        },
      },
    });
  } finally {
    stopTimers();
  }
}

export function createRequestListener(
  config: AppConfig,
  registry: ModelRegistry,
  fileStore: FileStore = new FileStore({ maxFileBytes: config.server.max_attachment_bytes }),
): http.RequestListener {
  return async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${config.server.host}:${config.server.port}`);
    const requestId = randomUUID();
    const isAnthropicPath =
      url.pathname === "/v1/messages" ||
      url.pathname === "/messages" ||
      url.pathname === "/v1/v1/messages";
    const errFormat: WireFormat = isAnthropicPath ? "anthropic" : "openai";

    try {
      if (req.method === "GET" && url.pathname === "/health") {
        const providers: Record<string, { binary: boolean; adapter: string }> = {};
        for (const id of registry.modelIds()) {
          const { config: mc, adapter } = registry.get(id);
          providers[adapter.name] = {
            binary: binaryExists(mc.executable),
            adapter: adapter.name,
          };
        }
        // Liveness by default: 200 even if some binaries are missing, so an
        // image with only a subset of CLIs still passes HEALTHCHECK.
        // `?strict=1` returns 503 when any configured binary is missing.
        const missing = Object.values(providers).filter((p) => !p.binary).map((p) => p.adapter);
        const status = missing.length === 0 ? "ok" : "degraded";
        const strict = /^(1|true)$/i.test(url.searchParams.get("strict") ?? "");
        sendJson(res, strict && missing.length > 0 ? 503 : 200, {
          status,
          ...(missing.length > 0 ? { missing } : {}),
          providers,
        });
        return;
      }

      if (!isRequestAuthorized(req.headers, config.server.api_key)) {
        res.setHeader("WWW-Authenticate", "Bearer");
        sendJson(
          res,
          401,
          formatErrorBody(errFormat, "authentication_error", "Missing or invalid gateway API key."),
        );
        return;
      }

      if (
        req.method === "GET" &&
        (url.pathname === "/v1/models" ||
          url.pathname === "/models" ||
          url.pathname === "/v1/v1/models")
      ) {
        sendJson(res, 200, {
          object: "list",
          data: registry.listIds().map((id) => ({ id, object: "model" })),
        });
        return;
      }

      // OpenAI-compatible Files API (/v1/files, /files)
      if (url.pathname === "/v1/files" || url.pathname === "/files") {
        if (req.method === "GET") {
          sendJson(res, 200, {
            object: "list",
            data: fileStore.list().map(formatOpenAIFileObject),
          });
          return;
        }
        if (req.method === "POST") {
          const ct = String(req.headers["content-type"] ?? "");
          if (!/^multipart\/form-data\b/i.test(ct)) {
            throw new GatewayError(
              "invalid_request_error",
              "POST /v1/files requires Content-Type: multipart/form-data.",
            );
          }
          const rawBuf = await readBodyBuffer(req, config.server.request_body_limit_bytes);
          const parts = parseMultipartFormData(rawBuf, ct);
          const filePart = parts.find((p) => p.name === "file");
          if (!filePart) {
            throw new GatewayError(
              "invalid_request_error",
              "Missing required multipart field 'file'.",
            );
          }
          const purposePart = parts.find((p) => p.name === "purpose");
          const stored = fileStore.put({
            filename: filePart.filename ?? "upload.bin",
            mimeType: filePart.contentType,
            purpose: purposePart ? purposePart.data.toString("utf8").trim() : "user_data",
            data: filePart.data,
          });
          logInfo("file uploaded", {
            request_id: requestId,
            file_id: stored.id,
            filename: stored.filename,
            mime_type: stored.mimeType,
            bytes: stored.bytes,
          });
          sendJson(res, 200, formatOpenAIFileObject(stored));
          return;
        }
      }

      const fileItemMatch = /^\/(?:v1\/)?files\/([^/]+)(\/content)?$/.exec(url.pathname);
      if (fileItemMatch) {
        const fileId = decodeURIComponent(fileItemMatch[1]!);
        const wantContent = Boolean(fileItemMatch[2]);
        if (req.method === "GET" && wantContent) {
          const entry = fileStore.get(fileId);
          if (!entry) {
            sendJson(res, 404, buildErrorBody("invalid_request_error", `File not found: ${fileId}`));
            return;
          }
          res.writeHead(200, {
            "Content-Type": entry.mimeType,
            "Content-Length": entry.data.length,
          });
          res.end(entry.data);
          return;
        }
        if (req.method === "GET" && !wantContent) {
          const entry = fileStore.get(fileId);
          if (!entry) {
            sendJson(res, 404, buildErrorBody("invalid_request_error", `File not found: ${fileId}`));
            return;
          }
          sendJson(res, 200, formatOpenAIFileObject(entry));
          return;
        }
        if (req.method === "DELETE" && !wantContent) {
          const deleted = fileStore.delete(fileId);
          if (!deleted) {
            sendJson(res, 404, buildErrorBody("invalid_request_error", `File not found: ${fileId}`));
            return;
          }
          sendJson(res, 200, { id: fileId, object: "file", deleted: true });
          return;
        }
      }

      if (
        req.method === "POST" &&
        (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")
      ) {
        await handleCompletionRequest({
          format: "openai",
          req,
          res,
          config,
          registry,
          fileStore,
          requestId,
        });
        return;
      }

      if (req.method === "POST" && isAnthropicPath) {
        await handleCompletionRequest({
          format: "anthropic",
          req,
          res,
          config,
          registry,
          fileStore,
          requestId,
        });
        return;
      }

      if (
        req.method === "POST" &&
        (url.pathname === "/v1/responses" || url.pathname === "/responses")
      ) {
        await handleCompletionRequest({
          format: "openai-responses",
          req,
          res,
          config,
          registry,
          fileStore,
          requestId,
        });
        return;
      }

      sendJson(
        res,
        404,
        formatErrorBody(errFormat, "invalid_request_error", `Not found: ${url.pathname}`),
      );
    } catch (err) {
      if (err instanceof GatewayError) {
        sendJson(res, err.status, formatErrorBody(errFormat, err.type, err.message));
        return;
      }
      logError("unhandled error", {
        request_id: requestId,
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) {
        sendJson(res, 500, formatErrorBody(errFormat, "api_error", "Internal server error."));
      }
    }
  };
}
