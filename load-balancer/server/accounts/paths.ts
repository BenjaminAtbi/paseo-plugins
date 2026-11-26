import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { dataPath } from "../data";

/** Each account's own CLI home (Claude config directory or Codex home): its credentials, the rest shared with the main one. */
export function homesDir(): string {
  return dataPath("homes");
}

/** The config directory the Claude CLI uses when `CLAUDE_CONFIG_DIR` is not set. */
export function mainClaudeDir(): string {
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".claude");
}

/** Claude keeps its global config beside the config directory unless `CLAUDE_CONFIG_DIR` is set. */
export function mainClaudeGlobalConfig(): string {
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim();
  return configured ? join(resolve(configured), ".claude.json") : join(homedir(), ".claude.json");
}

/** The home the Codex CLI uses when `CODEX_HOME` is not set. */
export function mainCodexDir(): string {
  const configured = process.env.CODEX_HOME?.trim();
  return configured ? resolve(configured) : join(homedir(), ".codex");
}
