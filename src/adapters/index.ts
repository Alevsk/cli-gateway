import type { CliAdapter } from "./base.js";
import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import { GrokAdapter } from "./grok.js";
import { OpenCodeAdapter } from "./opencode.js";

export const ADAPTER_NAMES = ["claude", "codex", "antigravity", "grok", "opencode"] as const;
export type AdapterName = (typeof ADAPTER_NAMES)[number];

const FACTORIES: Record<AdapterName, () => CliAdapter> = {
  claude: () => new ClaudeAdapter(),
  codex: () => new CodexAdapter(),
  antigravity: () => new AntigravityAdapter(),
  grok: () => new GrokAdapter(),
  opencode: () => new OpenCodeAdapter(),
};

export function isAdapterName(name: string): name is AdapterName {
  return (ADAPTER_NAMES as readonly string[]).includes(name);
}

export function createAdapter(name: AdapterName): CliAdapter {
  return FACTORIES[name]();
}
