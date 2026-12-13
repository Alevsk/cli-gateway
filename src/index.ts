#!/usr/bin/env node
import http from "node:http";
import { ConfigError, loadConfig, resolveConfigPath } from "./config/load.js";
import { ModelRegistry } from "./config/models.js";
import { createRequestListener } from "./server/routes.js";
import { logInfo, logError } from "./logging/logger.js";
import { activeChildCount, terminateAllChildren } from "./process/runner.js";
import { sandboxFor } from "./sandbox/index.js";

/**
 * Sandboxed agents run real tools and share the network namespace with the
 * gateway: without an API key they could call the gateway itself over
 * loopback, and without the container's egress filter they could reach
 * private networks. Refuse to start in either case (the filter check can be
 * waived with CLI_GATEWAY_EGRESS_FILTER=off, e.g. outside the Docker image).
 */
function assertAgentPrerequisites(agentIds: string[], apiKey: string | undefined): void {
  if (agentIds.length === 0) return;
  const list = agentIds.join(", ");
  if (!apiKey) {
    throw new Error(
      `Models with sandboxed agents (${list}) require an API key: set CLI_GATEWAY_API_KEY ` +
        `(agents share the gateway's network and could otherwise call it over loopback).`,
    );
  }
  const mode = process.env.CLI_GATEWAY_EGRESS_FILTER ?? "auto";
  if (process.env.CLI_GATEWAY_EGRESS_LOADED !== "1" && mode !== "off") {
    throw new Error(
      `Models with sandboxed agents (${list}) need the egress filter (docker/egress.nft), ` +
        `which was not loaded: run the image with --cap-add NET_ADMIN, or set ` +
        `CLI_GATEWAY_EGRESS_FILTER=off to accept agents reaching private networks.`,
    );
  }
}

async function main(): Promise<void> {
  const resolvedConfig = resolveConfigPath();
  const config = loadConfig(resolvedConfig);
  const registry = new ModelRegistry(config.models, config.server.queue_size, config.fallbacks);
  assertAgentPrerequisites(registry.sandboxedAgentIds(), config.server.api_key);
  // Fail fast if a configured sandbox cannot start on this host/container,
  // rather than failing every request later.
  for (const [name, sandbox] of Object.entries(config.sandboxes)) {
    const used = Object.values(config.models).some((m) => m.sandbox === name);
    if (used) await sandboxFor(sandbox).selfTest?.();
  }
  const server = http.createServer(createRequestListener(config, registry));

  server.listen(config.server.port, config.server.host, () => {
    logInfo("cli-gateway listening", {
      host: config.server.host,
      port: config.server.port,
      models: registry.listIds(),
      sandboxes: Object.fromEntries(
        Object.entries(config.models).map(([id, m]) => [id, m.sandbox ?? "none"]),
      ),
      config: resolvedConfig,
    });
  });

  let shuttingDown = false;
  const shutdown = (sig: NodeJS.Signals) => {
    if (shuttingDown) {
      // Second signal: stop waiting.
      process.exit(1);
    }
    shuttingDown = true;
    logInfo("shutting down", { signal: sig, running_clis: activeChildCount() });
    // Hard deadline below Docker's default 10s stop timeout.
    setTimeout(() => {
      logError("shutdown deadline exceeded; forcing exit");
      process.exit(1);
    }, 8000).unref();
    // Stop accepting new connections; drop idle keep-alive sockets.
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    // Kill running CLIs (SIGTERM, SIGKILL after kill_grace_seconds). In-flight
    // requests then get a 503 / stream error and their sockets close.
    terminateAllChildren()
      .catch(() => undefined)
      .finally(() => {
        // Give responses a moment to flush, then drop whatever is left.
        setTimeout(() => server.closeAllConnections(), 250).unref();
      });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  if (err instanceof ConfigError) {
    // Meant for the operator fixing the file: one problem per line, unescaped.
    process.stderr.write(`${err.message}\n`);
  } else {
    logError("fatal", { error: err instanceof Error ? err.message : String(err) });
  }
  process.exit(1);
});
