import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const accountWindowSchema = z.object({
  id: z.string(),
  label: z.string(),
  usedPct: z.number().nullable(),
  resetsAt: z.string().nullable(),
});
export type AccountWindow = z.infer<typeof accountWindowSchema>;

/** Where an account's numbers came from: model-response headers, our poll, or Claude Code's cache. */
export const readingSourceSchema = z.enum(["headers", "poll", "cli"]);
export type ReadingSource = z.infer<typeof readingSourceSchema>;

/** Which subscription an account is: a Claude plan (Claude Code) or a ChatGPT plan (Codex). */
export const productSchema = z.enum(["claude", "codex"]);
export type Product = z.infer<typeof productSchema>;
export const PRODUCTS: readonly Product[] = ["claude", "codex"];
export const PRODUCT_NAMES: Record<Product, string> = { claude: "Claude", codex: "Codex" };

export const accountViewSchema = z.object({
  id: z.string(),
  product: productSchema,
  label: z.string(),
  email: z.string().nullable(),
  plan: z.string().nullable(),
  signedIn: z.boolean(),
  /** `main` is the CLI's own sign-in (`~/.claude` or `~/.codex`), listed only when no home holds it. */
  kind: z.enum(["managed", "main"]),
  /** The same subscription is also the CLI's own login, which Paseo's built-in source reports. */
  isCliLogin: z.boolean(),
  status: z.enum(["ready", "limited", "signed_out", "disabled"]),
  isDefault: z.boolean(),
  disabled: z.boolean(),
  limitedUntil: z.string().nullable(),
  /** Live agents routed to this account. */
  agentCount: z.number(),
  windows: z.array(accountWindowSchema),
  readAt: z.string().nullable(),
  source: readingSourceSchema.nullable(),
  error: z.string().nullable(),
});
export type AccountView = z.infer<typeof accountViewSchema>;

export const loginStepSchema = z.enum(["starting", "waiting", "verifying", "done", "failed", "canceled"]);
export const loginViewSchema = z.object({
  id: z.string(),
  accountId: z.string().nullable(),
  product: productSchema,
  step: loginStepSchema,
  /** Sign-in page: Claude's shows a code to paste back here; Codex's finishes by itself. */
  codeUrl: z.string().nullable(),
  /** Codex's device sign-in: the one-time code to enter on the sign-in page. */
  userCode: z.string().nullable(),
  message: z.string().nullable(),
});
export type LoginView = z.infer<typeof loginViewSchema>;

export const agentRouteSchema = z.object({
  agentId: z.string(),
  /** Where the agent is routed now. */
  accountId: z.string(),
  /** Chosen for this agent (by the user or after a limit) rather than following the default. */
  pinned: z.boolean(),
  /** Still running on this account until its session reopens. */
  pendingFrom: z.string().nullable(),
  /** The accounts this agent can use: its provider's product. */
  product: productSchema,
});
export type AgentRoute = z.infer<typeof agentRouteSchema>;

export const listAccountsRpc = defineRpc({
  name: "accounts.list",
  input: z.object({}),
  output: z.object({
    accounts: z.array(accountViewSchema),
    logins: z.array(loginViewSchema),
    /** When the next usage read may go out; reads are spaced to stay under each provider's limit. */
    nextReadAt: z.string().nullable(),
    routing: z.object({ enabled: z.boolean(), showComposerPill: z.boolean(), canReopen: z.boolean() }),
    agents: z.array(agentRouteSchema),
  }),
});

const ok = z.object({ ok: z.literal(true) });

/**
 * A new sign-in for `product`, or again for `accountId`. `device`: Codex's device-code sign-in,
 * which works from any device, instead of the browser on the host computer.
 */
export const startLoginRpc = defineRpc({
  name: "accounts.login.start",
  input: z.object({ accountId: z.string().optional(), product: productSchema.optional(), device: z.boolean().optional() }),
  output: z.object({ id: z.string() }),
});

export const submitLoginCodeRpc = defineRpc({
  name: "accounts.login.code",
  input: z.object({ loginId: z.string(), code: z.string() }),
  output: ok,
});

export const cancelLoginRpc = defineRpc({
  name: "accounts.login.cancel",
  input: z.object({ loginId: z.string() }),
  output: ok,
});

export const renameAccountRpc = defineRpc({
  name: "accounts.rename",
  input: z.object({ accountId: z.string(), label: z.string() }),
  output: ok,
});

export const removeAccountRpc = defineRpc({
  name: "accounts.remove",
  input: z.object({ accountId: z.string() }),
  output: ok,
});

export const refreshAccountRpc = defineRpc({
  name: "accounts.refresh",
  input: z.object({ accountId: z.string() }),
  output: ok,
});

const reopenSummary = z.object({ reopened: z.number(), deferred: z.number(), failed: z.number() });
export type ReopenSummary = z.infer<typeof reopenSummary>;

export const setDefaultAccountRpc = defineRpc({
  name: "accounts.default",
  input: z.object({ accountId: z.string() }),
  output: reopenSummary,
});

export const setAccountEnabledRpc = defineRpc({
  name: "accounts.enabled",
  input: z.object({ accountId: z.string(), enabled: z.boolean() }),
  output: reopenSummary,
});

export const clearLimitRpc = defineRpc({
  name: "accounts.clear-limit",
  input: z.object({ accountId: z.string() }),
  output: ok,
});

/** Whether an agent waits for a full account to free up, and carries on by itself when one does. */
export const waitingStateSchema = z.object({ waiting: z.boolean(), continue: z.boolean() });
export type WaitingState = z.infer<typeof waitingStateSchema>;

export const getWaitingRpc = defineRpc({
  name: "waiting.get",
  input: z.object({ agentId: z.string() }),
  output: waitingStateSchema,
});

export const setWaitingContinueRpc = defineRpc({
  name: "waiting.continue",
  input: z.object({ agentId: z.string(), continue: z.boolean() }),
  output: waitingStateSchema,
});

/** `accountId: null` makes the agent follow the default again. */
export const setAgentAccountRpc = defineRpc({
  name: "accounts.agent",
  input: z.object({ agentId: z.string(), accountId: z.string().nullable() }),
  output: reopenSummary,
});

export const forkAgentAccountRpc = defineRpc({
  name: "accounts.fork",
  input: z.object({ agentId: z.string(), accountId: z.string() }),
  output: z.object({ agentId: z.string(), warning: z.string().optional() }),
});
