import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AccountWindow } from "../../shared/accounts";
import type { Identity, Login, LoginProgress, UsageRead } from "./claude";
import { retryDelayMs } from "./claude";
import { cliCommand, describeCommand, type CliCommand } from "./claude-command";
import { mainCodexDir } from "./paths";
import { firstUrl, spawnable, stripAnsi } from "./process";

// Talks to the Codex CLI and ChatGPT for one Codex home (`CODEX_HOME`). The sign-in lives in the
// home's `auth.json`; tokens are read only to ask for usage, and are never logged, stored or
// refreshed here. Codex renews its own token whenever a session runs on the home.

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
/** Variables that would make Codex use an API key instead of the home's ChatGPT sign-in. */
const OVERRIDING_AUTH = ["CODEX_API_KEY"];

/**
 * Launch-environment changes that make a Codex session use `home`'s sign-in (`null`: Codex's own,
 * which is the daemon's `CODEX_HOME` if it has one, else `~/.codex`). A `null` value removes the variable.
 */
export function codexSessionEnv(home: string | null): Record<string, string | null> {
  const patch: Record<string, string | null> = { CODEX_HOME: home ?? (process.env.CODEX_HOME?.trim() || null) };
  for (const key of OVERRIDING_AUTH) if (process.env[key]) patch[key] = "";
  return patch;
}

export function codexEnv(home: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (home) env.CODEX_HOME = home;
  for (const key of OVERRIDING_AUTH) delete env[key];
  return env;
}

interface CodexAuth {
  accessToken: string | null;
  accountId: string | null;
  /** When the access token expires, from its own claims. */
  expiresAt: number | null;
  email: string | null;
  plan: string | null;
  /** Signed in with an API key rather than a ChatGPT plan. */
  apiKey: boolean;
}

function authPath(home: string | null): string {
  return join(home ?? mainCodexDir(), "auth.json");
}

/** JWT claims, decoded locally. */
function claims(token: string | null): Record<string, unknown> | null {
  try {
    const payload = token?.split(".")[1];
    if (!payload) return null;
    const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseCodexAuth(raw: string): CodexAuth | null {
  let file: Record<string, unknown> | null;
  try {
    file = object(JSON.parse(raw));
  } catch {
    return null;
  }
  if (!file) return null;
  const tokens = object(file.tokens);
  const accessToken = str(tokens?.access_token);
  const access = claims(accessToken);
  const id = claims(str(tokens?.id_token));
  const accessAuth = object(access?.["https://api.openai.com/auth"]);
  const idAuth = object(id?.["https://api.openai.com/auth"]);
  const exp = typeof access?.exp === "number" ? access.exp * 1000 : null;
  return {
    accessToken,
    accountId: str(tokens?.account_id) ?? str(accessAuth?.chatgpt_account_id) ?? str(idAuth?.chatgpt_account_id),
    expiresAt: exp,
    email: str(object(access?.["https://api.openai.com/profile"])?.email) ?? str(id?.email),
    plan: str(accessAuth?.chatgpt_plan_type) ?? str(idAuth?.chatgpt_plan_type),
    apiKey: !accessToken && Boolean(str(file.OPENAI_API_KEY)),
  };
}

async function readAuth(home: string | null): Promise<CodexAuth | null> {
  return parseCodexAuth(await readFile(authPath(home), "utf8").catch(() => ""));
}

export function codexIdentityOf(accountId: string | null, email: string): string {
  return `codex:${accountId ?? "personal"}|${email.toLowerCase()}`;
}

/** Who a Codex home is signed in as, from its `auth.json`. */
export async function readCodexIdentity(home: string | null): Promise<Identity> {
  const auth = await readAuth(home);
  if (!auth?.accessToken || !auth.email) return { signedIn: false, email: null, plan: null, identity: null };
  return { signedIn: true, email: auth.email, plan: auth.plan, identity: codexIdentityOf(auth.accountId, auth.email) };
}

/** Codex's own sign-in, or null when it has none (or only an API key). */
export async function mainCodexIdentity(): Promise<string | null> {
  return (await readCodexIdentity(null)).identity;
}

export async function hasCodexCredentials(home: string | null): Promise<boolean> {
  return Boolean((await readAuth(home))?.accessToken);
}

function isFresh(auth: CodexAuth | null): auth is CodexAuth & { accessToken: string } {
  return Boolean(auth?.accessToken) && (!auth?.expiresAt || auth.expiresAt > Date.now() + 60_000);
}

/** Whether Codex's own sign-in holds a token that hasn't expired, so Paseo's own Codex source can read it. */
export async function mainCodexCredentialsFresh(): Promise<boolean> {
  return isFresh(await readAuth(null));
}

/**
 * One usage read from ChatGPT. An expired token is left for Codex to renew: it does whenever a
 * session runs on the home, and renewing it here could race a running session for the refresh token.
 */
export async function readCodexUsage(home: string | null): Promise<UsageRead> {
  const auth = await readAuth(home);
  if (!auth?.accessToken) {
    return {
      kind: "error",
      message: auth?.apiKey ? "Codex is signed in with an API key here, which has no plan usage. Sign in again with ChatGPT." : "Codex has no sign-in in this home. Sign in again.",
    };
  }
  if (!isFresh(auth)) {
    return { kind: "error", message: "Codex's sign-in token has expired. It renews the next time a Codex session runs on this account." };
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.accessToken}`,
    Accept: "application/json",
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
  };
  if (auth.accountId) headers["ChatGPT-Account-Id"] = auth.accountId;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15_000);
  try {
    const response = await fetch(USAGE_URL, { headers, signal: abort.signal });
    if (response.status === 429) return { kind: "limited", retryAfterMs: retryDelayMs(response.headers.get("retry-after")) };
    if (response.status === 401 || response.status === 403) return { kind: "error", message: "ChatGPT rejected this sign-in. Sign in again." };
    if (!response.ok) return { kind: "error", message: `Usage request failed (HTTP ${response.status})` };
    const text = await response.text();
    if (text.trim().startsWith("<")) return { kind: "error", message: "ChatGPT answered the usage request with a web page; trying again later." };
    const parsed = parseCodexUsage(JSON.parse(text));
    return { kind: "ok", windows: parsed.windows, readAt: new Date().toISOString(), cached: false, plan: parsed.plan };
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

type RateLimit = { primary_window?: unknown; secondary_window?: unknown } | null | undefined;

/** Window ids follow Paseo's own Codex source (`five_hour`, `weekly`, `<seconds>s`), so sidebar switches carry over. */
function durationName(seconds: number | null, primary: boolean): { id: string; label: string } {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) {
    return primary ? { id: "unknown_primary", label: "Primary limit" } : { id: "unknown_secondary", label: "Secondary limit" };
  }
  if (seconds === 604_800) return { id: "weekly", label: "Weekly" };
  if (seconds === 18_000) return { id: "five_hour", label: "Session" };
  const units: Array<[number, string]> = [
    [86_400, "day"],
    [3_600, "hour"],
    [60, "minute"],
    [1, "second"],
  ];
  const [size, unit] = units.find(([length]) => seconds % length === 0) ?? [1, "second"];
  return { id: `${seconds}s`, label: `${seconds / size}-${unit}` };
}

function num(value: unknown): number | null {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : null;
}

function windowsOf(rateLimit: RateLimit, scope?: { id: string; label: string }): AccountWindow[] {
  const limit = object(rateLimit);
  if (!limit) return [];
  return (["primary_window", "secondary_window"] as const).flatMap((slot) => {
    const value = object(limit[slot]);
    if (!value) return [];
    const name = durationName(num(value.limit_window_seconds), slot === "primary_window");
    const resetAt = num(value.reset_at);
    return [
      {
        id: scope ? `${scope.id}:${name.id}` : name.id,
        // "Weekly · Code review": a card shows the part after the dot.
        label: scope ? `${name.label} · ${scope.label}` : name.label,
        usedPct: num(value.used_percent),
        resetsAt: resetAt !== null ? new Date(resetAt * 1000).toISOString() : null,
      },
    ];
  });
}

export function parseCodexUsage(body: unknown): { windows: AccountWindow[]; plan: string | null } {
  const record = object(body);
  if (!record) return { windows: [], plan: null };
  const windows = windowsOf(record.rate_limit as RateLimit);
  for (const entry of Array.isArray(record.additional_rate_limits) ? record.additional_rate_limits : []) {
    const limit = object(entry);
    const identity = str(limit?.metered_feature) ?? str(limit?.limit_name);
    if (!limit || !identity) continue;
    windows.push(...windowsOf(limit.rate_limit as RateLimit, { id: `limit:${encodeURIComponent(identity)}`, label: str(limit.limit_name) ?? identity }));
  }
  windows.push(...windowsOf(record.code_review_rate_limit as RateLimit, { id: "code_review", label: "Code review" }));
  return { windows, plan: str(record.plan_type) };
}

// --------------------------------------------------------------------------- sign-in

/**
 * `codex login` against a home. The browser sign-in opens a page on this computer and finishes by
 * itself through a local callback, so its page only works on the host computer. `device` uses
 * Codex's device-code sign-in instead: a link and a one-time code that work from any device.
 */
export class CodexLogin implements Login {
  progress: LoginProgress = { step: "starting", codeUrl: null, userCode: null, message: null };
  readonly finished: Promise<{ ok: boolean; message: string | null }>;
  private readonly child;
  private output = "";
  private canceled = false;
  private exited = false;

  /** `codex`: from `cliCommand("codex")`, resolved by the caller since a constructor can't wait for it. */
  constructor(home: string, codex: CliCommand, device: boolean) {
    const target = spawnable(codex.command, [...codex.args, "login", ...(device ? ["--device-auth"] : [])]);
    this.child = spawn(target.command, target.args, { ...target.options, env: codexEnv(home), stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdin.on("error", () => undefined);
    this.child.stdin.end();
    this.finished = new Promise((resolve) => {
      this.child.on("error", (error) => resolve({ ok: false, message: `Could not start Codex (${describeCommand(codex)}): ${error.message}` }));
      this.child.on("close", (code) => {
        this.exited = true;
        if (this.canceled) return resolve({ ok: false, message: "Sign-in was canceled." });
        if (code === 0) return resolve({ ok: true, message: null });
        resolve({ ok: false, message: friendlyFailure(this.output, device) });
      });
    });
    const take = (chunk: string) => {
      this.output = (this.output + stripAnsi(chunk)).slice(-16_384);
      const url = device ? firstUrl(this.output, /auth\.openai\.com|chatgpt\.com/) : firstUrl(this.output, /\/oauth\/authorize/);
      const userCode = device ? deviceCode(this.output) : null;
      if ((url && url !== this.progress.codeUrl) || userCode !== this.progress.userCode) {
        const ready = device ? Boolean(url && userCode) : Boolean(url);
        this.progress = { ...this.progress, codeUrl: url ?? this.progress.codeUrl, userCode, step: ready ? "waiting" : this.progress.step };
      }
    };
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", take);
    this.child.stderr.on("data", take);
  }

  submitCode(): void {
    throw new Error("Codex finishes signing in by itself once the sign-in page is done.");
  }

  cancel(): void {
    if (this.exited || this.canceled) return;
    this.canceled = true;
    this.child.kill("SIGTERM");
    setTimeout(() => {
      if (!this.exited) this.child.kill("SIGKILL");
    }, 3_000).unref();
  }
}

/** The one-time code `codex login --device-auth` prints under its "one-time code" step. */
export function deviceCode(output: string): string | null {
  const after = /one-time code[^\n]*\n\s*([A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+)/i.exec(output);
  if (after?.[1]) return after[1];
  return /\b([A-Z0-9]{4}-[A-Z0-9]{4,6})\b/.exec(output)?.[1] ?? null;
}

function friendlyFailure(output: string, device: boolean): string {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const failure = [...lines].reverse().find((line) => /error|fail|denied|not enabled|in use/i.test(line)) ?? lines.at(-1) ?? "";
  if (/address already in use|already in use|1455/i.test(failure)) {
    return "Another Codex sign-in is already waiting on this computer. Finish or close it, or sign in with a code from another device.";
  }
  if (device && /not enabled|device code/i.test(failure)) {
    return "Device-code sign-in is off for this ChatGPT account. Turn it on in ChatGPT's security settings, or sign in in the browser on the host computer.";
  }
  return failure ? failure.replace(/^Error:\s*/i, "Sign-in failed: ") : "Sign-in did not finish.";
}

/** The configured Codex command. Never rejects. */
export function codexCommand(): Promise<CliCommand> {
  return cliCommand("codex");
}
