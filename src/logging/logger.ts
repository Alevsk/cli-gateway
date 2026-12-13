export type LogFields = Record<string, unknown>;

const SECRET_PATTERNS = [
  /sk-[a-zA-Z0-9_-]{10,}/g,
  /xai-[a-zA-Z0-9_-]{10,}/g,
  /Bearer\s+[a-zA-Z0-9._-]+/gi,
  /api[_-]?key["']?\s*[:=]\s*["']?[^\s,"']+/gi,
  /authorization["']?\s*[:=]\s*["']?[^\s,"']+/gi,
  /password["']?\s*[:=]\s*["']?[^\s,"']+/gi,
  /token["']?\s*[:=]\s*["']?[^\s,"']+/gi,
];

export function redact(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

export function logInfo(message: string, fields: LogFields = {}): void {
  const line = JSON.stringify({
    level: "info",
    ts: new Date().toISOString(),
    msg: message,
    ...sanitizeFields(fields),
  });
  process.stdout.write(line + "\n");
}

export function logError(message: string, fields: LogFields = {}): void {
  const line = JSON.stringify({
    level: "error",
    ts: new Date().toISOString(),
    msg: message,
    ...sanitizeFields(fields),
  });
  process.stderr.write(line + "\n");
}

export function logWarn(message: string, fields: LogFields = {}): void {
  const line = JSON.stringify({
    level: "warn",
    ts: new Date().toISOString(),
    msg: message,
    ...sanitizeFields(fields),
  });
  process.stderr.write(line + "\n");
}

function sanitizeFields(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === "string") out[k] = redact(v);
    else out[k] = v;
  }
  return out;
}
