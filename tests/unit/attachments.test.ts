import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequestListener } from "../../src/server/routes.js";
import { ModelRegistry } from "../../src/config/models.js";
import { normalizeChatRequest } from "../../src/normalization/request.js";
import { normalizeAnthropicRequest } from "../../src/normalization/anthropic.js";
import { normalizeResponsesRequest } from "../../src/normalization/responses.js";
import {
  sanitizeAttachmentFilename,
  sniffMimeType,
} from "../../src/normalization/attachments.js";
import { FileStore, parseMultipartFormData } from "../../src/server/files.js";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { CodexAdapter } from "../../src/adapters/codex.js";
import { ANTIGRAVITY_DENY_ALL_SETTINGS, AntigravityAdapter } from "../../src/adapters/antigravity.js";
import { GrokAdapter } from "../../src/adapters/grok.js";
import { OpenCodeAdapter } from "../../src/adapters/opencode.js";
import { GatewayError, type AppConfig, type ModelConfig } from "../../src/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const attachFixture = path.resolve(here, "../fixtures/fake-attach-cli.mjs");

// 1x1 red PNG
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_DATA_URI = `data:image/png;base64,${PNG_B64}`;
const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n", "utf8");
const PDF_B64 = PDF_BYTES.toString("base64");
const TXT_BYTES = Buffer.from("SECRET_KEY=VALUE-123\n", "utf8");
const TXT_B64 = TXT_BYTES.toString("base64");

/** Each adapter's least-privilege tool level. */
const LEAST_PRIVILEGE: Record<ModelConfig["adapter"], ModelConfig["tools"]> = {
  claude: "none",
  codex: "read_only",
  grok: "none",
  opencode: "full",
  antigravity: "none",
};

const baseCfg = (adapter: ModelConfig["adapter"], executable: string = adapter): ModelConfig => ({
  adapter,
  executable,
  tools: LEAST_PRIVILEGE[adapter],
  timeout_seconds: 15,
  max_concurrency: 2,
});

describe("attachment normalization across OpenAI, Anthropic, and Responses APIs", () => {
  it("parses OpenAI Chat Completions image_url, file, and input_audio parts", () => {
    const req = normalizeChatRequest({
      model: "antigravity-cli",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Inspect these artifacts." },
            { type: "image_url", image_url: { url: PNG_DATA_URI } },
            {
              type: "file",
              file: { filename: "report.pdf", file_data: `data:application/pdf;base64,${PDF_B64}` },
            },
            {
              type: "input_audio",
              input_audio: { data: Buffer.from("RIFFxxxxWAVE").toString("base64"), format: "wav" },
            },
          ],
        },
      ],
    });
    expect(req.messages[0]!.content).toBe("Inspect these artifacts.");
    const atts = req.messages[0]!.attachments!;
    expect(atts).toHaveLength(3);
    expect(atts[0]!.mimeType).toBe("image/png");
    expect(atts[0]!.filename).toMatch(/\.png$/);
    expect(atts[1]!.mimeType).toBe("application/pdf");
    expect(atts[1]!.filename).toBe("report.pdf");
    expect(atts[2]!.mimeType).toBe("audio/wav");
    expect(atts[2]!.filename).toMatch(/\.wav$/);
  });

  it("parses Anthropic Messages image and document (base64 + text) blocks", () => {
    const req = normalizeAnthropicRequest({
      model: "claude-cli",
      max_tokens: 100,
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } },
            {
              type: "document",
              title: "spec.pdf",
              source: { type: "base64", media_type: "application/pdf", data: PDF_B64 },
            },
            {
              type: "document",
              title: "notes.txt",
              source: { type: "text", media_type: "text/plain", data: "hello world" },
            },
            { type: "text", text: "Summarize." },
          ],
        },
      ],
    });
    expect(req.messages[0]!.content).toBe("Summarize.");
    const atts = req.messages[0]!.attachments!;
    expect(atts).toHaveLength(3);
    expect(atts.map((a) => [a.filename, a.mimeType])).toEqual([
      ["attachment-1.png", "image/png"],
      ["spec.pdf", "application/pdf"],
      ["notes.txt", "text/plain"],
    ]);
  });

  it("parses OpenAI Responses API input_image and input_file items", () => {
    const req = normalizeResponsesRequest({
      model: "antigravity-cli",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "Check PDF and screenshot" },
            { type: "input_image", image_url: PNG_DATA_URI },
            { type: "input_file", filename: "doc.pdf", file_data: PDF_B64 },
          ],
        },
      ],
    });
    expect(req.messages[0]!.content).toBe("Check PDF and screenshot");
    const atts = req.messages[0]!.attachments!;
    expect(atts).toHaveLength(2);
    expect(atts[0]!.mimeType).toBe("image/png");
    expect(atts[1]!.mimeType).toBe("application/pdf");
    expect(atts[1]!.filename).toBe("doc.pdf");
  });

  it("blocks remote http(s) URLs to prevent SSRF", () => {
    expect(() =>
      normalizeChatRequest({
        model: "antigravity-cli",
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: "http://169.254.169.254/latest/meta-data/" } }],
          },
        ],
      }),
    ).toThrow(GatewayError);
  });

  it("sanitizes path traversal filenames and sniffs magic bytes", () => {
    expect(sanitizeAttachmentFilename("../../etc/passwd", "text/plain", 1)).toBe("1-passwd.txt");
    expect(sanitizeAttachmentFilename("..\\..\\evil\0name.pdf", "application/pdf", 2)).toBe("2-evilname.pdf");
    expect(sniffMimeType(Buffer.from(PNG_B64, "base64"))).toBe("image/png");
    expect(sniffMimeType(PDF_BYTES)).toBe("application/pdf");
  });

  it("enforces attachment count and byte size limits", () => {
    expect(() =>
      normalizeChatRequest(
        {
          model: "antigravity-cli",
          messages: [
            {
              role: "user",
              content: [
                { type: "image_url", image_url: { url: PNG_DATA_URI } },
                { type: "image_url", image_url: { url: PNG_DATA_URI } },
              ],
            },
          ],
        },
        { attachmentLimits: { maxCount: 1 } },
      ),
    ).toThrow(/Too many attachments/);

    expect(() =>
      normalizeChatRequest(
        {
          model: "antigravity-cli",
          messages: [
            {
              role: "user",
              content: [{ type: "image_url", image_url: { url: PNG_DATA_URI } }],
            },
          ],
        },
        { attachmentLimits: { maxBytes: 10 } },
      ),
    ).toThrow(/exceeds maximum allowed size/);
  });
});

describe("per-adapter attachment invocation wiring", () => {
  const reqWithMedia = () => {
    const req = normalizeChatRequest({
      model: "m",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Analyze both" },
            { type: "image_url", image_url: { url: PNG_DATA_URI } },
            { type: "file", file: { filename: "spec.pdf", file_data: PDF_B64 } },
            { type: "file", file: { filename: "notes.txt", file_data: `data:text/plain;base64,${TXT_B64}` } },
          ],
        },
      ],
    });
    const atts = req.messages[0]!.attachments!;
    atts[0]!.stagedPath = "/tmp/req/.cli-gateway-attachments/1-attachment-1.png";
    atts[1]!.stagedPath = "/tmp/req/.cli-gateway-attachments/2-spec.pdf";
    atts[2]!.stagedPath = "/tmp/req/.cli-gateway-attachments/3-notes.txt";
    return req;
  };

  it("ClaudeAdapter emits native image + PDF document blocks on stdin and inlines text", () => {
    const inv = new ClaudeAdapter().buildInvocation(reqWithMedia(), baseCfg("claude"));
    const envelope = JSON.parse(inv.stdin!.trim()) as {
      type: string;
      message: { content: Array<{ type: string; text?: string; source?: { media_type: string; data: string } }> };
    };
    expect(envelope.message.content).toHaveLength(3); // image + pdf document + text
    expect(envelope.message.content[0]!.type).toBe("image");
    expect(envelope.message.content[0]!.source?.media_type).toBe("image/png");
    expect(envelope.message.content[1]!.type).toBe("document");
    expect(envelope.message.content[1]!.source?.media_type).toBe("application/pdf");
    expect(envelope.message.content[2]!.text).toContain("SECRET_KEY=VALUE-123");
  });

  it("AntigravityAdapter includes staged file paths and read_file instruction plus inlined text", () => {
    const inv = new AntigravityAdapter().buildInvocation(reqWithMedia(), baseCfg("antigravity", "agy"));
    const envelope = JSON.parse(inv.stdin!.trim()) as {
      event: string;
      message: { content: Array<{ type: string; text: string }> };
    };
    expect(envelope.event).toBe("user");
    expect(envelope.message.content[0]!.type).toBe("text");
    const txt = envelope.message.content[0]!.text;
    expect(txt).toContain("# Attached Files");
    expect(txt).toContain("/tmp/req/.cli-gateway-attachments/1-attachment-1.png");
    expect(txt).toContain("/tmp/req/.cli-gateway-attachments/2-spec.pdf");
    expect(txt).toContain("SECRET_KEY=VALUE-123");
  });

  it("AntigravityAdapter tools: none scopes the read_file(*) deny only for staged binary attachments", () => {
    const cfg: ModelConfig = baseCfg("antigravity", "agy");

    const adapter = new AntigravityAdapter();

    // 1. Plain text request: read_file(*) stays untouched in deny
    const plainReq = normalizeChatRequest({
      model: "m",
      messages: [{ role: "user", content: "hello" }],
    });
    const plainInv = adapter.buildInvocation(plainReq, cfg);
    const plainPerms = JSON.parse(plainInv.args[1]!).permissions as {
      allow: string[];
      deny: string[];
    };
    expect(plainPerms.deny).toContain("read_file(*)");
    expect(plainPerms.allow).toEqual([]);

    // 2. Inline-only small UTF-8 text attachment: read_file(*) stays untouched
    const txtOnlyReq = normalizeChatRequest({
      model: "m",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "read" },
            { type: "file", file: { filename: "notes.txt", file_data: `data:text/plain;base64,${TXT_B64}` } },
          ],
        },
      ],
    });
    txtOnlyReq.messages[0]!.attachments![0]!.stagedPath = "/tmp/fake/.cli-gateway-attachments/1-notes.txt";
    const txtInv = adapter.buildInvocation(txtOnlyReq, cfg);
    const txtPerms = JSON.parse(txtInv.args[1]!).permissions as { allow: string[]; deny: string[] };
    expect(txtPerms.deny).toContain("read_file(*)");
    expect(txtPerms.allow).toEqual([]);

    // 3. Staged binary/media attachment: read_file(*) replaced with complement denies + scoped allow
    const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-scope-test-")));
    const siblingFile = path.join(tmpBase, "secret-sibling.txt");
    const reqDir = path.join(tmpBase, "req-1");
    const attDir = path.join(reqDir, ".cli-gateway-attachments");
    fs.mkdirSync(attDir, { recursive: true });
    fs.writeFileSync(siblingFile, "SECRET");
    const pngPath = path.join(attDir, "1-attachment-1.png");
    fs.writeFileSync(pngPath, Buffer.from(PNG_B64, "base64"));

    try {
      const mediaReq = normalizeChatRequest({
        model: "m",
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: PNG_DATA_URI } }],
          },
        ],
      });
      mediaReq.messages[0]!.attachments![0]!.stagedPath = pngPath;

      const mediaInv = adapter.buildInvocation(mediaReq, cfg);
      const mediaPerms = JSON.parse(mediaInv.args[1]!).permissions as {
        allow: string[];
        deny: string[];
      };

      expect(mediaPerms.allow).toContain(`read_file(${attDir})`);
      expect(mediaPerms.deny).not.toContain("read_file(*)");
      expect(mediaPerms.deny).toContain("command(*)");
      expect(mediaPerms.deny).toContain("write_file(*)");
      expect(mediaPerms.deny).toContain("read_url(*)");
      expect(mediaPerms.deny).toContain("execute_url(*)");
      expect(mediaPerms.deny).toContain("mcp(*)");
      expect(mediaPerms.deny).toContain(`read_file(${siblingFile})`);
      expect(mediaPerms.deny.some((r) => r === "read_file(/etc)" || r === "read_file(/private/etc)")).toBe(true);
      // A scoped request leaves nothing behind: the next request without staged
      // files gets the exact deny-all policy again.
      expect(adapter.buildInvocation(plainReq, cfg).args[1]).toBe(ANTIGRAVITY_DENY_ALL_SETTINGS);

      // tools: full has no settings to scope.
      const fullInv = adapter.buildInvocation(mediaReq, { ...cfg, tools: "full" });
      expect(fullInv.args).not.toContain("--settings");
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("CodexAdapter passes -i <imagePath> before trailing '-' and stages non-image files", () => {
    const inv = new CodexAdapter().buildInvocation(reqWithMedia(), baseCfg("codex"));
    expect(inv.args.at(-1)).toBe("-");
    const idx = inv.args.indexOf("-i");
    expect(idx).toBeGreaterThan(-1);
    expect(inv.args[idx + 1]).toBe("/tmp/req/.cli-gateway-attachments/1-attachment-1.png");
    expect(inv.stdin).toContain("2-spec.pdf");
    expect(inv.stdin).toContain("SECRET_KEY=VALUE-123");
  });

  it("OpenCodeAdapter attaches every staged file via repeatable -f flags before prompt", () => {
    const inv = new OpenCodeAdapter().buildInvocation(reqWithMedia(), baseCfg("opencode"));
    const fIndices = inv.args.map((a, i) => (a === "-f" ? i : -1)).filter((i) => i >= 0);
    expect(fIndices).toHaveLength(3);
    expect(inv.args[fIndices[0]! + 1]).toContain("1-attachment-1.png");
    expect(inv.args[fIndices[1]! + 1]).toContain("2-spec.pdf");
    expect(inv.args[fIndices[2]! + 1]).toContain("3-notes.txt");
  });

  it("GrokAdapter uses native ACP --prompt-json for small image attachments", () => {
    const inv = new GrokAdapter().buildInvocation(reqWithMedia(), baseCfg("grok"));
    const idx = inv.args.indexOf("--prompt-json");
    expect(idx).toBeGreaterThan(-1);
    const blocks = JSON.parse(inv.args[idx + 1]!) as Array<{ type: string; mimeType?: string; data?: string }>;
    expect(blocks[0]!.type).toBe("image");
    expect(blocks[0]!.mimeType).toBe("image/png");
    expect(blocks[0]!.data).toBe(PNG_B64);
    expect(blocks[1]!.type).toBe("text");
    expect(inv.stdinAsFile).toBeUndefined();
  });

  it("parses real usage from antigravity, codex, grok, and opencode events", () => {
    const agy = new AntigravityAdapter();
    const sAgy = agy.createParseState();
    agy.parseLine(
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "ok", usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 40 } },
      }),
      sAgy,
    );
    expect(agy.finalize(sAgy, "").usage).toEqual({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 40 });

    const codex = new CodexAdapter();
    const sCodex = codex.createParseState();
    codex.parseLine(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 15 } }),
      sCodex,
    );
    expect(codex.finalize(sCodex, "").usage).toEqual({ inputTokens: 500, outputTokens: 15, cachedInputTokens: 300 });

    const grok = new GrokAdapter();
    const sGrok = grok.createParseState();
    grok.parseLine(
      JSON.stringify({ type: "end", usage: { input_tokens: 200, output_tokens: 10, cache_read_input_tokens: 150 } }),
      sGrok,
    );
    expect(grok.finalize(sGrok, "").usage).toEqual({ inputTokens: 200, outputTokens: 10, cachedInputTokens: 150 });

    const oc = new OpenCodeAdapter();
    const sOc = oc.createParseState();
    oc.parseLine(
      JSON.stringify({ type: "step_finish", part: { reason: "stop", tokens: { input: 80, output: 12, cache: { read: 20, write: 5 } } } }),
      sOc,
    );
    expect(oc.finalize(sOc, "").usage).toEqual({
      inputTokens: 105,
      outputTokens: 12,
      cachedInputTokens: 20,
      cacheCreationTokens: 5,
    });
  });
});

describe("FileStore and multipart parser", () => {
  it("parses multipart/form-data binary uploads accurately", () => {
    const boundary = "----CliGwBoundary123";
    const pngBuf = Buffer.from(PNG_B64, "base64");
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nuser_data\r\n`),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="shot.png"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      pngBuf,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const parts = parseMultipartFormData(body, `multipart/form-data; boundary=${boundary}`);
    expect(parts).toHaveLength(2);
    expect(parts[0]!.name).toBe("purpose");
    expect(parts[0]!.data.toString("utf8")).toBe("user_data");
    expect(parts[1]!.filename).toBe("shot.png");
    expect(parts[1]!.data.equals(pngBuf)).toBe(true);
  });

  it("enforces FileStore eviction caps", () => {
    const store = new FileStore({ maxFiles: 2, maxTotalBytes: 1024 });
    const a = store.put({ filename: "a.txt", data: Buffer.from("aaa") });
    const b = store.put({ filename: "b.txt", data: Buffer.from("bbb") });
    const c = store.put({ filename: "c.txt", data: Buffer.from("ccc") });
    expect(store.get(a.id)).toBeUndefined();
    expect(store.get(b.id)).toBeDefined();
    expect(store.get(c.id)).toBeDefined();
  });
});

describe("HTTP end-to-end staging, cleanup, and /v1/files integration", () => {
  let srv: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const appCfg: AppConfig = {
      sandboxes: {},
      fallbacks: {},
      server: {
        host: "127.0.0.1",
        port: 0,
        request_body_limit_bytes: 16_777_216,
        max_output_bytes: 1_048_576,
        kill_grace_seconds: 1,
        queue_size: 8,
        debug_log_prompts: false,
        fallback_cooldown_seconds: 300,
      },
      models: {
        "agy-attach": {
          adapter: "antigravity",
          executable: attachFixture,
          tools: "none",
          timeout_seconds: 15,
          max_concurrency: 2,
        },
      },
    };
    const registry = new ModelRegistry(appCfg.models, appCfg.server.queue_size);
    srv = http.createServer(createRequestListener(appCfg, registry));
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("stages inline image + PDF to private temp dir, verifies bytes inside CLI, and cleans up temp dir", async () => {
    const resp = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "agy-attach",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Check staged files" },
              { type: "image_url", image_url: { url: PNG_DATA_URI } },
              { type: "file", file: { filename: "sample.pdf", file_data: PDF_B64 } },
            ],
          },
        ],
      }),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    const report = JSON.parse(body.choices[0]!.message.content) as {
      cwd: string;
      files: Array<{ name: string; size: number }>;
    };
    expect(report.files).toHaveLength(2);
    expect(report.files.map((f) => f.name)).toEqual(["1-attachment-1.png", "2-sample.pdf"]);
    expect(report.files[0]!.size).toBe(Buffer.from(PNG_B64, "base64").length);
    expect(report.files[1]!.size).toBe(PDF_BYTES.length);
    // Temp dir + staged files must be deleted after completion
    expect(fs.existsSync(report.cwd)).toBe(false);
  });

  it("supports POST /v1/files -> file_id reference in /v1/chat/completions -> DELETE /v1/files/:id", async () => {
    const form = new FormData();
    form.append("purpose", "user_data");
    form.append("file", new Blob([PDF_BYTES], { type: "application/pdf" }), "uploaded.pdf");

    const upResp = await fetch(`${baseUrl}/v1/files`, { method: "POST", body: form });
    expect(upResp.status).toBe(200);
    const uploaded = (await upResp.json()) as { id: string; filename: string; bytes: number };
    expect(uploaded.id).toMatch(/^file-/);
    expect(uploaded.filename).toBe("uploaded.pdf");
    expect(uploaded.bytes).toBe(PDF_BYTES.length);

    // List and fetch content
    const listResp = await fetch(`${baseUrl}/v1/files`);
    const listBody = (await listResp.json()) as { data: Array<{ id: string }> };
    expect(listBody.data.some((f) => f.id === uploaded.id)).toBe(true);

    // Use uploaded file_id in chat completions
    const chatResp = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "agy-attach",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Read uploaded PDF" },
              { type: "file", file: { file_id: uploaded.id } },
            ],
          },
        ],
      }),
    });
    expect(chatResp.status).toBe(200);
    const chatBody = (await chatResp.json()) as { choices: Array<{ message: { content: string } }> };
    const report = JSON.parse(chatBody.choices[0]!.message.content) as {
      files: Array<{ name: string; size: number }>;
    };
    expect(report.files).toEqual([{ name: "1-uploaded.pdf", size: PDF_BYTES.length }]);

    // Delete file and verify subsequent reference fails with 400
    const delResp = await fetch(`${baseUrl}/v1/files/${uploaded.id}`, { method: "DELETE" });
    expect(delResp.status).toBe(200);
    const missingResp = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "agy-attach",
        messages: [
          { role: "user", content: [{ type: "file", file: { file_id: uploaded.id } }] },
        ],
      }),
    });
    expect(missingResp.status).toBe(400);
  });
});
