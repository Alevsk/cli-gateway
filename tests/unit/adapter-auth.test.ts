import { describe, it, expect } from "vitest";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { CodexAdapter } from "../../src/adapters/codex.js";
import { GrokAdapter } from "../../src/adapters/grok.js";
import { OpenCodeAdapter } from "../../src/adapters/opencode.js";
import { AntigravityAdapter } from "../../src/adapters/antigravity.js";
import type { CliAdapter } from "../../src/adapters/base.js";
import { mapProcessFailure, type RunResult } from "../../src/process/runner.js";

/**
 * Observed unauthenticated output, captured by running each locally installed CLI
 * with an empty HOME / config dir (env -i, CLAUDE_CONFIG_DIR / CODEX_HOME pointed at
 * a fresh mktemp dir) on 2026-10-06. See docs/adapters.md "Unauthenticated output".
 */
const OBSERVED = {
  // claude 2.1.280: `claude -p --output-format stream-json --verbose` (stdout, exit 1)
  claudeAssistant: {
    type: "assistant",
    message: {
      model: "<synthetic>",
      role: "assistant",
      content: [{ type: "text", text: "Not logged in · Please run /login" }],
    },
    error: "authentication_failed",
    is_api_error_message: true,
  },
  claudeResult: {
    type: "result",
    subtype: "success",
    is_error: true,
    terminal_reason: "api_error",
    result: "Not logged in · Please run /login",
  },
  // codex-cli 0.160.0: `codex exec --json -` (stdout JSONL, exit 1)
  codexReconnect401:
    "Reconnecting... 2/5 (unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: wss://api.openai.com/v1/responses, cf-ray: x)",
  codexFinal401:
    "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses, cf-ray: x, request id: req_x",
  codexReconnectNetwork:
    "Reconnecting... 2/5 (stream disconnected before completion: Operation not permitted (os error 1))",
  // grok 1.0.30: `grok --prompt-file /dev/stdin --output-format streaming-json` (stdout + stderr, exit 1)
  grokMessage:
    "Not signed in. To authenticate without a browser, run:\n  grok login --device-code\n\nAlternatively, set the XAI_API_KEY environment variable or run `grok login` on a machine with a browser.",
  // agy 1.2.17: `agy --output-format stream-json -p=hi` (stdout + stderr, exit 1)
  agyStdout: {
    event: "result",
    result: {
      conversation_id: "",
      status: "ERROR",
      response: "",
      error: "authentication failed or timed out",
      duration_seconds: 0,
      num_turns: 0,
    },
  },
  agyStderr:
    "Error: authentication required. Run 'agy' to log in, then retry.\nerror: authentication failed or timed out\n",
  // opencode 2.0.20 with no provider credentials for the requested provider
  opencodeNoRoute: {
    type: "error",
    sessionID: "ses_x",
    error: { type: "provider.no-route", message: "Model unavailable: openai/gpt-5" },
  },
};

function parse(adapter: CliAdapter, obj: unknown) {
  return adapter.parseLine(JSON.stringify(obj), adapter.createParseState());
}

function expectSanitizedAuth(
  err: { type: string; status: number; message: string } | null | undefined,
  leaked: string,
) {
  expect(err?.type).toBe("authentication_error");
  expect(err?.status).toBe(401);
  expect(err?.message).not.toBe(leaked);
  expect(err?.message).not.toContain(leaked);
  expect(err?.message).toMatch(/log(ged)? ?in|sign(ed)? ?in|credentials/i);
}

describe("claude unauthenticated", () => {
  it("synthetic assistant auth message is not emitted as content and is an auth error", () => {
    const r = parse(new ClaudeAdapter(), OBSERVED.claudeAssistant);
    expect(r.deltas).toEqual([]);
    expectSanitizedAuth(r.error, "Not logged in · Please run /login");
  });

  it("is_error result 'Not logged in' maps to 401", () => {
    const r = parse(new ClaudeAdapter(), OBSERVED.claudeResult);
    expectSanitizedAuth(r.error, "Not logged in · Please run /login");
  });

  it("other is_error results stay api_error 502", () => {
    const r = parse(new ClaudeAdapter(), {
      type: "result",
      is_error: true,
      result: "Overloaded: secret-ish detail",
    });
    expect(r.error?.type).toBe("api_error");
    expect(r.error?.status).toBe(502);
  });
});

describe("codex unauthenticated", () => {
  it("401 during reconnect fails fast as an auth error", () => {
    const r = parse(new CodexAdapter(), { type: "error", message: OBSERVED.codexReconnect401 });
    expect(r.done).toBe(true);
    expectSanitizedAuth(r.error, OBSERVED.codexReconnect401);
  });

  it("turn.failed with 401 maps to auth error", () => {
    const r = parse(new CodexAdapter(), {
      type: "turn.failed",
      error: { message: OBSERVED.codexFinal401 },
    });
    expectSanitizedAuth(r.error, OBSERVED.codexFinal401);
  });

  it("transient Reconnecting... errors are not terminal", () => {
    const r = parse(new CodexAdapter(), { type: "error", message: OBSERVED.codexReconnectNetwork });
    expect(r.error).toBeUndefined();
    expect(r.done).toBeFalsy();
    expect(r.deltas).toEqual([]);
  });
});

describe("grok unauthenticated", () => {
  it("error event 'Not signed in' maps to sanitized 401", () => {
    const r = parse(new GrokAdapter(), { type: "error", message: OBSERVED.grokMessage });
    expectSanitizedAuth(r.error, OBSERVED.grokMessage);
  });

  it("stderr 'Not signed in' maps to 401", () => {
    const err = new GrokAdapter().detectError(`Error: ${OBSERVED.grokMessage}\n`);
    expectSanitizedAuth(err, OBSERVED.grokMessage);
  });
});

describe("antigravity unauthenticated", () => {
  it("result envelope with status ERROR / auth failure maps to 401", () => {
    const r = parse(new AntigravityAdapter(), OBSERVED.agyStdout);
    expectSanitizedAuth(r.error, "authentication failed or timed out");
  });

  it("stderr 'authentication required' maps to 401", () => {
    const err = new AntigravityAdapter().detectError(OBSERVED.agyStderr);
    expectSanitizedAuth(err, "Run 'agy' to log in, then retry.");
  });

  it("result envelope with a response is parsed as content", () => {
    const a = new AntigravityAdapter();
    const st = a.createParseState();
    const r = a.parseLine(
      JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "hello", error: "" } }),
      st,
    );
    expect(r.done).toBe(true);
    expect(r.error).toBeUndefined();
    expect(r.deltas[0]?.content).toBe("hello");
  });
});

describe("opencode errors", () => {
  it("v2 error shape surfaces error.message (not the generic fallback)", () => {
    const r = parse(new OpenCodeAdapter(), OBSERVED.opencodeNoRoute);
    expect(r.error?.type).toBe("api_error");
    expect(r.error?.message).toContain("Model unavailable");
  });

  it("provider auth errors map to sanitized 401", () => {
    const r = parse(new OpenCodeAdapter(), {
      type: "error",
      error: { name: "ProviderAuthError", data: { message: "invalid x-api-key sk-123" } },
    });
    expectSanitizedAuth(r.error, "invalid x-api-key sk-123");
  });

  it("stderr unauth maps to 401", () => {
    const err = new OpenCodeAdapter().detectError("Error: unauthorized\n");
    expect(err?.type).toBe("authentication_error");
    expect(err?.status).toBe(401);
  });
});

describe("mapProcessFailure auth fallback", () => {
  const base: RunResult = {
    stdout: "",
    stderr: "",
    exitCode: 1,
    signal: null,
    timedOut: false,
    aborted: false,
    truncated: false,
  };

  it.each([
    ["claude", "Not logged in · Please run /login"],
    ["grok", OBSERVED.grokMessage],
    ["agy", OBSERVED.agyStderr],
    ["codex", OBSERVED.codexFinal401],
  ])("%s output maps to 401 with a log-in hint", (exe, text) => {
    const err = mapProcessFailure({ ...base, stdout: text }, exe, exe);
    expect(err?.type).toBe("authentication_error");
    expect(err?.status).toBe(401);
    expect(err?.message).toMatch(/log/i);
    expect(err?.message).not.toContain(text);
  });
});
