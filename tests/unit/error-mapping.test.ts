import { describe, it, expect } from "vitest";
import { mapProcessFailure, type RunResult } from "../../src/process/runner.js";

function base(over: Partial<RunResult> = {}): RunResult {
  return {
    stdout: "",
    stderr: "",
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    truncated: false,
    ...over,
  };
}

describe("mapProcessFailure", () => {
  it("maps timeout", () => {
    const err = mapProcessFailure(base({ timedOut: true, exitCode: null }), "claude", "claude");
    expect(err?.type).toBe("timeout_error");
  });

  it("maps missing binary", () => {
    const err = mapProcessFailure(
      base({ exitCode: null, stderr: "spawn claude ENOENT" }),
      "claude",
      "claude",
    );
    expect(err?.type).toBe("cli_not_found");
  });

  it("maps auth failures from stderr", () => {
    const err = mapProcessFailure(
      base({ exitCode: 1, stderr: "Error: authentication required. Please log in." }),
      "claude",
      "claude",
    );
    expect(err?.type).toBe("authentication_error");
  });

  it("maps output limit", () => {
    const err = mapProcessFailure(base({ truncated: true, exitCode: null }), "x", "x");
    expect(err?.type).toBe("output_limit_error");
  });

  it("returns null on success", () => {
    expect(mapProcessFailure(base({ exitCode: 0 }), "x", "x")).toBeNull();
  });

  it("does not treat a successful answer that mentions 401/unauthorized as an auth failure", () => {
    const err = mapProcessFailure(
      base({ exitCode: 0, stdout: '{"type":"result","result":"HTTP 401 Unauthorized means not logged in"}\n' }),
      "claude",
      "claude",
    );
    expect(err).toBeNull();
  });

  it("auth failures are 401 and tell the operator to log the CLI in", () => {
    const err = mapProcessFailure(base({ exitCode: 1, stderr: "Not logged in" }), "claude", "claude");
    expect(err?.status).toBe(401);
    expect(err?.message).toMatch(/log it in/i);
  });
});
