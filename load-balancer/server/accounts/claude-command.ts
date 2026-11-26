import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Product } from "../../shared/accounts";

// Which CLI to run: the provider's command from Paseo's config, so this plugin runs the same binary
// Paseo's own agents do, including one installed off the daemon's PATH. Read from the config file
// rather than through Paseo because usage polling runs outside any hook or request.

export interface ClaudeCommand {
  command: string;
  /** Arguments the command needs before the CLI's own, e.g. a script for `node`. */
  args: string[];
}
export type CliCommand = ClaudeCommand;

const CACHE_MS = 30_000;

let cached: { at: number; value: Promise<unknown> } | null = null;

function configPath(): string {
  return join(process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo"), "config.json");
}

/**
 * `agents.providers.<product>.command` as Paseo accepts it: an argv array, or `{ mode: "replace", argv }`.
 * `{ mode: "append" }` adds session flags to the default binary, which the commands this plugin runs
 * (`auth status`, `auth login`, `login`, `-p /usage`) must not get, so it and anything else use the
 * plain binary name.
 */
export function parseCommand(config: unknown, product: Product): CliCommand {
  const command = record(record(record(record(config)?.agents)?.providers)?.[product])?.command;
  const argv = strings(command) ?? (record(command)?.mode === "replace" ? strings(record(command)?.argv) : null);
  return argv ? { command: argv[0], args: argv.slice(1) } : { command: product, args: [] };
}

export function parseClaudeCommand(config: unknown): ClaudeCommand {
  return parseCommand(config, "claude");
}

function config(): Promise<unknown> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;
  const value = readFile(configPath(), "utf8")
    .then((text) => JSON.parse(text) as unknown)
    .catch(() => null);
  cached = { at: Date.now(), value };
  return value;
}

/** The configured command for a product's CLI, re-read at most every 30 seconds. Never rejects. */
export async function cliCommand(product: Product): Promise<CliCommand> {
  return parseCommand(await config(), product);
}

/** The configured Claude Code command. Never rejects. */
export function claudeCommand(): Promise<ClaudeCommand> {
  return cliCommand("claude");
}

/** How to name the command in an error. */
export function describeCommand(claude: CliCommand): string {
  return [claude.command, ...claude.args].join(" ");
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** A non-empty array of non-empty strings, else null. */
function strings(value: unknown): [string, ...string[]] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  return value.every((item) => typeof item === "string" && item.trim() !== "") ? (value as [string, ...string[]]) : null;
}
