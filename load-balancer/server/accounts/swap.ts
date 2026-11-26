// Adapted from ZeroSub (https://github.com/kapybara-org/zerosub, MIT, Copyright (c) 2026 Kapybara).
import { randomUUID } from "node:crypto";
import type { PluginHookContext, PluginLifecycleEvents } from "@getpaseo/plugin/server";
import { PRODUCTS, PRODUCT_NAMES, type AgentRoute, type Product, type ReopenSummary, type WaitingState } from "../../shared/accounts";
import type { RoutingPreferences } from "../../shared/settings";
import { SWITCH_ROW_KIND, SWITCH_ROW_VERSION, type SwitchRow } from "../../shared/timeline";
import { sessionEnv } from "./claude";
import { codexSessionEnv } from "./codex";
import { forkHistory } from "./fork-history";
import { prepareHome } from "./homes";
import {
  detectClaudeLimit,
  detectClaudeSignOut,
  detectCodexLimit,
  detectCodexSignOut,
  turnRows,
  type LimitHit,
  type TurnEvent,
} from "./limits";
import type { AccountRegistry, Account } from "./registry";
import { Reopener } from "./reopen";
import { chooseAccount, defaultAccount, isUsable, mostAvailable, targetFor } from "./routing";

// Moves Claude and Codex agents between accounts of their own product: which account a session
// opens on, failover when a turn runs into a usage limit or a lost sign-in, and the moves the
// Accounts page and pill ask for.

type Paseo = PluginHookContext["paseo"];
type SessionOpen = { agentId: string; provider: string; purpose: string; reason: "create" | "resume" | "refresh" | "import"; env: Record<string, string> };
type TurnEnded = PluginLifecycleEvents["agent.turn_ended"];

/** A turn limit with no reset time given lasts this long for a window, and longer for a budget. */
const WINDOW_LIMIT_MS = 60 * 60_000;
const BUDGET_LIMIT_MS = 3 * 60 * 60_000;
const TURN_READ_MS = 10_000;
const AGENT_LIST_MS = 3_000;
const PROVIDERS_MS = 30_000;
const MAX_PAGES = 100;
/** How often agents waiting for a full account to free up are checked. */
const WAKE_MS = 30_000;

type Problem = { kind: "limit"; hit: LimitHit } | { kind: "signed_out" };
type ReopenOutcome = "reopened" | "deferred" | "closed" | "failed";

interface AgentInfo {
  id: string;
  provider: string;
  status: string;
  archived: boolean;
}

/** A live agent whose provider runs one of the products Load Balancer has accounts for. */
interface ProductAgent extends AgentInfo {
  product: Product;
}

/** How each product's CLI reports a limit or a lost sign-in, and how a session is pointed at a home. */
const PRODUCT_CLI: Record<
  Product,
  {
    detectLimit(turn: TurnEvent): LimitHit | null;
    detectSignOut(turn: TurnEvent): string | null;
    sessionEnv(home: string | null): Record<string, string | null>;
  }
> = {
  claude: { detectLimit: detectClaudeLimit, detectSignOut: detectClaudeSignOut, sessionEnv },
  codex: { detectLimit: detectCodexLimit, detectSignOut: detectCodexSignOut, sessionEnv: codexSessionEnv },
};

/** Open: idle, busy, starting, or stopped by a failed turn. */
function isLive(status: string): boolean {
  return status === "idle" || status === "error" || status === "running" || status === "initializing";
}

/** Open and between turns. */
function settled(status: string): boolean {
  return status === "idle" || status === "error";
}

/**
 * A backstop against runaway switching, should limit detection ever misfire turn after turn. Only
 * moves that actually happened count, so real limits can move an agent whenever one hits.
 */
export class SwitchGuard {
  private readonly moves = new Map<string, number[]>();

  constructor(
    readonly limit = 4,
    readonly windowMs = 10 * 60_000,
  ) {}

  allows(agentId: string, now: number): boolean {
    return this.recent(agentId, now).length < this.limit;
  }

  note(agentId: string, now: number): void {
    this.moves.set(agentId, [...this.recent(agentId, now), now]);
  }

  forget(agentId: string): void {
    this.moves.delete(agentId);
  }

  private recent(agentId: string, now: number): number[] {
    return (this.moves.get(agentId) ?? []).filter((at) => now - at < this.windowMs);
  }
}

/** One task at a time per key. */
class Locks {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

export class Switcher {
  private readonly reopener = new Reopener();
  private readonly guard = new SwitchGuard();
  private readonly locks = new Locks();
  /** Switches waiting for a busy agent's turn to end, with the note to add once it moves. */
  private readonly deferred = new Map<string, SwitchRow | null>();
  /** Agents being moved right now, so a second trigger doesn't move them twice. */
  private readonly switching = new Set<string>();
  /** When each agent was last told it won't be switched again for now. */
  private readonly noticeAt = new Map<string, number>();
  private agentCache: { at: number; agents: Promise<AgentInfo[]> } | null = null;
  private providers: { at: number; products: Promise<Map<string, Product>> } | null = null;
  /** The newest Paseo handle from a hook or call, for carrying on waiting agents between them. */
  private paseo: Paseo | null = null;
  private wakeTimer: ReturnType<typeof setInterval> | null = null;
  private waking = false;

  constructor(
    private readonly registry: AccountRegistry,
    private readonly preferences: () => Promise<RoutingPreferences | null>,
  ) {}

  /** Starts checking for agents to carry on once an account frees up. */
  start(): void {
    this.wakeTimer ??= setInterval(() => void this.wake().catch((error: unknown) => log("continuing waiting agents failed", error)), WAKE_MS);
  }

  stop(): void {
    if (this.wakeTimer) clearInterval(this.wakeTimer);
    this.wakeTimer = null;
  }

  /** Keeps the newest Paseo handle. Hooks and calls hand one over; nothing else does. */
  remember(paseo: Paseo): void {
    this.paseo = paseo;
  }

  // ------------------------------------------------------------------ providers and agents

  /** The product each provider runs: `claude`, `codex`, and profiles extending either. */
  private productProviders(paseo: Paseo): Promise<Map<string, Product>> {
    if (this.providers && Date.now() - this.providers.at < PROVIDERS_MS) return this.providers.products;
    const products = paseo.config.get().then(({ config }) => {
      const providers = (config.providers ?? {}) as Record<string, { extends?: unknown } | undefined>;
      const names = new Map<string, Product>(PRODUCTS.map((product) => [product, product]));
      for (const [name, entry] of Object.entries(providers)) {
        const base = PRODUCTS.find((product) => product === entry?.extends);
        if (base && !names.has(name)) names.set(name, base);
      }
      return names;
    });
    this.providers = { at: Date.now(), products };
    products.catch(() => {
      this.providers = null;
    });
    return products;
  }

  /** The product a provider runs, or null when Load Balancer has no accounts for it. */
  async productOf(paseo: Paseo, provider: string): Promise<Product | null> {
    return (await this.productProviders(paseo)).get(provider) ?? null;
  }

  async isClaude(paseo: Paseo, provider: string): Promise<boolean> {
    return (await this.productOf(paseo, provider)) === "claude";
  }

  private async agentInfo(paseo: Paseo, agentId: string): Promise<AgentInfo | null> {
    try {
      const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
      return agent ? { id: agent.id, provider: agent.provider, status: agent.status, archived: Boolean(agent.archivedAt) } : null;
    } catch {
      return null;
    }
  }

  private listAgents(paseo: Paseo): Promise<AgentInfo[]> {
    if (this.agentCache && Date.now() - this.agentCache.at < AGENT_LIST_MS) return this.agentCache.agents;
    const agents = (async () => {
      const found: AgentInfo[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = await paseo.agents.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
        for (const { agent } of result.entries) {
          found.push({ id: agent.id, provider: agent.provider, status: agent.status, archived: Boolean(agent.archivedAt) });
        }
        if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) break;
        cursor = result.pageInfo.nextCursor;
      }
      return found;
    })();
    this.agentCache = { at: Date.now(), agents };
    agents.catch(() => {
      this.agentCache = null;
    });
    return agents;
  }

  /** Claude and Codex agents: the given ones (looked up fresh), or every one. */
  private async liveAgents(paseo: Paseo, agentIds?: readonly string[], includeClosed = false): Promise<ProductAgent[]> {
    const agents = agentIds
      ? (await Promise.all(agentIds.map((id) => this.agentInfo(paseo, id)))).filter((agent): agent is AgentInfo => agent !== null)
      : await this.listAgents(paseo);
    const products = await this.productProviders(paseo);
    return agents.flatMap((agent) => {
      const product = products.get(agent.provider);
      return product && !agent.archived && (isLive(agent.status) || (includeClosed && agent.status === "closed")) ? [{ ...agent, product }] : [];
    });
  }

  private async prefs(): Promise<RoutingPreferences | null> {
    const prefs = await this.preferences();
    return prefs?.enabled ? prefs : null;
  }

  private target(agentId: string, product: Product, autoSwitch: boolean): Account | undefined {
    return targetFor(this.registry.scoped(product), this.registry.readings(), agentId, autoSwitch);
  }

  // ------------------------------------------------------------------ session open

  /** The session's launch env pointed at the account it should use, or undefined to leave it alone. */
  async route<Request extends SessionOpen>(request: Request, paseo: Paseo): Promise<Request | undefined> {
    this.remember(paseo);
    const prefs = await this.prefs();
    const product = prefs ? await this.productOf(paseo, request.provider) : null;
    if (!prefs || !product) return undefined;
    const now = Date.now();
    const state = this.registry.scoped(product);
    const sessions = this.registry.current().sessions;
    const decision = chooseAccount(state, this.registry.readings(now), {
      agentId: request.agentId,
      reason: request.reason,
      autoSwitch: prefs.autoSwitch,
      balanceNewAgents: prefs.balanceNewAgents,
    });
    if (!decision) return undefined;
    const { account } = decision;
    if (account.home) {
      await prepareHome(product, account.home).catch((error: unknown) => log(`could not refresh the home of ${account.label}`, error));
    }
    const interactive = request.purpose === "interactive";
    const seenBinding = state.bindings[request.agentId]?.accountId;
    const bindingChanged = decision.bind !== null && seenBinding !== decision.bind.accountId;
    const sessionChanged = interactive && sessions[request.agentId]?.accountId !== account.id;
    if (bindingChanged || sessionChanged) {
      await this.registry.update((draft) => {
        // Don't overwrite a choice the user made while this decision was being taken.
        if (decision.bind && bindingChanged && draft.bindings[request.agentId]?.accountId === seenBinding) {
          draft.bindings[request.agentId] = decision.bind;
        }
        if (interactive) draft.sessions[request.agentId] = { accountId: account.id, openedAt: new Date(now).toISOString() };
      });
    }
    // A fresh session already runs on the routed account, so any pending switch is done.
    if (interactive) this.deferred.delete(request.agentId);
    console.log(
      `[Load Balancer] ${request.provider} agent ${request.agentId} → ${account.label} (${request.reason}${
        decision.skipped ? `; skipped ${decision.skipped.account.label}: ${decision.skipped.why}` : ""
      })`,
    );
    const env = { ...request.env };
    for (const [key, value] of Object.entries(PRODUCT_CLI[product].sessionEnv(account.home))) {
      if (value === null) delete env[key];
      else env[key] = value;
    }
    return { ...request, env };
  }

  // ------------------------------------------------------------------ turn end

  async onTurnEnded(event: TurnEnded, paseo: Paseo): Promise<void> {
    this.remember(paseo);
    const prefs = await this.prefs();
    const product = prefs ? await this.productOf(paseo, event.agent.provider) : null;
    if (!prefs || !product) return;
    const agentId = event.agent.id;
    const cli = PRODUCT_CLI[product];
    if (event.outcome.kind !== "canceled") {
      const turn = await this.turnWithTimeline(paseo, event);
      const hit = cli.detectLimit(turn);
      if (hit) return this.handleUnavailable(paseo, prefs, agentId, product, { kind: "limit", hit });
      if (cli.detectSignOut(turn)) {
        const account = this.registry.runningOn(agentId, product);
        if (account && (await this.registry.confirmSignedOut(account.id))) {
          return this.handleUnavailable(paseo, prefs, agentId, product, { kind: "signed_out" });
        }
      }
      // A turn that got through: whoever was waiting has carried on.
      await this.stopWaiting(agentId);
    }
    if (this.deferred.has(agentId)) await this.finishDeferred(paseo, agentId, product, prefs);
  }

  /**
   * Paseo 0.13 stopped copying the conversation into turn-ended hooks: `timeline` is always `[]`.
   * Claude reports its limits as an ordinary reply (Codex as an error row), so the tail of the agent's timeline is paged here
   * and only this turn's rows are read. If the page can't be read in time the event stands.
   */
  private async turnWithTimeline(paseo: Paseo, event: TurnEnded): Promise<TurnEvent> {
    const { turnId } = event;
    if (!turnId || event.timeline.length > 0) return event;
    try {
      const page = await deadline(
        paseo.agents.ref(event.agent.id).timeline.refetch({ direction: "tail", limit: 40 }),
        TURN_READ_MS,
        "Paseo didn't send the agent's timeline in time",
      );
      return { ...event, timeline: turnRows(page.entries, turnId) };
    } catch (error) {
      log(`could not read the last turn of ${event.agent.id}`, error);
      return event;
    }
  }

  onArchived(agentId: string): Promise<void> | undefined {
    this.deferred.delete(agentId);
    this.guard.forget(agentId);
    this.noticeAt.delete(agentId);
    const state = this.registry.current();
    if (!state.sessions[agentId] && !state.waiting[agentId]) return undefined;
    return this.registry.update((draft) => {
      delete draft.sessions[agentId];
      delete draft.waiting[agentId];
    });
  }

  /** Carries out a switch that waited for the agent's turn to end, unless it's no longer wanted. */
  private async finishDeferred(paseo: Paseo, agentId: string, product: Product, prefs: RoutingPreferences): Promise<void> {
    const row = this.deferred.get(agentId) ?? null;
    this.deferred.delete(agentId);
    const current = this.registry.runningOn(agentId, product);
    if (!current || this.target(agentId, product, prefs.autoSwitch)?.id === current.id) return; // Switched back meanwhile.
    const outcome = await this.reopenAgent(paseo, agentId, row, true);
    if (outcome === "reopened" && row) await this.appendRow(paseo, agentId, this.landed(row, agentId, product));
  }

  // ------------------------------------------------------------------ failover

  private async handleUnavailable(paseo: Paseo, prefs: RoutingPreferences, agentId: string, product: Product, problem: Problem): Promise<void> {
    if (this.switching.has(agentId)) return;
    const account = this.registry.runningOn(agentId, product);
    if (!account) return;
    this.switching.add(agentId);
    try {
      await this.locks.run(account.id, () => this.failover(paseo, prefs, agentId, account, problem));
    } finally {
      this.switching.delete(agentId);
    }
    if (prefs.autoSwitch) {
      void this.moveIdleAgentsOff(paseo, account.id, agentId, problem.kind).catch((error: unknown) => log("moving idle agents failed", error));
    }
  }

  private async failover(paseo: Paseo, prefs: RoutingPreferences, agentId: string, account: Account, problem: Problem): Promise<void> {
    const now = Date.now();
    let resetsAt: string | null = null;
    if (problem.kind === "limit") {
      const { hit } = problem;
      resetsAt =
        this.readingReset(account.id, hit.resetsAt, now) ??
        hit.resetsAt ??
        new Date(now + (hit.kind === "budget" ? BUDGET_LIMIT_MS : WINDOW_LIMIT_MS)).toISOString();
      await this.registry.markLimited(account.id, resetsAt, hit.kind);
      console.log(`[Load Balancer] ${account.label} hit a ${hit.kind} limit (agent ${agentId}): ${hit.message}`);
    } else {
      console.log(`[Load Balancer] ${account.label} is signed out (agent ${agentId})`);
    }

    if (!prefs.autoSwitch) return;
    const { product } = account;
    if (this.registry.runningOn(agentId, product)?.id !== account.id) return; // Already moved.
    const base = { from: account.label, resetsAt, continued: false, detail: null, at: new Date(now).toISOString() };
    if (!this.guard.allows(agentId, now)) {
      console.warn(`[Load Balancer] not switching ${agentId} again: it changed accounts ${this.guard.limit} times in 10 minutes`);
      if (now - (this.noticeAt.get(agentId) ?? 0) > this.guard.windowMs) {
        this.noticeAt.set(agentId, now);
        await this.appendRow(paseo, agentId, {
          ...base,
          to: account.label,
          reason: problem.kind,
          outcome: "stayed",
          detail: `It changed accounts ${this.guard.limit} times in 10 minutes, so Load Balancer stopped switching it for now. Pick an account from the account button to carry on.`,
        });
      }
      return;
    }
    const next = mostAvailable(this.registry.scoped(product), this.registry.readings(now), new Set([account.id]));
    if (!next) {
      if (problem.kind === "limit") {
        await this.registry.update((draft) => {
          draft.waiting[agentId] = { accountId: account.id, since: new Date(now).toISOString(), continue: prefs.autoContinue };
        });
        // The note's checkbox says whether it carries on by itself.
        await this.appendRow(paseo, agentId, { ...base, to: account.label, reason: "exhausted", outcome: "stayed" });
      }
      return;
    }
    await this.registry.update((draft) => {
      draft.bindings[agentId] = { accountId: next.id, source: "auto", at: new Date(now).toISOString() };
    });
    this.guard.note(agentId, now);
    const outcome = await this.reopenAgent(paseo, agentId, null, true);
    const continued = outcome === "reopened" && prefs.autoContinue;
    await this.appendRow(
      paseo,
      agentId,
      this.landed({ ...base, to: next.label, reason: problem.kind, continued, outcome: outcome === "reopened" ? "switched" : "pending" }, agentId, product),
    );
    if (continued) {
      await paseo.agents
        .ref(agentId)
        .send(prefs.continuePrompt)
        .catch((error: unknown) => log(`could not continue ${agentId}`, error));
    }
  }

  // ------------------------------------------------------------------ waiting for room

  async waitingState(agentId: string): Promise<WaitingState> {
    const entry = this.registry.current().waiting[agentId];
    const prefs = entry ? await this.prefs() : null;
    return { waiting: Boolean(entry), continue: entry?.continue ?? prefs?.autoContinue ?? false };
  }

  async setWaitingContinue(agentId: string, value: boolean): Promise<WaitingState> {
    if (this.registry.current().waiting[agentId]) {
      await this.registry.update((draft) => {
        const entry = draft.waiting[agentId];
        if (entry) entry.continue = value;
      });
    }
    return this.waitingState(agentId);
  }

  private async stopWaiting(agentId: string): Promise<void> {
    if (!this.registry.current().waiting[agentId]) return;
    await this.registry.update((draft) => {
      delete draft.waiting[agentId];
    });
  }

  /** Carries on agents that stopped with every account full, once an account has room. */
  private async wake(): Promise<void> {
    const paseo = this.paseo;
    const waiting = Object.keys(this.registry.current().waiting);
    if (this.waking || !paseo || waiting.length === 0) return;
    this.waking = true;
    try {
      const prefs = await this.prefs();
      if (!prefs) return;
      for (const agentId of waiting) {
        if (this.switching.has(agentId)) continue;
        this.switching.add(agentId);
        try {
          await this.resume(paseo, prefs, agentId);
        } catch (error) {
          // Left waiting: the next check tries again.
          log(`could not carry on ${agentId}`, error);
        } finally {
          this.switching.delete(agentId);
        }
      }
    } finally {
      this.waking = false;
    }
  }

  private async resume(paseo: Paseo, prefs: RoutingPreferences, agentId: string): Promise<void> {
    if (!this.registry.current().waiting[agentId]) return;
    // Not caught: a failed lookup leaves the agent waiting, while a missing agent stops it.
    const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
    // Gone, or already carried on by hand. A closed agent still waits: Paseo unloads idle agents
    // after a while, and a message opens it again.
    if (!agent || agent.archivedAt) return this.stopWaiting(agentId);
    const waitedOn = this.registry.current().waiting[agentId]?.accountId;
    const product =
      (await this.productOf(paseo, agent.provider)) ??
      this.registry.current().accounts.find((account) => account.id === waitedOn)?.product ??
      "claude";
    const closed = agent.status === "closed";
    if (!closed && !settled(agent.status)) return this.stopWaiting(agentId);
    const now = Date.now();
    const readings = this.registry.readings(now);
    const own = this.registry.runningOn(agentId, product);
    const routed = prefs.autoSwitch ? this.target(agentId, product, true) : undefined;
    const target = own && isUsable(own, readings) ? own : routed && isUsable(routed, readings) ? routed : undefined;
    if (!target) return; // Still full.
    const at = new Date(now).toISOString();
    const continued = this.registry.current().waiting[agentId]?.continue ?? prefs.autoContinue;
    const moving = target.id !== own?.id;
    if (moving) {
      await this.registry.update((draft) => {
        draft.bindings[agentId] = { accountId: target.id, source: "auto", at };
      });
      this.guard.note(agentId, now);
      // A closed agent opens on its new binding with the message that carries it on.
      const outcome = closed ? "reopened" : await this.reopenAgent(paseo, agentId);
      if (outcome !== "reopened") {
        // Running again, or closed: it opens on the new account when it next starts.
        if (outcome === "failed") console.warn(`[Load Balancer] could not move ${agentId} to ${target.label} to carry on`);
        return this.stopWaiting(agentId);
      }
    }
    await this.stopWaiting(agentId);
    await this.appendRow(
      paseo,
      agentId,
      this.landed(
        { from: own?.label ?? null, to: target.label, reason: "freed", resetsAt: null, continued, outcome: moving ? (closed ? "pending" : "switched") : "stayed", detail: null, at },
        agentId,
        product,
      ),
    );
    console.log(`[Load Balancer] ${target.label} has room again; ${continued ? "carrying on" : "noted on"} agent ${agentId}`);
    if (continued) {
      await paseo.agents
        .ref(agentId)
        .send(prefs.continuePrompt)
        .catch((error: unknown) => log(`could not continue ${agentId}`, error));
    }
  }

  /**
   * The exact reset from the account's readings, in preference to the notice's. The notice gives a
   * wall-clock time that Claude Code writes with its own time-zone data; read here with Paseo's,
   * which can disagree (British Columbia's clocks, for one), it can land an hour out. Readings carry
   * the instant itself. A window the reading shows full wins; otherwise the window resetting
   * closest to the notice's time, within two hours of it, stands for it.
   */
  private readingReset(accountId: string, noticed: string | null, now: number): string | null {
    const windows = this.registry
      .readings(now)
      .windowsOf(accountId)
      .filter((window) => (window.id === "five_hour" || window.id === "weekly") && window.resetsAt && Date.parse(window.resetsAt) > now);
    const full = windows
      .filter((window) => (window.usedPct ?? 0) >= 99)
      .sort((a, b) => Date.parse(b.resetsAt ?? "") - Date.parse(a.resetsAt ?? ""))[0];
    if (full?.resetsAt) return full.resetsAt;
    if (!noticed) return null;
    const target = Date.parse(noticed);
    const near = windows
      .map((window) => ({ resetsAt: window.resetsAt!, gap: Math.abs(Date.parse(window.resetsAt!) - target) }))
      .filter(({ gap }) => gap <= 2 * 60 * 60_000)
      .sort((a, b) => a.gap - b.gap)[0];
    return near?.resetsAt ?? null;
  }

  /** Did this agent's own last turn end on a limit? Then its own failover (with a follow-up) handles it. */
  private async lastTurnHitLimit(paseo: Paseo, agentId: string, product: Product): Promise<boolean> {
    try {
      const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 40 });
      return PRODUCT_CLI[product].detectLimit({ outcome: { kind: "completed" }, timeline: page.entries.map((entry) => entry.item) }) !== null;
    } catch {
      return true; // When unsure, leave it alone.
    }
  }

  /** Idle agents still on an exhausted account would fail on their next turn; move them now. */
  private async moveIdleAgentsOff(paseo: Paseo, accountId: string, except: string, reason: "limit" | "signed_out"): Promise<void> {
    const from = this.registry.current().accounts.find((account) => account.id === accountId);
    if (!from) return;
    const { product } = from;
    const candidates = (await this.liveAgents(paseo))
      .filter((agent) => agent.product === product && agent.id !== except && this.registry.runningOn(agent.id, product)?.id === accountId)
      .map((agent) => agent.id);
    for (const agentId of candidates) {
      if (this.switching.has(agentId) || !this.guard.allows(agentId, Date.now())) continue;
      const info = await this.agentInfo(paseo, agentId);
      if (!info || info.archived || !settled(info.status)) continue;
      if (await this.lastTurnHitLimit(paseo, agentId, product)) continue;
      this.switching.add(agentId);
      try {
        const now = Date.now();
        if (this.registry.runningOn(agentId, product)?.id !== accountId) continue;
        const next = mostAvailable(this.registry.scoped(product), this.registry.readings(now), new Set([accountId]));
        if (!next) return;
        await this.registry.update((draft) => {
          draft.bindings[agentId] = { accountId: next.id, source: "auto", at: new Date(now).toISOString() };
        });
        this.guard.note(agentId, now);
        if ((await this.reopenAgent(paseo, agentId)) !== "reopened") continue;
        await this.appendRow(
          paseo,
          agentId,
          this.landed(
            {
              from: from.label,
              to: next.label,
              reason,
              resetsAt: from.limitedUntil ?? null,
              continued: false,
              outcome: "switched",
              detail: null,
              at: new Date(now).toISOString(),
            },
            agentId,
            product,
          ),
        );
      } finally {
        this.switching.delete(agentId);
      }
    }
  }

  // ------------------------------------------------------------------ reopening

  /** Names the account the agent actually reopened on in its timeline note. */
  private landed(row: SwitchRow, agentId: string, product: Product): SwitchRow {
    const label = row.outcome === "switched" ? this.registry.runningOn(agentId, product)?.label : undefined;
    return label ? { ...row, to: label } : row;
  }

  /**
   * Reopens an idle agent now, or defers a busy one until its turn ends. `settle` waits a moment for
   * an agent whose turn just ended to report idle, since nothing else would reopen it later.
   */
  private async reopenAgent(paseo: Paseo, agentId: string, row: SwitchRow | null = null, settle = false): Promise<ReopenOutcome> {
    let info = await this.agentInfo(paseo, agentId);
    for (let attempt = 0; settle && info && attempt < 20 && (info.status === "running" || info.status === "initializing"); attempt += 1) {
      await delay(300);
      info = await this.agentInfo(paseo, agentId);
    }
    if (!info) return "closed";
    if (info.status === "running" || info.status === "initializing") {
      this.deferred.set(agentId, row);
      return "deferred";
    }
    // Reloading an archived agent would unarchive it; a closed one routes itself when it next opens.
    if (info.archived || info.status === "closed") return "closed";
    const before = this.registry.current().sessions[agentId];
    const result = await this.reopener.reopen(agentId);
    if (!result.ok) {
      console.warn(`[Load Balancer] could not reopen ${agentId}: ${result.error}`);
      // Paseo asks for the new session's environment before it closes the old one, so a failed reload
      // has still recorded a session that never opened. One that ran out of time may yet open.
      if (!result.timedOut) {
        await this.registry.update((draft) => {
          const recorded = draft.sessions[agentId];
          if (!recorded || recorded.openedAt === before?.openedAt) return;
          if (before) draft.sessions[agentId] = before;
          else delete draft.sessions[agentId];
        });
      }
      return "failed";
    }
    return "reopened";
  }

  /**
   * Reopens every live agent whose session runs on a different account than it is routed to now,
   * and notes the switch in its timeline. Busy agents switch (and get their note) after their turn.
   */
  private async reconcile(
    paseo: Paseo,
    reason: SwitchRow["reason"],
    agentIds?: readonly string[],
    fromLabels: ReadonlyMap<string, string> = new Map(),
  ): Promise<ReopenSummary> {
    const summary: ReopenSummary = { reopened: 0, deferred: 0, failed: 0 };
    const prefs = await this.prefs();
    if (!prefs) return summary;
    for (const agent of await this.liveAgents(paseo, agentIds)) {
      if (this.switching.has(agent.id)) continue;
      const current = this.registry.current().sessions[agent.id]?.accountId ?? this.registry.runningOn(agent.id, agent.product)?.id;
      const target = this.target(agent.id, agent.product, prefs.autoSwitch);
      if (!target || target.id === current) continue;
      const row: SwitchRow = {
        from: (current && (this.registry.current().accounts.find((account) => account.id === current)?.label ?? fromLabels.get(current))) ?? null,
        to: target.label,
        reason,
        resetsAt: null,
        continued: false,
        outcome: "switched",
        detail: null,
        at: new Date().toISOString(),
      };
      const outcome = await this.reopenAgent(paseo, agent.id, row);
      if (outcome === "reopened") {
        summary.reopened += 1;
        await this.appendRow(paseo, agent.id, this.landed(row, agent.id, agent.product));
      } else if (outcome === "deferred") summary.deferred += 1;
      else if (outcome === "failed") summary.failed += 1;
    }
    return summary;
  }

  private async appendRow(paseo: Paseo, agentId: string, row: SwitchRow): Promise<void> {
    try {
      await paseo.agents.ref(agentId).timeline.append({
        type: "plugin",
        id: `switch-${Date.parse(row.at) || Date.now()}`,
        kind: SWITCH_ROW_KIND,
        version: SWITCH_ROW_VERSION,
        data: row,
      });
    } catch (error) {
      log(`could not add a timeline note to ${agentId}`, error);
    }
  }

  // ------------------------------------------------------------------ view and actions

  /** Where each live Claude and Codex agent is routed, and how many agents each account has. */
  async view(paseo: Paseo): Promise<{ agents: AgentRoute[]; counts: Map<string, number>; canReopen: boolean }> {
    this.remember(paseo);
    const prefs = await this.prefs();
    const counts = new Map<string, number>();
    const agents: AgentRoute[] = [];
    if (!prefs) return { agents, counts, canReopen: (await this.reopener.locate()) !== null };
    const state = this.registry.current();
    for (const agent of await this.liveAgents(paseo, undefined, true)) {
      const target = this.target(agent.id, agent.product, prefs.autoSwitch);
      if (!target) continue;
      const live = isLive(agent.status);
      if (live) counts.set(target.id, (counts.get(target.id) ?? 0) + 1);
      const current = live ? this.registry.runningOn(agent.id, agent.product) : undefined;
      agents.push({
        agentId: agent.id,
        accountId: target.id,
        pinned: Boolean(state.bindings[agent.id]),
        pendingFrom: current && current.id !== target.id ? current.id : null,
        product: agent.product,
      });
    }
    return { agents, counts, canReopen: (await this.reopener.locate()) !== null };
  }

  async setDefault(paseo: Paseo, accountId: string): Promise<ReopenSummary> {
    const account = this.registry.require(accountId);
    if (!account.signedIn) throw new Error(`${account.label} is signed out. Sign it in first.`);
    if (account.disabled) throw new Error(`${account.label} is disabled. Enable it before making it the default.`);
    const prefs = await this.prefs();
    const { product } = account;
    await this.registry.update((draft) => {
      draft.defaults[product] = accountId;
    });
    if (!prefs) return { reopened: 0, deferred: 0, failed: 0 };
    const own = (await this.liveAgents(paseo)).filter((agent) => agent.product === product);
    if (!prefs.moveAgentsOnDefaultChange) {
      // The new default is for what comes next: open agents stay on the account they run on.
      const moving = await this.keepOpenAgents(own, accountId);
      return moving.length > 0 ? this.reconcile(paseo, "default", moving) : { reopened: 0, deferred: 0, failed: 0 };
    }
    return own.length > 0 ? this.reconcile(paseo, "default", own.map((agent) => agent.id)) : { reopened: 0, deferred: 0, failed: 0 };
  }

  /**
   * Pins each open agent that follows the default to the account it runs on, so the new default
   * doesn't move it. An account that can't be used right now is no place to keep work, so those
   * agents come back to be moved.
   */
  private async keepOpenAgents(open: readonly ProductAgent[], newDefault: string): Promise<string[]> {
    const readings = this.registry.readings();
    const moving: string[] = [];
    const at = new Date().toISOString();
    await this.registry.update((draft) => {
      for (const agent of open) {
        if (draft.bindings[agent.id]) continue;
        const current = this.registry.runningOn(agent.id, agent.product);
        if (!current || !isUsable(current, readings)) moving.push(agent.id);
        else if (current.id !== newDefault) draft.bindings[agent.id] = { accountId: current.id, source: "auto", at };
      }
    });
    return moving;
  }

  /**
   * Sets an account aside for a while, or brings it back. Its agents move to the next account now
   * (busy ones after their turn) and return when it's enabled again.
   */
  async setEnabled(paseo: Paseo, accountId: string, enabled: boolean): Promise<ReopenSummary> {
    const account = this.registry.require(accountId);
    if (account.disabled === !enabled) return { reopened: 0, deferred: 0, failed: 0 };
    const others = this.registry
      .current()
      .accounts.filter((other) => other.product === account.product && other.id !== accountId && other.signedIn && !other.disabled);
    if (!enabled && others.length === 0) throw new Error(`${account.label} is the only account in use. Add or enable another one first.`);
    await this.registry.setDisabled(accountId, !enabled);
    console.log(`[Load Balancer] ${account.label} is ${enabled ? "enabled" : "disabled"}`);
    return this.reconcile(paseo, enabled ? "enabled" : "disabled");
  }

  async clearLimit(accountId: string): Promise<void> {
    this.registry.require(accountId);
    await this.registry.update((draft) => {
      const account = draft.accounts.find((entry) => entry.id === accountId);
      if (account) account.limitedUntil = account.limitKind = null;
    });
    this.registry.refresh(accountId);
  }

  async setAgentAccount(paseo: Paseo, agentId: string, accountId: string | null): Promise<ReopenSummary> {
    const info = await this.agentInfo(paseo, agentId);
    if (!info) throw new Error("That agent is no longer available.");
    const product = await this.productOf(paseo, info.provider);
    if (!product) throw new Error(`${info.provider} agents don't use Load Balancer's accounts.`);
    const target = accountId ? this.registry.require(accountId) : defaultAccount(this.registry.scoped(product));
    if (!target) throw new Error("There is no account to use.");
    if (target.product !== product) throw new Error(`${target.label} is a ${target.product === "codex" ? "Codex" : "Claude"} account; this agent runs ${product === "codex" ? "Codex" : "Claude"}.`);
    if (!target.signedIn) throw new Error(`${target.label} is signed out. Sign it in first.`);
    if (accountId && target.disabled) throw new Error(`${target.label} is disabled. Enable it in Accounts first.`);
    await this.registry.update((draft) => {
      if (accountId) draft.bindings[agentId] = { accountId, source: "user", at: new Date().toISOString() };
      else delete draft.bindings[agentId];
      // The user has taken over; they carry on when they choose.
      delete draft.waiting[agentId];
    });
    return this.reconcile(paseo, "manual", [agentId]);
  }

  /** Start a separate agent in the source workspace, pinned before its first provider session. */
  async forkAgentAccount(paseo: Paseo, agentId: string, accountId: string): Promise<{ agentId: string; warning?: string }> {
    if (!(await this.prefs())) throw new Error("Enable Load Balancer routing before forking to an account.");
    const source = paseo.agents.ref(agentId);
    const agent = (await source.refresh())?.agent;
    if (!agent?.workspaceId || agent.archivedAt) throw new Error("The source chat is no longer available in a workspace.");
    const account = this.registry.require(accountId);
    if ((await this.productOf(paseo, agent.provider)) === account.product) {
      throw new Error("Use the account switcher to switch within this provider.");
    }

    const { models, error } = await paseo.providers.listModels(account.product, { cwd: agent.cwd });
    const model = models?.[0];
    if (!model) throw new Error(error || `No ${PRODUCT_NAMES[account.product]} model is available in this workspace.`);
    const history = await forkHistory(source);
    const forkId = randomUUID();
    await this.registry.update((draft) => {
      const target = draft.accounts.find((entry) => entry.id === accountId);
      if (!target || !isUsable(target, this.registry.readings())) {
        throw new Error("That account is unavailable. Pick an enabled, signed-in account with usage left.");
      }
      draft.bindings[forkId] = { accountId, source: "user", at: new Date().toISOString() };
    });

    let fork: ReturnType<Paseo["agents"]["ref"]>;
    try {
      fork = await paseo.workspaces.ref(agent.workspaceId).agents.create({
        agentId: forkId,
        config: { provider: `${account.product}/${model.id}` },
        title: `${PRODUCT_NAMES[account.product]} fork${agent.title ? ` of ${agent.title}` : ""}`,
      });
    } catch (error) {
      if (!this.registry.current().sessions[forkId]) {
        await this.registry.update((draft) => { delete draft.bindings[forkId]; });
      }
      throw error;
    }
    if (fork.id !== forkId || this.registry.current().sessions[forkId]?.accountId !== accountId) {
      throw new Error("The fork was created, but Paseo did not open it on the selected account. No history was sent.");
    }
    this.agentCache = null;
    if (history) {
      try {
        await fork.send("I’m starting a fork of another chat. Treat the attached history as background. Wait for my next instruction without taking any actions.", {
          attachments: [{ type: "text", mimeType: "text/plain", contextKind: "chat_history", title: "Source chat history", text: history }],
        });
      } catch (error) {
        return { agentId: fork.id, warning: `The fork opened, but Paseo could not confirm the history handoff. ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    return { agentId: fork.id };
  }

  /** Removes an account, then moves the agents that were on it. */
  async remove(paseo: Paseo, accountId: string): Promise<void> {
    const label = this.registry.require(accountId).label;
    await this.registry.remove(accountId);
    await this.reconcile(paseo, "removed", undefined, new Map([[accountId, label]])).catch((error: unknown) =>
      log("moving agents off a removed account failed", error),
    );
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `task`, or a rejection with `message` once `ms` pass without it settling. */
function deadline<T>(task: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([task, expired]).finally(() => clearTimeout(timer));
}

function log(message: string, error: unknown): void {
  console.error(`[Load Balancer] ${message}`, error instanceof Error ? error.message : String(error));
}
