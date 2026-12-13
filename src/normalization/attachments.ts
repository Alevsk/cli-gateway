import fs from "node:fs/promises";
import path from "node:path";
import { GatewayError, type NormalizedAttachment, type NormalizedMessage, type NormalizedRequest } from "../types.js";

export const DEFAULT_MAX_ATTACHMENTS_PER_REQUEST = 16;
export const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MiB per file
export const DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MiB per request
/** Small UTF-8 text/code files up to this limit can be inlined directly into prompts. */
export const MAX_INLINE_TEXT_BYTES = 64 * 1024; // 64 KiB

export type FileResolver = (fileId: string) => { filename: string; mimeType: string; data: Buffer } | undefined;

export type AttachmentLimits = {
  maxCount?: number;
  maxBytes?: number;
  maxTotalBytes?: number;
};

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/html": ".html",
  "text/xml": ".xml",
  "application/json": ".json",
  "application/xml": ".xml",
  "application/yaml": ".yaml",
  "text/yaml": ".yaml",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
  "audio/mp4": ".m4a",
  "audio/flac": ".flac",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
};

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".html": "text/html",
  ".htm": "text/html",
  ".xml": "application/xml",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".toml": "text/plain",
  ".ini": "text/plain",
  ".log": "text/plain",
  ".py": "text/x-python",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".jsx": "text/javascript",
  ".go": "text/x-go",
  ".rs": "text/x-rust",
  ".sh": "text/x-shellscript",
  ".bash": "text/x-shellscript",
  ".sql": "text/x-sql",
  ".c": "text/x-c",
  ".h": "text/x-c",
  ".cpp": "text/x-c++",
  ".java": "text/x-java",
  ".rb": "text/x-ruby",
  ".php": "text/x-php",
  ".css": "text/css",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

export function inferMimeType(filename?: string, fallback = "application/octet-stream"): string {
  if (filename) {
    const ext = path.extname(filename).toLowerCase();
    if (ext && EXT_TO_MIME[ext]) return EXT_TO_MIME[ext]!;
  }
  return fallback;
}

export function normalizeMimeType(raw?: string, filename?: string): string {
  if (raw && typeof raw === "string") {
    const base = raw.split(";")[0]?.trim().toLowerCase();
    if (base === "image/jpg") return "image/jpeg";
    if (base === "audio/mp3") return "audio/mpeg";
    if (base && base !== "application/octet-stream") return base;
  }
  return inferMimeType(filename);
}

/** Detect MIME type from leading magic bytes when header/filename is generic. */
export function sniffMimeType(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 6 && (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return "image/gif";
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-") {
    return "application/pdf";
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WAVE") {
    return "audio/wav";
  }
  return undefined;
}

export function isImageMime(mimeType: string): boolean {
  return mimeType.startsWith("image/");
}

export function isClaudeNativeImageMime(mimeType: string): boolean {
  return (
    mimeType === "image/png" ||
    mimeType === "image/jpeg" ||
    mimeType === "image/gif" ||
    mimeType === "image/webp"
  );
}

export function isTextLikeAttachment(att: Pick<NormalizedAttachment, "mimeType" | "data">): boolean {
  const m = att.mimeType.toLowerCase();
  const textMime =
    m.startsWith("text/") ||
    m === "application/json" ||
    m === "application/x-ndjson" ||
    m === "application/xml" ||
    m === "application/yaml" ||
    m === "application/javascript" ||
    m === "application/typescript" ||
    m === "application/x-sh" ||
    m.endsWith("+json") ||
    m.endsWith("+xml");
  if (!textMime) return false;
  // Reject binary payloads containing NUL bytes even if mislabeled text/*
  const sample = att.data.subarray(0, Math.min(att.data.length, 4096));
  return !sample.includes(0);
}

export function decodeBase64Strict(raw: string, fieldName: string): Buffer {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned) {
    throw new GatewayError("invalid_request_error", `${fieldName} must not be empty.`);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
    throw new GatewayError("invalid_request_error", `${fieldName} is not valid base64.`);
  }
  return Buffer.from(cleaned, "base64");
}

/**
 * Parse a `data:<mime>[;base64],<payload>` URI. Rejects remote http(s):// URLs
 * to prevent SSRF from inside internal container networks.
 */
export function parseDataUri(
  rawUrl: string,
  fieldName: string,
  fallbackFilename?: string,
): { mimeType: string; data: Buffer } {
  const trimmed = rawUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    throw new GatewayError(
      "invalid_request_error",
      `${fieldName}: remote http(s) URLs are not fetched by cli-gateway (SSRF protection). Send a base64 data: URI or upload via POST /v1/files instead.`,
    );
  }
  const match = /^data:([^;,]*)(;[^,]*)?,([\s\S]*)$/i.exec(trimmed);
  if (!match) {
    throw new GatewayError(
      "invalid_request_error",
      `${fieldName} must be a valid data: URI (e.g. data:image/png;base64,...).`,
    );
  }
  const rawMime = match[1]?.trim() || "";
  const params = match[2] || "";
  const payload = match[3] || "";
  const isBase64 = /;base64/i.test(params);
  const data = isBase64
    ? decodeBase64Strict(payload, fieldName)
    : Buffer.from(decodeURIComponent(payload), "utf8");
  const sniffed = !rawMime || rawMime === "application/octet-stream" ? sniffMimeType(data) : undefined;
  const mimeType = normalizeMimeType(sniffed ?? rawMime, fallbackFilename);
  return { mimeType, data };
}

export function buildAttachmentFromData(opts: {
  data: Buffer;
  mimeType?: string;
  filename?: string;
  index: number;
}): NormalizedAttachment {
  const sniffed =
    !opts.mimeType || opts.mimeType === "application/octet-stream"
      ? sniffMimeType(opts.data)
      : undefined;
  const mimeType = normalizeMimeType(sniffed ?? opts.mimeType, opts.filename);
  const ext = MIME_TO_EXT[mimeType] ?? "";
  const filename =
    opts.filename && opts.filename.trim()
      ? opts.filename.trim()
      : `attachment-${opts.index}${ext || ".bin"}`;
  return { filename, mimeType, data: opts.data };
}

/** Parse OpenAI Chat Completions `image_url` or Responses `input_image` part. */
export function parseImageUrlAttachment(
  part: Record<string, unknown>,
  index: number,
): NormalizedAttachment {
  const rawImg = part.image_url;
  const url =
    typeof rawImg === "string"
      ? rawImg
      : rawImg && typeof rawImg === "object" && typeof (rawImg as Record<string, unknown>).url === "string"
        ? ((rawImg as Record<string, unknown>).url as string)
        : "";
  if (!url.trim()) {
    throw new GatewayError("invalid_request_error", "Image part is missing 'image_url'.");
  }
  const { mimeType, data } = parseDataUri(url, "image_url");
  return buildAttachmentFromData({ data, mimeType, index });
}

/** Parse OpenAI Chat Completions `file` or Responses `input_file` part. */
export function parseOpenAIFileAttachment(
  part: Record<string, unknown>,
  index: number,
  fileResolver?: FileResolver,
): NormalizedAttachment {
  // Chat Completions nests under `part.file`, Responses API puts fields at top level
  const obj =
    part.file && typeof part.file === "object" && !Array.isArray(part.file)
      ? (part.file as Record<string, unknown>)
      : part;

  const filename = typeof obj.filename === "string" ? obj.filename.trim() : undefined;
  const fileUrl = typeof obj.file_url === "string" ? obj.file_url.trim() : undefined;
  const fileData = typeof obj.file_data === "string" ? obj.file_data.trim() : undefined;
  const fileId = typeof obj.file_id === "string" ? obj.file_id.trim() : undefined;

  if (fileUrl) {
    const { mimeType, data } = parseDataUri(fileUrl, "file_url", filename);
    return buildAttachmentFromData({ data, mimeType, filename, index });
  }

  if (fileData) {
    if (fileData.startsWith("data:")) {
      const { mimeType, data } = parseDataUri(fileData, "file_data", filename);
      return buildAttachmentFromData({ data, mimeType, filename, index });
    }
    const data = decodeBase64Strict(fileData, "file_data");
    return buildAttachmentFromData({ data, filename, index });
  }

  if (fileId) {
    const stored = fileResolver?.(fileId);
    if (!stored) {
      throw new GatewayError(
        "invalid_request_error",
        `Unknown or expired file_id '${fileId}'. Upload files via POST /v1/files first or pass inline base64 file_data.`,
      );
    }
    return buildAttachmentFromData({
      data: stored.data,
      mimeType: stored.mimeType,
      filename: filename || stored.filename,
      index,
    });
  }

  throw new GatewayError(
    "invalid_request_error",
    "File content part requires 'file_data' (base64 or data: URI) or 'file_id'.",
  );
}

/** Parse OpenAI `input_audio` part. */
export function parseInputAudioAttachment(
  part: Record<string, unknown>,
  index: number,
): NormalizedAttachment {
  const audio = (part.input_audio ?? part) as Record<string, unknown>;
  const rawData = typeof audio.data === "string" ? audio.data.trim() : "";
  const format = typeof audio.format === "string" ? audio.format.trim().toLowerCase() : "wav";
  if (!rawData) {
    throw new GatewayError("invalid_request_error", "input_audio part requires base64 'data'.");
  }
  const data = decodeBase64Strict(rawData, "input_audio.data");
  const ext = format.startsWith(".") ? format : `.${format}`;
  const mimeType = EXT_TO_MIME[ext] ?? `audio/${format}`;
  return buildAttachmentFromData({
    data,
    mimeType,
    filename: `audio-${index}${ext}`,
    index,
  });
}

/** Parse Anthropic `image` or `document` content block. */
export function parseAnthropicMediaAttachment(
  block: Record<string, unknown>,
  index: number,
): NormalizedAttachment {
  const kind = block.type === "document" ? "document" : "image";
  const title = typeof block.title === "string" && block.title.trim() ? block.title.trim() : undefined;
  const source = block.source as Record<string, unknown> | undefined;
  if (!source || typeof source !== "object") {
    throw new GatewayError("invalid_request_error", `Anthropic '${kind}' block requires 'source'.`);
  }
  const srcType = source.type;
  const mediaType = typeof source.media_type === "string" ? source.media_type.trim() : undefined;

  if (srcType === "url") {
    const url = typeof source.url === "string" ? source.url : "";
    const { mimeType, data } = parseDataUri(url, `${kind}.source.url`, title);
    return buildAttachmentFromData({ data, mimeType, filename: title, index });
  }
  if (srcType === "text") {
    const rawText = typeof source.data === "string" ? source.data : "";
    const data = Buffer.from(rawText, "utf8");
    return buildAttachmentFromData({
      data,
      mimeType: mediaType || "text/plain",
      filename: title,
      index,
    });
  }
  if (srcType === "base64") {
    const rawB64 = typeof source.data === "string" ? source.data : "";
    const data = decodeBase64Strict(rawB64, `${kind}.source.data`);
    return buildAttachmentFromData({
      data,
      mimeType: mediaType,
      filename: title,
      index,
    });
  }
  throw new GatewayError(
    "invalid_request_error",
    `Unsupported Anthropic ${kind} source.type '${String(srcType)}' (supported: base64, text, data: url).`,
  );
}

/** Collect all attachments across all messages in a request in chronological order. */
export function collectRequestAttachments(messages: NormalizedMessage[]): NormalizedAttachment[] {
  const out: NormalizedAttachment[] = [];
  for (const m of messages) {
    if (m.attachments && m.attachments.length > 0) {
      out.push(...m.attachments);
    }
  }
  return out;
}

/** Enforce attachment count and decoded byte limits before spawning a CLI. */
export function validateRequestAttachments(
  request: Pick<NormalizedRequest, "messages">,
  limits?: AttachmentLimits,
): void {
  const all = collectRequestAttachments(request.messages);
  if (all.length === 0) return;
  const maxCount = limits?.maxCount ?? DEFAULT_MAX_ATTACHMENTS_PER_REQUEST;
  const maxBytes = limits?.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
  const maxTotal = limits?.maxTotalBytes ?? Math.max(DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES, maxBytes);

  if (all.length > maxCount) {
    throw new GatewayError(
      "invalid_request_error",
      `Too many attachments (${all.length}); maximum allowed per request is ${maxCount}.`,
    );
  }
  let total = 0;
  for (const att of all) {
    if (att.data.length > maxBytes) {
      throw new GatewayError(
        "invalid_request_error",
        `Attachment '${att.filename}' (${att.data.length} bytes) exceeds maximum allowed size of ${maxBytes} bytes.`,
        413,
      );
    }
    total += att.data.length;
  }
  if (total > maxTotal) {
    throw new GatewayError(
      "invalid_request_error",
      `Total decoded attachment size (${total} bytes) exceeds maximum allowed per request (${maxTotal} bytes).`,
      413,
    );
  }
}

/** Strip directory traversal, null bytes, control chars, and shell-hostile chars from a filename. */
export function sanitizeAttachmentFilename(filename: string, mimeType: string, index: number): string {
  const base = path.basename(filename.replace(/\\/g, "/")).replace(/\0/g, "");
  const ext = path.extname(base).replace(/[^a-zA-Z0-9.]/g, "").slice(0, 12);
  const stemRaw = ext ? base.slice(0, -ext.length) : base;
  const stem = stemRaw
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .replace(/_+/g, "_")
    .slice(0, 80);
  const inferredExt = ext || MIME_TO_EXT[mimeType] || "";
  const safeStem = stem || `file`;
  return `${index}-${safeStem}${inferredExt}`;
}

export type StagedAttachmentsResult = {
  /** Directory created to hold staged files (caller removes in finally). */
  stagingDir: string;
  attachments: NormalizedAttachment[];
};

/**
 * Materialize every request attachment into a private (0700) subdirectory inside
 * `workDir` with mode 0600, populating `stagedPath` and `relativePath` in place.
 */
export async function stageRequestAttachments(
  request: NormalizedRequest,
  workDir: string,
  subDirName: string,
): Promise<StagedAttachmentsResult | undefined> {
  const all = collectRequestAttachments(request.messages);
  if (all.length === 0) return undefined;

  const rawStagingDir = path.join(workDir, subDirName);
  await fs.mkdir(rawStagingDir, { recursive: true, mode: 0o700 });
  const stagingDir = await fs.realpath(rawStagingDir).catch(() => rawStagingDir);

  for (const [i, att] of all.entries()) {
    const safeName = sanitizeAttachmentFilename(att.filename, att.mimeType, i + 1);
    const stagedPath = path.join(stagingDir, safeName);
    await fs.writeFile(stagedPath, att.data, { mode: 0o600 });
    att.stagedPath = stagedPath;
    att.relativePath = path.posix.join(subDirName.replace(/\\/g, "/"), safeName);
  }

  return { stagingDir, attachments: all };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export type AttachmentPromptMode = "staged-files" | "inline-only" | "native-media";

/**
 * Format attachment annotations for a single message during prompt serialization.
 *
 * - `staged-files` (agy, codex, opencode, grok fallback): inlines small UTF-8 text files
 *   for single-turn speed AND lists staged workspace paths so the CLI can read binary/image/PDF
 *   files directly with its native reader or CLI attachment flag.
 * - `native-media` (claude, grok ACP): binary images/PDFs are sent natively as structured
 *   content blocks alongside the text prompt, while UTF-8 text files are inlined directly.
 */
export function formatMessageAttachmentsNote(
  attachments: NormalizedAttachment[],
  mode: AttachmentPromptMode = "staged-files",
): string {
  if (attachments.length === 0) return "";
  const lines: string[] = [];
  for (const att of attachments) {
    const size = formatBytes(att.data.length);
    const canInlineText = isTextLikeAttachment(att) && att.data.length <= MAX_INLINE_TEXT_BYTES;

    if (canInlineText) {
      const text = att.data.toString("utf8");
      const loc = att.stagedPath ? ` path="${att.stagedPath}"` : "";
      lines.push(
        `<attached_file name="${att.filename}" mime="${att.mimeType}" size="${size}"${loc}>\n${text}\n</attached_file>`,
      );
      continue;
    }

    if (mode === "native-media" && (isClaudeNativeImageMime(att.mimeType) || att.mimeType === "application/pdf")) {
      lines.push(`[Attached ${att.mimeType}: ${att.filename} (${size}) — provided natively in this message]`);
      continue;
    }

    if (att.stagedPath) {
      lines.push(
        `[Attached file: ${att.filename} | mime=${att.mimeType} | size=${size} | path=${att.stagedPath}]`,
      );
    } else {
      lines.push(`[Attached file: ${att.filename} | mime=${att.mimeType} | size=${size}]`);
    }
  }
  return lines.join("\n");
}

/**
 * Leading instruction block added for file-reading CLIs (like `agy` or `codex`)
 * whenever a request includes non-inlined binary/media/PDF/large attachments
 * staged in the request's workspace.
 */
export function buildStagedAttachmentsInstruction(
  attachments: NormalizedAttachment[],
): string | undefined {
  const diskFiles = attachments.filter(
    (a) => a.stagedPath && !(isTextLikeAttachment(a) && a.data.length <= MAX_INLINE_TEXT_BYTES),
  );
  if (diskFiles.length === 0) return undefined;

  const list = diskFiles
    .map((a) => `- ${a.stagedPath} (name: ${a.filename}, mime: ${a.mimeType}, size: ${formatBytes(a.data.length)})`)
    .join("\n");

  return [
    "# Attached Files",
    "The user attached the following file(s) in your current working directory:",
    list,
    "Inspect these file(s) using your file reading tool (e.g. read_file) before answering. Do not guess or fabricate their contents.",
  ].join("\n");
}
