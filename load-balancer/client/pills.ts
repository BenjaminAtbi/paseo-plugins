// Adapted from ZeroSub (https://github.com/kapybara-org/zerosub, MIT, Copyright (c) 2026 Kapybara).
import type { PluginButton, PluginButtonMenuEntry, PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { PRODUCTS, PRODUCT_NAMES, setAgentAccountRpc, type AccountView } from "../shared/accounts";
import { productButtonIcons } from "./logos";
import { shortLabel, type AccountsState, type AccountsStore } from "./store";

/** The most agents Paseo returns per page. */
const PAGE_SIZE = 200;
interface TrackedAgent {
  id: string;
  workspaceId: string;
  provider: string;
}

type OpenFork = (agentId: string, accountId: string) => void;

/** One composer pill per chat. Accounts on another provider open a fork. */
export function contributePills(client: PluginClientContext, store: AccountsStore, openFork: OpenFork): () => void {
  const agents = new Map<string, TrackedAgent>();
  const pills = new Map<string, { registration: PluginButtonRegistration; key: string; workspaceId: string }>();
  const lifetime = new AbortController();
  let stopped = false;

  function sync(): void {
    if (stopped) return;
    const state = store.current();
    for (const [agentId, pill] of pills) {
      if (agents.get(agentId)?.workspaceId !== pill.workspaceId) {
        pill.registration.remove();
        pills.delete(agentId);
      }
    }
    for (const agent of agents.values()) {
      const button = state ? buttonFor(client, store, state, agent, openFork) : null;
      const existing = pills.get(agent.id);
      if (!button) {
        existing?.registration.remove();
        pills.delete(agent.id);
        continue;
      }
      const key = JSON.stringify([button.label, button.title, menuKey(button)]);
      if (existing) {
        if (existing.key !== key) {
          existing.registration.update(button);
          existing.key = key;
        }
        continue;
      }
      try {
        const registration = client.addComposerPill({ id: "account", workspaceId: agent.workspaceId, agentId: agent.id, button });
        pills.set(agent.id, { registration, key, workspaceId: agent.workspaceId });
      } catch (error) {
        console.warn("[Load Balancer] could not add account pill", error);
      }
    }
  }

  const unsubscribeStore = store.subscribe(sync);

  const track = (agent: { id: string; workspaceId?: string | null; provider: string; archivedAt?: string | null }) => {
    if (agent.workspaceId && !agent.archivedAt) agents.set(agent.id, { id: agent.id, workspaceId: agent.workspaceId, provider: agent.provider });
    else agents.delete(agent.id);
  };

  // The subscription covers the newest page and every later change. Older agents come from the
  // remaining pages, so an agent that has been idle for a while still gets its pill.
  const newestFirst = () => [{ key: "updated_at" as const, direction: "desc" as const }];
  let snapshots = 0;
  async function loadOlder(cursor: string | null, generation: number): Promise<void> {
    while (cursor) {
      const result = await client.paseo.agents.list({ signal: lifetime.signal, sort: newestFirst(), page: { limit: PAGE_SIZE, cursor } });
      if (stopped || generation !== snapshots) return;
      for (const { agent } of result.entries) track(agent);
      sync();
      const next = result.pageInfo.nextCursor;
      cursor = result.pageInfo.hasMore && next && next !== cursor ? next : null;
    }
  }

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal, sort: newestFirst(), page: { limit: PAGE_SIZE } })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries, pageInfo }) => {
          const generation = ++snapshots;
          agents.clear();
          for (const { agent } of entries) track(agent);
          sync();
          const next = pageInfo.hasMore ? (pageInfo.nextCursor ?? null) : null;
          void loadOlder(next, generation).catch((error: unknown) => {
            if (!stopped) console.warn("[Load Balancer] could not list older agents", error);
          });
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") agents.delete(update.agentId);
          else {
            const known = agents.has(update.agent.id);
            track(update.agent);
            // A new agent may have been routed by the daemon a moment ago; fetch its account.
            if (!known) void store.refresh();
          }
          sync();
        },
      });
      return undefined;
    })
    .catch((error: unknown) => {
      if (!stopped) console.error("[Load Balancer] agent observation failed", error);
    });

  return () => {
    stopped = true;
    lifetime.abort();
    unsubscribeStore();
    for (const pill of pills.values()) pill.registration.remove();
    pills.clear();
  };
}

function buttonFor(client: PluginClientContext, store: AccountsStore, state: AccountsState, agent: TrackedAgent, openFork: OpenFork): PluginButton | null {
  if (!state.routing.showComposerPill) return null;
  const route = state.agents.find((entry) => entry.agentId === agent.id);
  const product = route?.product ?? PRODUCTS.find((entry) => entry === agent.provider);
  const current = state.accounts.find((account) => account.id === route?.accountId);

  const choose = (accountId: string | null) => async () => {
    await store.rpc(setAgentAccountRpc, { agentId: agent.id, accountId });
  };
  const accounts = [...state.accounts].sort((a, b) => Number(b.product === product) - Number(a.product === product));
  const items: PluginButtonMenuEntry[] = accounts.map((account) => {
    const selected = account.id === current?.id;
    const fork = product !== account.product;
    return {
      kind: "item",
      id: `account-${account.id}`,
      title: `${PRODUCT_NAMES[account.product]} · ${menuTitle(account)}${selected ? " (current)" : fork ? " · Fork in new tab" : ""}`,
      icon: productButtonIcons[account.product],
      disabled: !state.routing.enabled || !account.signedIn || account.disabled || selected || (fork && account.status === "limited"),
      behavior: { kind: "action", onPress: fork ? () => openFork(agent.id, account.id) : choose(account.id) },
    };
  });
  items.push({ kind: "separator", id: "manage-divider" });
  if (route?.pinned) {
    const fallback = accounts.find((account) => account.product === product && account.isDefault);
    items.push({
      kind: "item",
      id: "follow-default",
      title: fallback ? `Follow default (${fallback.label})` : "Follow default",
      icon: "Undo2",
      behavior: { kind: "action", onPress: choose(null) },
    });
  }
  items.push({
    kind: "item",
    id: "manage",
    title: "Manage accounts…",
    icon: "Users",
    behavior: { kind: "action", onPress: () => client.openScreen({ screenId: "accounts" }) },
  });

  const pending = route?.pendingFrom ? " (after this turn)" : "";
  const limited = current?.status === "limited" ? " — limit reached" : "";
  return {
    title: product && current ? `${PRODUCT_NAMES[product]} account: ${current.label}${current.email && current.email !== current.label ? ` (${current.email})` : ""}${limited}` : "Accounts",
    icon: product ? productButtonIcons[product] : "Users",
    label: current ? `${shortLabel(current)}${limited}${pending}` : "Accounts",
    behavior: { kind: "menu", items },
  };
}

function menuTitle(account: AccountView): string {
  if (account.status === "signed_out") return `${account.label} — signed out`;
  if (account.status === "disabled") return `${account.label} — disabled`;
  if (account.status === "limited") return `${account.label} — limit reached`;
  let peak: number | null = null;
  for (const window of account.windows) {
    if ((window.id === "five_hour" || window.id === "weekly") && window.usedPct !== null) peak = Math.max(peak ?? 0, window.usedPct);
  }
  return peak === null ? account.label : `${account.label} — ${Math.round(peak)}% used`;
}

function menuKey(button: PluginButton) {
  return button.behavior.kind === "menu"
    ? button.behavior.items.map((item) => (item.kind === "item" ? [item.id, item.title, item.disabled] : item.id))
    : [];
}
