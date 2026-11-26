import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  accountWindowSchema,
  productSchema,
  PRODUCTS,
  readingSourceSchema,
  type AccountView,
  type AccountWindow,
  type LoginView,
  type Product,
  type ReadingSource,
} from "../../shared/accounts";
import { dataPath, readData, writeData } from "../data";
import { mergeWindow, type HeaderReadings } from "../readings";
import {
  ClaudeLogin,
  hasCredentials,
  mainCredentialsFresh,
  mainIdentity,
  readIdentity,
  readUsage,
  type Identity,
  type Login,
  type UsageRead,
} from "./claude";
import { claudeCommand } from "./claude-command";
import {
  CodexLogin,
  codexCommand,
  hasCodexCredentials,
  mainCodexCredentialsFresh,
  mainCodexIdentity,
  readCodexIdentity,
  readCodexUsage,
} from "./codex";
import { prepareHome, removeHome } from "./homes";
import { homesDir, mainClaudeDir } from "./paths";
import { defaultAccount, limitedUntil, type Binding, type Readings, type RoutingState } from "./routing";

// Load Balancer's own accounts, Claude and Codex: one home per sign-in, the routing state (a default
// per product, per-agent bindings, which account each live session opened on), and a usage poller
// per product shared by its accounts. The poller only reads an account model-response headers
// haven't covered lately, and spaces its reads to stay under the usage endpoint's limit.

/** Shortest gap between two of our usage reads of one product, whatever account: about the per-machine limit. */
const READ_SPACING_MS: Record<Product, number> = { claude: 120_000, codex: 60_000 };
/** An account wants a new reading once its newest one is this old. */
const STALE_MS = 10 * 60_000;
/** Headers carry only session and weekly; per-model windows still get polled this often. */
const FULL_STALE_MS = 60 * 60_000;
const TICK_MS = 15_000;
const LOGIN_KEEP_MS = 10 * 60_000;
/** How often to look at the CLIs' own sign-ins again. */
const MAIN_CHECK_MS = 60_000;

export const MAIN_ACCOUNT_ID = "claude-main";
export const MAIN_ACCOUNT_IDS: Record<Product, string> = { claude: MAIN_ACCOUNT_ID, codex: "codex-main" };
const CLI_NAMES: Record<Product, string> = { claude: "Claude Code", codex: "Codex" };

/** Each product's CLI, for the parts of an account that differ between them. */
const CLI: Record<
  Product,
  {
    readIdentity(home: string | null): Promise<Identity>;
    mainIdentity(): Promise<string | null>;
    hasMainCredentials(): Promise<boolean>;
    mainCredentialsFresh(): Promise<boolean>;
    readUsage(home: string | null): Promise<UsageRead>;
    login(home: string, device: boolean): Promise<Login>;
  }
> = {
  claude: {
    readIdentity,
    mainIdentity,
    hasMainCredentials: () => hasCredentials(mainClaudeDir()),
    mainCredentialsFresh,
    readUsage,
    login: async (home) => new ClaudeLogin(home, await claudeCommand()),
  },
  codex: {
    readIdentity: readCodexIdentity,
    mainIdentity: mainCodexIdentity,
    hasMainCredentials: () => hasCodexCredentials(null),
    mainCredentialsFresh: mainCodexCredentialsFresh,
    readUsage: readCodexUsage,
    login: async (home, device) => new CodexLogin(home, await codexCommand(), device),
  },
};

const AccountSchema = z.object({
  id: z.string(),
  /** Accounts saved before Codex support are all Claude. */
  product: productSchema.default("claude"),
  label: z.string(),
  email: z.string().nullable(),
  plan: z.string().nullable(),
  identity: z.string(),
  /** Credential home (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`); `null` for the CLI's own sign-in. */
  home: z.string().nullable(),
  kind: z.enum(["managed", "main"]).default("managed"),
  addedAt: z.string(),
  signedIn: z.boolean().default(true),
  /** Set aside by the user for a while: stays signed in, but nothing is routed to it. */
  disabled: z.boolean().default(false),
  /** A limit a turn ran into. Limits seen in readings are worked out live instead. */
  limitedUntil: z.string().nullable().default(null),
  limitKind: z.enum(["window", "budget"]).nullable().default(null),
  /** When the turn ran into it: a full reading taken later that shows room overrides it. */
  limitedAt: z.string().nullable().default(null),
});
export type Account = z.infer<typeof AccountSchema>;

const BindingSchema = z.object({
  accountId: z.string(),
  source: z.enum(["user", "auto", "balance"]),
  at: z.string(),
});
const SessionSchema = z.object({ accountId: z.string(), openedAt: z.string() });
export type Session = z.infer<typeof SessionSchema>;
/** An agent stopped at a limit with every account full, to carry on once one has room. */
const WaitingSchema = z.object({
  accountId: z.string(),
  since: z.string(),
  /** Send the continue prompt once it can; the timeline note's checkbox sets it. Unset: the routing setting. */
  continue: z.boolean().optional(),
});
export type Waiting = z.infer<typeof WaitingSchema>;

const StateSchema = z.object({
  accounts: z.array(z.unknown()).default([]),
  /** Before Codex support: the one (Claude) default. Read into `defaults.claude`. */
  defaultAccountId: z.string().nullable().default(null),
  defaults: z.record(z.string(), z.string().nullable()).default({}),
  bindings: z.record(z.string(), z.unknown()).default({}),
  /** Which account each agent's live session was opened with. */
  sessions: z.record(z.string(), z.unknown()).default({}),
  waiting: z.record(z.string(), z.unknown()).default({}),
});

export interface RegistryState {
  accounts: Account[];
  /** Each product's chosen default account. */
  defaults: Partial<Record<Product, string | null>>;
  bindings: Record<string, Binding>;
  sessions: Record<string, Session>;
  /** Agents waiting for an account to free up, by agent. */
  waiting: Record<string, Waiting>;
}

const PolledSchema = z.object({
  windows: z.array(accountWindowSchema),
  readAt: z.string(),
  source: readingSourceSchema,
});
type Polled = z.infer<typeof PolledSchema>;

interface Reading {
  windows: AccountWindow[];
  readAt: string | null;
  source: ReadingSource | null;
  /** When the last reading with every window (not just header windows) was taken. */
  fullReadAt: string | null;
}

interface LoginEntry {
  view: LoginView;
  login: Login;
  home: string;
  isNewHome: boolean;
  endedAt: number | null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function newId(product: Product): string {
  return `${product}-${randomBytes(6).toString("hex")}`;
}

function later(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/** Each entry that still validates, so one bad record can't wipe the rest. */
function salvage<T>(schema: z.ZodType<T>, entries: Record<string, unknown>): Record<string, T> {
  const result: Record<string, T> = {};
  for (const [key, value] of Object.entries(entries)) {
    const parsed = schema.safeParse(value);
    if (parsed.success) result[key] = parsed.data;
  }
  return result;
}

export class AccountRegistry {
  private readonly statePath = dataPath("accounts.json");
  private readonly usagePath = dataPath("usage.json");
  private state: RegistryState = { accounts: [], defaults: {}, bindings: {}, sessions: {}, waiting: {} };
  private polled = new Map<string, Polled>();
  private errors = new Map<string, string>();
  private logins = new Map<string, LoginEntry>();
  private wanted = new Set<string>();
  private nextReadAt: Record<Product, number> = { claude: 0, codex: 0 };
  private reading = new Set<Product>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private writes: Promise<void> = Promise.resolve();
  private main: Record<Product, { at: number; identity: string | null }> = {
    claude: { at: 0, identity: null },
    codex: { at: 0, identity: null },
  };

  /** Called after each poll that brought a reading. */
  onChange: (() => void) | null = null;

  constructor(private readonly headers: HeaderReadings) {}

  async start(): Promise<void> {
    const saved = StateSchema.safeParse(await readData(this.statePath));
    if (saved.success) {
      const defaults: RegistryState["defaults"] = {};
      for (const product of PRODUCTS) {
        const id = saved.data.defaults[product] ?? (product === "claude" ? saved.data.defaultAccountId : null);
        if (id) defaults[product] = id;
      }
      this.state = {
        accounts: saved.data.accounts.flatMap((entry) => {
          const parsed = AccountSchema.safeParse(entry);
          return parsed.success ? [parsed.data] : [];
        }),
        defaults,
        bindings: salvage(BindingSchema, saved.data.bindings),
        sessions: salvage(SessionSchema, saved.data.sessions),
        waiting: salvage(WaitingSchema, saved.data.waiting),
      };
    }
    const usage = z.record(z.string(), z.unknown()).safeParse(await readData(this.usagePath));
    for (const [id, value] of Object.entries(usage.success ? usage.data : {})) {
      const parsed = PolledSchema.safeParse(value);
      if (parsed.success) this.polled.set(id, parsed.data);
    }
    for (const product of PRODUCTS) {
      await this.syncMain(product, true).catch((error: unknown) =>
        console.error(`[Load Balancer] could not read ${CLI_NAMES[product]}'s sign-in`, describe(error)),
      );
    }
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    for (const entry of this.logins.values()) entry.login.cancel();
  }

  /** Every Claude `<orgUuid>|<email>` this registry holds: whose model-response headers can be told apart. */
  identities(): string[] {
    return this.state.accounts.filter((account) => account.product === "claude").map((account) => account.identity);
  }

  /** The routing state as it is now. Treat as read-only; change it through `update`. */
  current(): RegistryState {
    return this.state;
  }

  /** One product's accounts and default, as routing sees them: an agent only uses its own product's accounts. */
  scoped(product: Product): RoutingState<Account> {
    return {
      accounts: this.state.accounts.filter((account) => account.product === product),
      defaultAccountId: this.state.defaults[product] ?? null,
      bindings: this.state.bindings,
    };
  }

  require(accountId: string): Account {
    const account = this.state.accounts.find((entry) => entry.id === accountId);
    if (!account) throw new Error("That account no longer exists.");
    return account;
  }

  /** The CLI's own sign-in for `product` as an account: listed itself, or held by a home. */
  private mainAccount(product: Product): Account | undefined {
    const { identity } = this.main[product];
    return (
      this.state.accounts.find((account) => account.product === product && account.kind === "main") ??
      (identity ? this.state.accounts.find((account) => account.product === product && account.identity === identity) : undefined)
    );
  }

  /**
   * The account a session runs on: the one it was routed to, else (opened before routing was on)
   * the account holding the CLI's own sign-in for the agent's product.
   */
  runningOn(agentId: string, product: Product = "claude"): Account | undefined {
    const recorded = this.state.sessions[agentId]?.accountId;
    if (recorded) return this.state.accounts.find((account) => account.id === recorded);
    return this.mainAccount(product);
  }

  /** The account a Claude process signs in with: its `CLAUDE_CONFIG_DIR` home, else Claude Code's own sign-in. */
  forConfigDir(configDir: string | undefined): Account | undefined {
    if (!configDir) return this.mainAccount("claude");
    const key = (path: string) => {
      const full = resolve(path).replace(/[\\/]+$/, "");
      return process.platform === "win32" ? full.toLowerCase() : full;
    };
    const wanted = key(configDir);
    return this.state.accounts.find((account) => account.product === "claude" && account.home !== null && key(account.home) === wanted);
  }

  /** Usage as routing sees it, at `now`. */
  readings(now = Date.now()): Readings {
    return {
      now,
      windowsOf: (accountId) => this.readingOf(accountId).windows,
      readAtOf: (accountId) => this.readingOf(accountId).readAt,
    };
  }

  async list(agentCounts: ReadonlyMap<string, number> = new Map()): Promise<{
    accounts: AccountView[];
    logins: LoginView[];
    nextReadAt: string | null;
  }> {
    this.syncLogins();
    for (const product of PRODUCTS) await this.syncMain(product).catch(() => undefined);
    const now = Date.now();
    for (const [id, entry] of this.logins) if (entry.endedAt && now - entry.endedAt > LOGIN_KEEP_MS) this.logins.delete(id);
    const readings = this.readings(now);
    const fallbacks = new Set(PRODUCTS.map((product) => defaultAccount(this.scoped(product))?.id));
    const nextReads = PRODUCTS.map((product) => this.nextReadAt[product]).filter((at) => at > now);
    return {
      accounts: this.state.accounts.map((account) => {
        const reading = this.readingFor(account);
        const until = limitedUntil(account, readings);
        return {
          id: account.id,
          product: account.product,
          label: account.label,
          email: account.email,
          plan: account.plan,
          signedIn: account.signedIn,
          kind: account.kind,
          isCliLogin: account.kind === "main" || account.identity === this.main[account.product].identity,
          status: !account.signedIn ? "signed_out" : account.disabled ? "disabled" : until ? "limited" : "ready",
          isDefault: fallbacks.has(account.id),
          disabled: account.disabled,
          limitedUntil: until,
          agentCount: agentCounts.get(account.id) ?? 0,
          windows: reading.windows,
          readAt: reading.readAt,
          source: reading.source,
          error: this.errors.get(account.id) ?? null,
        };
      }),
      logins: [...this.logins.values()].map((entry) => entry.view),
      nextReadAt: nextReads.length > 0 ? new Date(Math.min(...nextReads)).toISOString() : null,
    };
  }

  /**
   * One product's accounts Paseo's built-in source doesn't already report. That source reads the
   * CLI's own login (~/.claude, ~/.codex) and leaves refreshing its token to the CLI, so once that
   * token expires (nothing runs there while sessions go through homes) a home holding the same
   * subscription is reported here instead.
   */
  async reportable(product: Product = "claude"): Promise<AccountView[]> {
    const { accounts } = await this.list();
    const mainReadable = await CLI[product].mainCredentialsFresh().catch(() => false);
    return accounts.filter(
      (account) => account.product === product && (!account.isCliLogin || (!mainReadable && account.kind === "managed")),
    );
  }

  // ------------------------------------------------------------------------- the CLIs' own logins

  /**
   * Lists a CLI's own sign-in as an account, unless a home already holds that subscription (then the
   * home stands for it) or there is none.
   */
  private async syncMain(product: Product, force = false): Promise<void> {
    if (!force && Date.now() - this.main[product].at < MAIN_CHECK_MS) return;
    this.main[product] = { at: Date.now(), identity: await CLI[product].mainIdentity() };
    const { identity } = this.main[product];
    const mine = (account: Account) => account.product === product;
    const existing = this.state.accounts.find((account) => mine(account) && account.kind === "main");
    const held = identity !== null && this.state.accounts.some((account) => mine(account) && account.kind === "managed" && account.identity === identity);
    const wanted = identity !== null && !held && (await CLI[product].hasMainCredentials());
    if (!wanted) {
      if (!existing) return;
      // A home holding the same subscription takes over the CLI login's place: one account, one set
      // of limits. Match by id, not reference: `update` works on a copy.
      const twin = held
        ? this.state.accounts.find((account) => mine(account) && account.kind === "managed" && account.identity === identity)
        : undefined;
      await this.update((state) => {
        state.accounts = state.accounts.filter((account) => account.id !== existing.id);
        if (state.defaults[product] === existing.id) state.defaults[product] = twin?.id ?? null;
        for (const [agentId, binding] of Object.entries(state.bindings)) {
          if (binding.accountId !== existing.id) continue;
          if (twin) binding.accountId = twin.id;
          else delete state.bindings[agentId];
        }
        for (const session of Object.values(state.sessions)) if (session.accountId === existing.id && twin) session.accountId = twin.id;
      });
      return;
    }
    if (existing?.identity === identity) return;
    const email = identity.split("|")[1] ?? null;
    const account: Account = {
      id: MAIN_ACCOUNT_IDS[product],
      product,
      label: existing?.label ?? email ?? CLI_NAMES[product],
      email,
      plan: null,
      identity,
      home: null,
      kind: "main",
      addedAt: existing?.addedAt ?? new Date().toISOString(),
      signedIn: true,
      disabled: existing?.disabled ?? false,
      limitedUntil: null,
      limitKind: null,
      limitedAt: null,
    };
    await this.update((state) => {
      state.accounts = [...state.accounts.filter((entry) => entry.id !== account.id), account];
    });
    this.wanted.add(account.id);
    void CLI[product]
      .readIdentity(null)
      .then((who) => (who.identity === identity && who.plan ? this.patch(account.id, { plan: who.plan }) : undefined))
      .catch(() => undefined);
  }

  // ------------------------------------------------------------------------- readings

  private readingOf(accountId: string): Reading {
    const account = this.state.accounts.find((entry) => entry.id === accountId);
    return account ? this.readingFor(account) : { windows: [], readAt: null, source: null, fullReadAt: null };
  }

  /** Our newest full reading, with fresher header windows merged in (Claude's only: headers come from Anthropic's responses). */
  private readingFor(account: Account): Reading {
    const base = this.polled.get(account.id) ?? null;
    const header = account.product === "claude" && account.email ? this.headers.windowsFor(account.email) : undefined;
    let readAt = base?.readAt ?? null;
    let source: ReadingSource | null = base?.source ?? null;
    const windows = (base?.windows ?? []).map((window) => {
      const fromHeader = header?.[window.id];
      const merged = mergeWindow(window, fromHeader);
      if (merged === fromHeader && fromHeader.readAt) {
        readAt = later(readAt, fromHeader.readAt);
        if (readAt === fromHeader.readAt) source = "headers";
      }
      return { ...window, usedPct: merged.usedPct, resetsAt: merged.resetsAt };
    });
    if (!base && header) {
      for (const [id, window] of Object.entries(header)) {
        windows.push({ id, label: id === "five_hour" ? "Session" : "Weekly", usedPct: window.usedPct, resetsAt: window.resetsAt });
        readAt = later(readAt, window.readAt ?? null);
        source = "headers";
      }
    }
    return { windows, readAt, source, fullReadAt: base?.readAt ?? null };
  }

  private needsRead(account: Account, reading: Reading, now: number): boolean {
    if (this.wanted.has(account.id)) return true;
    if (!account.signedIn || account.disabled) return false;
    if (!reading.readAt || !reading.fullReadAt) return true;
    if (now - Date.parse(reading.readAt) > STALE_MS) return true;
    if (now - Date.parse(reading.fullReadAt) > FULL_STALE_MS) return true;
    return reading.windows.some((window) => window.resetsAt !== null && Date.parse(window.resetsAt) <= now);
  }

  private async tick(): Promise<void> {
    await Promise.all(PRODUCTS.map((product) => this.tickProduct(product)));
  }

  /** Reads one account of `product` that wants it, once that product's spacing allows. */
  private async tickProduct(product: Product): Promise<void> {
    if (this.reading.has(product) || Date.now() < this.nextReadAt[product]) return;
    const accounts = this.state.accounts.filter((account) => account.product === product);
    if (accounts.length === 0) return;
    this.reading.add(product);
    try {
      const now = Date.now();
      const due = accounts
        .map((account) => ({ account, reading: this.readingFor(account) }))
        .filter(({ account, reading }) => this.needsRead(account, reading, now))
        .sort((a, b) => {
          const wantedA = this.wanted.has(a.account.id) ? 0 : 1;
          const wantedB = this.wanted.has(b.account.id) ? 0 : 1;
          return wantedA - wantedB || Date.parse(a.reading.readAt ?? "0") - Date.parse(b.reading.readAt ?? "0");
        })[0];
      if (!due) return;
      await this.read(due.account);
    } catch (error) {
      console.error(`[Load Balancer] ${product} usage poll failed`, describe(error));
    } finally {
      this.reading.delete(product);
    }
  }

  private async read(account: Account): Promise<void> {
    this.wanted.delete(account.id);
    const { product } = account;
    this.nextReadAt[product] = Date.now() + READ_SPACING_MS[product];
    const result = await CLI[product].readUsage(account.home);
    if (result.kind === "limited") {
      this.nextReadAt[product] = Date.now() + result.retryAfterMs;
      console.log(`[Load Balancer] ${product} usage endpoint asked to wait ${Math.round(result.retryAfterMs / 1000)} s`);
      return;
    }
    if (result.kind === "error") {
      this.errors.set(account.id, result.message);
      if (/sign in again/i.test(result.message)) await this.patch(account.id, { signedIn: false });
      return;
    }
    this.errors.delete(account.id);
    this.polled.set(account.id, { windows: result.windows, readAt: result.readAt, source: result.cached ? "cli" : "poll" });
    if (!account.signedIn) await this.patch(account.id, { signedIn: true });
    if (result.plan && result.plan !== account.plan) await this.patch(account.id, { plan: result.plan });
    this.queueWrite(this.usagePath, () => Object.fromEntries(this.polled));
    this.onChange?.();
  }

  /** Asks for a reading at the next free slot; never sooner than the spacing allows. */
  refresh(accountId: string): void {
    this.require(accountId);
    this.wanted.add(accountId);
    void this.tick();
  }

  /**
   * Re-checks a sign-in a turn reported as gone; true when it really is signed out. Codex keeps a
   * dead sign-in in its `auth.json`, so its own notice (a refresh that failed) is taken as it stands.
   */
  async confirmSignedOut(accountId: string): Promise<boolean> {
    const account = this.require(accountId);
    if (account.product === "claude") {
      const who = await readIdentity(account.home).catch(() => null);
      if (!who || who.signedIn) return false;
    }
    await this.patch(accountId, { signedIn: false });
    return true;
  }

  // ------------------------------------------------------------------------- state

  private queueWrite(path: string, value: () => unknown): void {
    this.writes = this.writes
      .then(() => writeData(path, value()))
      .catch((error: unknown) => console.error("[Load Balancer] could not save", path, describe(error)));
  }

  /** Applies `change` to a copy of the state, then saves it. */
  update(change: (draft: RegistryState) => void): Promise<void> {
    const draft = structuredClone(this.state);
    change(draft);
    this.state = draft;
    this.queueWrite(this.statePath, () => this.state);
    return this.writes;
  }

  private patch(accountId: string, patch: Partial<Account>): Promise<void> {
    return this.update((state) => {
      state.accounts = state.accounts.map((account) => (account.id === accountId ? { ...account, ...patch } : account));
    });
  }

  async rename(accountId: string, label: string): Promise<void> {
    const account = this.require(accountId);
    await this.patch(accountId, { label: label.trim() || account.email || account.id });
  }

  markLimited(accountId: string, until: string, kind: "window" | "budget"): Promise<void> {
    return this.patch(accountId, { limitedUntil: until, limitKind: kind, limitedAt: new Date().toISOString() });
  }

  setDisabled(accountId: string, disabled: boolean): Promise<void> {
    return this.patch(accountId, { disabled });
  }

  /**
   * Forgets the account and deletes its home, credentials included. It does not sign the account
   * out on the provider's side, so its other logins keep working.
   */
  async remove(accountId: string): Promise<void> {
    const account = this.require(accountId);
    if (account.kind === "main") throw new Error(`This is ${CLI_NAMES[account.product]}'s own sign-in. Disable it instead.`);
    for (const entry of this.logins.values()) if (entry.view.accountId === accountId) entry.login.cancel();
    await this.update((state) => {
      state.accounts = state.accounts.filter((entry) => entry.id !== accountId);
      if (state.defaults[account.product] === accountId) state.defaults[account.product] = null;
      for (const [agentId, binding] of Object.entries(state.bindings)) if (binding.accountId === accountId) delete state.bindings[agentId];
    });
    this.polled.delete(accountId);
    this.errors.delete(accountId);
    this.wanted.delete(accountId);
    this.queueWrite(this.usagePath, () => Object.fromEntries(this.polled));
    if (account.home) await removeHome(account.home);
    // The CLI's own sign-in may stand for this subscription again.
    await this.syncMain(account.product, true).catch(() => undefined);
  }

  /** Records a signed-in home as an account, or refuses a subscription already listed. */
  private async adopt(home: string, accountId: string | null, product: Product): Promise<Account> {
    const who = await CLI[product].readIdentity(home);
    if (!who.signedIn || !who.identity) {
      throw new Error(
        product === "codex"
          ? 'Codex left no ChatGPT sign-in in the home\'s auth.json. If Codex keeps sign-ins in the system keyring, set cli_auth_credentials_store = "file" in its config.toml.'
          : "Claude Code doesn't see a sign-in in that home.",
      );
    }
    const duplicate = this.state.accounts.find(
      (entry) => entry.product === product && entry.kind === "managed" && entry.identity === who.identity && entry.id !== accountId,
    );
    if (duplicate) throw new Error(`That subscription is already listed as ${duplicate.label}.`);
    if (accountId) {
      await this.patch(accountId, { identity: who.identity, email: who.email, plan: who.plan, signedIn: true });
      this.errors.delete(accountId);
      this.wanted.add(accountId);
      return this.require(accountId);
    }
    const account: Account = {
      id: home.split(/[\\/]/).pop() ?? newId(product),
      product,
      label: who.email ?? `${CLI_NAMES[product]} account`,
      email: who.email,
      plan: who.plan,
      identity: who.identity,
      home,
      kind: "managed",
      addedAt: new Date().toISOString(),
      signedIn: true,
      disabled: false,
      limitedUntil: null,
      limitKind: null,
      limitedAt: null,
    };
    await this.update((state) => void state.accounts.push(account));
    this.wanted.add(account.id);
    // A home holding the CLI's own subscription replaces its separate listing.
    await this.syncMain(product, true).catch(() => undefined);
    return account;
  }

  private async newHome(product: Product): Promise<string> {
    const home = join(homesDir(), newId(product));
    await mkdir(home, { recursive: true });
    await prepareHome(product, home, true);
    return home;
  }

  // ------------------------------------------------------------------------- sign-in

  async startLogin(accountId?: string, requested: Product = "claude", device = false): Promise<string> {
    const existing = accountId ? this.require(accountId) : null;
    const product = existing?.product ?? requested;
    if (existing && !existing.home) {
      throw new Error(
        product === "codex"
          ? "This is Codex's own sign-in. Run `codex login` in a terminal."
          : "This is Claude Code's own sign-in. Run `claude auth login` in a terminal.",
      );
    }
    // Codex's browser sign-in listens on one fixed local port, so only one can wait at a time.
    if (product === "codex" && !device) {
      for (const other of this.logins.values()) {
        if (other.view.product === "codex" && !other.endedAt && !other.view.userCode) other.login.cancel();
      }
    }
    const home = existing?.home ?? (await this.newHome(product));
    if (existing) await prepareHome(product, home, true);
    let login: Login;
    try {
      login = await CLI[product].login(home, device);
    } catch (error) {
      if (!existing) await removeHome(home);
      throw error;
    }
    const id = randomBytes(8).toString("hex");
    const entry: LoginEntry = {
      view: { id, accountId: existing?.id ?? null, product, step: "starting", codeUrl: null, userCode: null, message: null },
      login,
      home,
      isNewHome: !existing,
      endedAt: null,
    };
    this.logins.set(id, entry);
    void login.finished.then(async (result) => {
      if (!result.ok) return this.endLogin(entry, "failed", result.message);
      entry.view = { ...entry.view, step: "verifying", message: null };
      try {
        const account = await this.adopt(home, entry.view.accountId, product);
        entry.view = { ...entry.view, accountId: account.id };
        await this.endLogin(entry, "done", null);
      } catch (error) {
        await this.endLogin(entry, "failed", describe(error));
      }
    });
    return id;
  }

  private async endLogin(entry: LoginEntry, step: "done" | "failed" | "canceled", message: string | null): Promise<void> {
    entry.endedAt = Date.now();
    if (step === "failed" && /canceled/i.test(message ?? "")) step = "canceled";
    entry.view = { ...entry.view, step, message };
    if (step !== "done" && entry.isNewHome) await removeHome(entry.home);
  }

  loginView(loginId: string): LoginEntry {
    const entry = this.logins.get(loginId);
    if (!entry) throw new Error("That sign-in has ended. Start again.");
    if (!entry.endedAt && entry.view.step !== "verifying") {
      const progress = entry.login.progress;
      entry.view = { ...entry.view, step: progress.step, codeUrl: progress.codeUrl, userCode: progress.userCode, message: progress.message };
    }
    return entry;
  }

  /** Refreshes every live login's view from its process before a listing. */
  syncLogins(): void {
    for (const id of this.logins.keys()) this.loginView(id);
  }

  submitCode(loginId: string, code: string): void {
    this.loginView(loginId).login.submitCode(code);
  }

  cancelLogin(loginId: string): void {
    this.logins.get(loginId)?.login.cancel();
  }
}
