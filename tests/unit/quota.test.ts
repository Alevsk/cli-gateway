import { describe, it, expect } from "vitest";
import { AntigravityAdapter } from "../../src/adapters/antigravity.js";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { CodexAdapter } from "../../src/adapters/codex.js";
import { GrokAdapter } from "../../src/adapters/grok.js";
import { OpenCodeAdapter } from "../../src/adapters/opencode.js";
import { resetInToEpoch, type CliAdapter } from "../../src/adapters/base.js";
import type { GatewayError } from "../../src/types.js";

/** The error the adapter reports after these stdout lines (JSON events). */
function errorOf(adapter: CliAdapter, events: unknown[]): GatewayError | undefined {
  const state = adapter.createParseState();
  let error: GatewayError | undefined;
  for (const e of events) error = adapter.parseLine(JSON.stringify(e), state).error ?? error;
  return error;
}

// Samples are the CLIs' own error output (agy 1.5.x, Claude Code 2.1.x, codex 0.17x, grok 1.0.x, opencode 1.x/2.x).
describe("quota detection", () => {
  it("agy: result error and the AGY_ERROR stderr line, with the relative reset", () => {
    const agy = new AntigravityAdapter();
    const now = Date.now();
    const err = errorOf(agy, [
      {
        event: "result",
        result: {
          status: "ERROR",
          response: "",
          error: "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h2m3s.",
        },
      },
    ]);
    expect(err).toMatchObject({ type: "rate_limit_error", status: 429, reason: "quota" });
    expect(err!.retryAt! - now).toBeGreaterThanOrEqual(3723_000 - 1000);
    expect(err!.retryAt! - now).toBeLessThan(3723_000 + 5000);

    const fromStderr = agy.detectError!(
      'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Resets in 3h22m19s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}\n',
    );
    expect(fromStderr?.reason).toBe("quota");

    const other = errorOf(agy, [{ event: "result", result: { status: "ERROR", error: "internal error" } }]);
    expect(other).toMatchObject({ type: "api_error", reason: undefined });
  });

  it("claude: rate_limit_event rejected + is_error result, with resetsAt", () => {
    const err = errorOf(new ClaudeAdapter(), [
      { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1793944200 } },
      { type: "assistant", message: { content: [{ text: "You've hit your 5-hour limit" }] }, error: "rate_limit", is_api_error_message: true },
      { type: "result", is_error: true, result: "You've hit your 5-hour limit · resets 1:50pm" },
    ]);
    expect(err).toMatchObject({ reason: "quota", retryAt: 1793944200_000 });
    expect(
      errorOf(new ClaudeAdapter(), [{ type: "result", is_error: true, api_error_status: 429, result: "x" }])?.reason,
    ).toBe("quota");
    expect(errorOf(new ClaudeAdapter(), [{ type: "result", is_error: true, result: "overloaded" }])?.reason).toBeUndefined();
    // A rejected rate_limit_event alone (e.g. the turn went on with overage) doesn't make a
    // later, unrelated error a quota refusal.
    expect(
      errorOf(new ClaudeAdapter(), [
        { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1793944200, isUsingOverage: true } },
        { type: "result", is_error: true, result: "overloaded" },
      ])?.reason,
    ).toBeUndefined();
  });

  it("codex: usage-limit error event (curly apostrophe), not its Reconnecting retries", () => {
    const codex = new CodexAdapter();
    expect(
      errorOf(codex, [
        { type: "error", message: "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:57 PM." },
      ])?.reason,
    ).toBe("quota");
    expect(errorOf(codex, [{ type: "error", message: "Reconnecting... 1/5 (last status: 429 Too Many Requests)" }])).toBeUndefined();
    expect(errorOf(codex, [{ type: "turn.failed", error: { message: "stream disconnected" } }])?.reason).toBeUndefined();
  });

  it("grok: plan-limit error events, not transient throttling", () => {
    const grok = new GrokAdapter();
    expect(
      errorOf(grok, [{ type: "error", message: "You’ve reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits." }])?.reason,
    ).toBe("quota");
    expect(errorOf(grok, [{ type: "error", message: "You’ve hit the rate limit for your plan. Upgrade your account or try again later." }])?.reason).toBe("quota");
    expect(
      errorOf(grok, [{ type: "error", message: "Rate limited: stream error (rate_limit_error): rate limit - Semaphore timeout after 2000ms" }])?.reason,
    ).toBeUndefined();
  });

  it("opencode: 1.x APIError 429 and 2.x typed provider limits", () => {
    const oc = new OpenCodeAdapter();
    expect(errorOf(oc, [{ type: "error", error: { name: "APIError", data: { message: "Too Many Requests", statusCode: 429 } } }])?.reason).toBe("quota");
    const v2 = errorOf(oc, [{ type: "error", error: { type: "provider.quota", message: "quota", status: 429, retryAfterMs: 60_000 } }]);
    expect(v2?.reason).toBe("quota");
    expect(v2!.retryAt).toBeGreaterThan(Date.now());
    expect(errorOf(oc, [{ type: "error", error: { type: "go-limit", message: "OpenCode Go weekly usage limit reached." } }])?.reason).toBe("quota");
    expect(errorOf(oc, [{ type: "error", error: { type: "provider.no-route", message: "Model unavailable" } }])?.reason).toBeUndefined();
    expect(errorOf(oc, [{ type: "error", error: { type: "context-limit", message: "too long" } }])?.reason).toBeUndefined();
  });

  it("parses agy's relative reset times", () => {
    expect(resetInToEpoch("Resets in 132h6m57s.", 0)).toBe((132 * 3600 + 6 * 60 + 57) * 1000);
    expect(resetInToEpoch("Resets in 45s", 0)).toBe(45_000);
    expect(resetInToEpoch("no reset here", 0)).toBeUndefined();
  });
});
