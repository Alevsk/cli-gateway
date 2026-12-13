import { randomUUID } from "node:crypto";
import { GatewayError } from "../types.js";
import {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  normalizeMimeType,
  sniffMimeType,
} from "../normalization/attachments.js";

export type StoredFile = {
  id: string;
  filename: string;
  mimeType: string;
  purpose: string;
  bytes: number;
  createdAt: number;
  expiresAt: number;
  data: Buffer;
};

export type FileStoreOptions = {
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
  ttlMs?: number;
};

const DEFAULT_STORE_MAX_TOTAL_BYTES = 64 * 1024 * 1024; // 64 MiB total across uploaded files
const DEFAULT_STORE_MAX_FILES = 64;
const DEFAULT_STORE_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Bounded in-memory OpenAI-compatible Files store (`POST /v1/files`).
 * Keeps memory strictly capped via per-file limit, total-byte cap, file count
 * cap, and TTL eviction (safe for constrained containers).
 */
export class FileStore {
  private readonly files = new Map<string, StoredFile>();
  private totalBytes = 0;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxFiles: number;
  private readonly ttlMs: number;

  constructor(opts: FileStoreOptions = {}) {
    this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    this.maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_STORE_MAX_TOTAL_BYTES;
    this.maxFiles = opts.maxFiles ?? DEFAULT_STORE_MAX_FILES;
    this.ttlMs = opts.ttlMs ?? DEFAULT_STORE_TTL_MS;
  }

  private pruneExpired(now = Date.now()): void {
    for (const [id, entry] of this.files) {
      if (entry.expiresAt <= now) {
        this.files.delete(id);
        this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
      }
    }
  }

  put(opts: {
    filename: string;
    mimeType?: string;
    purpose?: string;
    data: Buffer;
  }): StoredFile {
    const now = Date.now();
    this.pruneExpired(now);

    if (opts.data.length === 0) {
      throw new GatewayError("invalid_request_error", "Uploaded file must not be empty.");
    }
    if (opts.data.length > this.maxFileBytes) {
      throw new GatewayError(
        "invalid_request_error",
        `Uploaded file (${opts.data.length} bytes) exceeds maximum allowed size (${this.maxFileBytes} bytes).`,
        413,
      );
    }

    // Evict oldest files (FIFO) if needed to stay within count and memory caps
    while (
      this.files.size >= this.maxFiles ||
      this.totalBytes + opts.data.length > this.maxTotalBytes
    ) {
      const oldestKey = this.files.keys().next().value as string | undefined;
      if (!oldestKey) break;
      const oldest = this.files.get(oldestKey)!;
      this.files.delete(oldestKey);
      this.totalBytes = Math.max(0, this.totalBytes - oldest.bytes);
    }

    const sniffed =
      !opts.mimeType || opts.mimeType === "application/octet-stream"
        ? sniffMimeType(opts.data)
        : undefined;
    const filename = opts.filename.trim() || "upload.bin";
    const mimeType = normalizeMimeType(sniffed ?? opts.mimeType, filename);
    const id = `file-${randomUUID().replace(/-/g, "").slice(0, 24)}`;

    const entry: StoredFile = {
      id,
      filename,
      mimeType,
      purpose: (opts.purpose ?? "user_data").trim() || "user_data",
      bytes: opts.data.length,
      createdAt: Math.floor(now / 1000),
      expiresAt: now + this.ttlMs,
      data: opts.data,
    };
    this.files.set(id, entry);
    this.totalBytes += entry.bytes;
    return entry;
  }

  get(id: string): StoredFile | undefined {
    this.pruneExpired();
    return this.files.get(id);
  }

  list(): StoredFile[] {
    this.pruneExpired();
    return [...this.files.values()];
  }

  delete(id: string): boolean {
    const entry = this.files.get(id);
    if (!entry) return false;
    this.files.delete(id);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
    return true;
  }

  clear(): void {
    this.files.clear();
    this.totalBytes = 0;
  }
}

export function formatOpenAIFileObject(f: StoredFile) {
  return {
    id: f.id,
    object: "file",
    bytes: f.bytes,
    created_at: f.createdAt,
    filename: f.filename,
    purpose: f.purpose,
    status: "processed",
  };
}

export type MultipartPart = {
  name: string;
  filename?: string;
  contentType?: string;
  data: Buffer;
};

/**
 * Minimal RFC 7578 `multipart/form-data` parser operating directly on raw Buffers
 * so binary uploads (PNG, PDF, WAV, etc.) are preserved byte-for-byte with zero
 * external dependencies.
 */
export function parseMultipartFormData(body: Buffer, contentTypeHeader: string): MultipartPart[] {
  const bMatch = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentTypeHeader);
  const boundary = bMatch?.[1] ?? bMatch?.[2];
  if (!boundary) {
    throw new GatewayError(
      "invalid_request_error",
      "Content-Type multipart/form-data is missing a boundary parameter.",
    );
  }

  const delim = Buffer.from(`--${boundary}`);
  const crlf2 = Buffer.from("\r\n\r\n");
  const parts: MultipartPart[] = [];

  let pos = body.indexOf(delim);
  if (pos < 0) {
    throw new GatewayError("invalid_request_error", "Malformed multipart/form-data body.");
  }

  while (pos >= 0) {
    pos += delim.length;
    // Check for closing boundary `--`
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) break;
    // Skip leading CRLF after boundary
    if (body[pos] === 0x0d && body[pos + 1] === 0x0a) pos += 2;
    else if (body[pos] === 0x0a) pos += 1;

    const nextDelim = body.indexOf(delim, pos);
    if (nextDelim < 0) break;

    const headerEnd = body.indexOf(crlf2, pos);
    if (headerEnd < 0 || headerEnd > nextDelim) {
      pos = nextDelim;
      continue;
    }

    const headerText = body.subarray(pos, headerEnd).toString("utf8");
    const dataStart = headerEnd + 4;
    // Strip trailing CRLF immediately preceding next boundary
    let dataEnd = nextDelim;
    if (dataEnd >= dataStart + 2 && body[dataEnd - 2] === 0x0d && body[dataEnd - 1] === 0x0a) {
      dataEnd -= 2;
    } else if (dataEnd >= dataStart + 1 && body[dataEnd - 1] === 0x0a) {
      dataEnd -= 1;
    }

    let name = "";
    let filename: string | undefined;
    let contentType: string | undefined;
    for (const line of headerText.split(/\r?\n/)) {
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const val = line.slice(colon + 1).trim();
      if (key === "content-disposition") {
        const nameMatch = /\bname="([^"]*)"/i.exec(val);
        if (nameMatch) name = nameMatch[1]!;
        const fnMatch = /\bfilename="([^"]*)"/i.exec(val);
        if (fnMatch) filename = fnMatch[1]!;
      } else if (key === "content-type") {
        contentType = val;
      }
    }

    if (name) {
      parts.push({
        name,
        ...(filename !== undefined ? { filename } : {}),
        ...(contentType !== undefined ? { contentType } : {}),
        data: Buffer.from(body.subarray(dataStart, dataEnd)),
      });
    }

    pos = nextDelim;
  }

  return parts;
}
