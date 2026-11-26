import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { PRODUCT_NAMES, type AccountView, type Product } from "../shared/accounts";
import { SHORT_LABELS, settledMeter, toneFor, type Meter, type Row } from "../shared/usage";
import { mergeWindow, type HeaderReadings } from "./readings";

/** The account part of "Claude (someone@example.com)", trimmed to its local part. */
function shortName(displayName: string): string {
  const account = /\(([^)]+)\)\s*$/.exec(displayName)?.[1];
  if (!account) return displayName;
  return account.split("@")[0] || account;
}

/** The product and email of a "Claude (someone@example.com)" or "Codex (someone@example.com)" row. */
function rowAccount(displayName: string): { product: Product; email: string } | null {
  const match = /^(Claude|Codex) \(([^)]+@[^)]+)\)\s*$/.exec(displayName);
  if (!match) return null;
  return { product: match[1] === "Codex" ? "codex" : "claude", email: match[2] };
}

function ownKey(product: Product, email: string): string {
  return `${product}|${email.toLowerCase()}`;
}

/** The windows Paseo's own source and other plugins don't report per account, summarised in the sidebar by default. */
const SUMMARY = new Set(["five_hour", "weekly"]);

/** An account's meters from Load Balancer's own reading, current to the last poll or hand-off. */
function ownMeters(key: string, account: AccountView): Meter[] {
  return account.windows.map((window) =>
    settledMeter({
      key: `${key}/${window.id}`,
      label: window.label,
      shortLabel: SHORT_LABELS[window.id] ?? window.label,
      usedPct: window.usedPct,
      resetsAt: window.resetsAt,
      tone: toneFor(window.usedPct),
      summary: SUMMARY.has(window.id),
    }),
  );
}

/**
 * The sidebar's rows. Paseo's usage list keeps each report for minutes, so a Claude or Codex account
 * Load Balancer reads itself takes its meters from that reading instead, the one the account cards show.
 */
export async function listUsage(
  _input: unknown,
  { paseo }: PluginHandlerContext,
  headers: HeaderReadings | null,
  ownAccounts: readonly AccountView[] = [],
): Promise<{ rows: Row[] }> {
  // Paseo's usage service can be off while Load Balancer still has its own readings.
  const { providers } = await paseo.providers.listUsage().catch(() => ({ providers: [] }));
  const own = new Map(
    ownAccounts
      .filter((account) => account.email && account.windows.length > 0)
      .map((account) => [ownKey(account.product, account.email!), account]),
  );
  const shown = new Set<string>();
  const rows: Row[] = [];
  const seen = new Map<string, number>();
  for (const provider of providers) {
    // One subscription can be reported twice, by Paseo's own source and by another plugin's, under
    // the same "<Source> (<email>)" name. Keep the first that has a reading.
    const earlier = seen.get(provider.displayName);
    if (earlier !== undefined && (rows[earlier].error === null || provider.status !== "available")) continue;
    const key = provider.displayName;
    const named = rowAccount(provider.displayName);
    const account = named ? own.get(ownKey(named.product, named.email)) : undefined;
    if (account) {
      if (earlier !== undefined && rows[earlier].error === null) continue;
      shown.add(ownKey(account.product, account.email!));
        const row: Row = { key, title: key, name: shortName(key), planLabel: provider.planLabel ?? null, error: null, meters: ownMeters(key, account) };
      if (earlier !== undefined) rows[earlier] = row;
      else seen.set(key, rows.push(row) - 1);
      continue;
    }
    // Headers come from Anthropic's responses, so only Claude rows take them.
    const headerWindows = named?.product === "claude" ? headers?.windowsFor(named.email) : undefined;
    const meters: Meter[] = provider.windows.map((window) => {
      const polled = {
        usedPct: window.usedPct ?? (typeof window.remainingPct === "number" ? 100 - window.remainingPct : null),
        resetsAt: window.resetsAt ?? null,
      };
      const merged = mergeWindow(polled, headerWindows?.[window.id]);
      const { usedPct, resetsAt } = merged;
      return settledMeter({
        key: `${key}/${window.id}`,
        label: window.label,
        shortLabel: SHORT_LABELS[window.id] ?? window.shortLabel ?? window.label,
        usedPct,
        resetsAt,
        tone: toneFor(usedPct, merged === polled ? window.tone : undefined),
        summary: window.summary === true,
      });
    });
    const row: Row = {
      key,
      title: provider.displayName,
      name: shortName(provider.displayName),
      planLabel: provider.planLabel ?? null,
      error: provider.status === "available" ? null : (provider.error ?? provider.status),
      meters,
    };
    if (earlier !== undefined) rows[earlier] = row;
    else seen.set(provider.displayName, rows.push(row) - 1);
  }
  // An account Paseo's list doesn't carry yet (just added, or its report failed) still shows.
  for (const [ownId, account] of own) {
    if (shown.has(ownId)) continue;
    const key = `${PRODUCT_NAMES[account.product]} (${account.email})`;
    const plan = account.plan ? account.plan.charAt(0).toUpperCase() + account.plan.slice(1) : null;
    rows.push({ key, title: key, name: shortName(key), planLabel: plan, error: null, meters: ownMeters(key, account) });
  }
  return { rows };
}
