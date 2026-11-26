// Account management, after ZeroSub's accounts page (https://github.com/kapybara-org/zerosub, MIT).
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/react-native";
import { SettingsAction, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Switch, Text, View } from "react-native";
import { BetaSettings } from "./details";
import {
  cancelLoginRpc,
  clearLimitRpc,
  listAccountsRpc,
  refreshAccountRpc,
  removeAccountRpc,
  renameAccountRpc,
  setAccountEnabledRpc,
  setDefaultAccountRpc,
  startLoginRpc,
  submitLoginCodeRpc,
  PRODUCT_NAMES,
  PRODUCTS,
  type AccountView,
  type LoginView,
  type Product,
  type ReadingSource,
  type ReopenSummary,
} from "../shared/accounts";
import { DEFAULT_CONTINUE_PROMPT, routingSettings, type RoutingPreferences } from "../shared/settings";
import { isShown, setShown, toneFor, type Meter } from "../shared/usage";
import { formatPct, formatReset, useDisplaySettings, useLiveReadings, useUsageRows } from "./data";
import { CLI_INDICATOR, ProductLogo } from "./logos";
import { MeterBar } from "./meter";

const QUERY_KEY = ["load-balancer", "accounts"];

/** Who to say an account stays signed in with when it is removed here. */
const PROVIDER: Record<Product, string> = { claude: "Anthropic", codex: "OpenAI" };

/** "Weekly · Fable" reads as "Fable" in a card, where every window is the account's. */
function windowName(label: string): string {
  return label.split(" · ").pop() ?? label;
}

const SOURCE_LABEL: Record<ReadingSource, string> = {
  headers: "from model responses",
  poll: "polled",
  cli: "from Claude Code's cache",
};

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatAgo(at: string | null, now = Date.now()): string {
  if (!at) return "never";
  const minutes = Math.round((now - Date.parse(at)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m ago` : `${Math.floor(hours / 24)}d ago`;
}

/** What a move did to open agents, for a toast; null when it moved none. */
function describeMoves(summary: ReopenSummary): string | null {
  const parts: string[] = [];
  if (summary.reopened) parts.push(`${summary.reopened} agent${summary.reopened === 1 ? "" : "s"} moved`);
  if (summary.deferred) parts.push(`${summary.deferred} after ${summary.deferred === 1 ? "its" : "their"} turn`);
  if (summary.failed) parts.push(`${summary.failed} couldn't reopen and move at their next start`);
  return parts.length > 0 ? `${parts.join(", ")}.` : null;
}

function useAccounts(fast: boolean) {
  const list = useRpc(listAccountsRpc);
  useLiveReadings();
  return useQuery({ queryKey: QUERY_KEY, queryFn: () => list({}), refetchInterval: fast ? 1_000 : 15_000 });
}

function useInvalidate() {
  const client = useQueryClient();
  return useCallback(() => void client.invalidateQueries({ queryKey: QUERY_KEY }), [client]);
}

function Button({
  theme,
  label,
  onPress,
  primary,
  danger,
  disabled,
  busy,
}: {
  theme: PluginTheme;
  label: string;
  onPress(): void;
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  busy?: boolean;
}) {
  const color = primary ? theme.colors.accentForeground : danger ? theme.colors.statusDanger : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled || busy}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: primary ? 0 : 1,
        borderColor: theme.colors.border,
        backgroundColor: primary ? theme.colors.accent : pressed ? theme.colors.surface2 : "transparent",
        opacity: disabled ? 0.5 : pressed ? 0.85 : 1,
      })}
    >
      {busy ? <ActivityIndicator size="small" color={color} /> : null}
      <Text style={{ color, fontSize: 13, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
}

/**
 * A small outlined label. With `onHint`, hovering it (or tapping, on touch screens) asks the card
 * to show its explanation. The card shows it in its own flow: a floating tip would slip under the
 * next row of cards.
 */
function Badge({
  theme,
  label,
  color,
  onHint,
}: {
  theme: PluginTheme;
  label: string;
  color?: string;
  onHint?(shown: boolean | "toggle"): void;
}) {
  const badge = (
    <Text
      style={{
        color: color ?? theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "600",
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: color ?? theme.colors.border,
      }}
    >
      {label}
    </Text>
  );
  if (!onHint) return badge;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onHoverIn={() => onHint(true)}
      onHoverOut={() => onHint(false)}
      onPress={() => onHint("toggle")}
    >
      {badge}
    </Pressable>
  );
}

function Row({ children, end }: { children: ReactNode; end?: boolean }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: end ? "flex-end" : "flex-start" }}>
      {children}
    </View>
  );
}

function Field({
  theme,
  value,
  onChange,
  placeholder,
  onSubmit,
  label,
}: {
  theme: PluginTheme;
  value: string;
  onChange(text: string): void;
  placeholder: string;
  onSubmit(): void;
  label: string;
}) {
  return (
    <TextInput
      value={value}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={theme.colors.foregroundMuted}
      autoCapitalize="none"
      autoCorrect={false}
      onSubmitEditing={onSubmit}
      accessibilityLabel={label}
      style={{
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        fontSize: 14,
      }}
    />
  );
}

// --------------------------------------------------------------------------- account card

function AccountCard({
  theme,
  account,
  half,
  routing,
  meters,
  onToggleMeter,
  onSignIn,
  onRename,
  onRemove,
}: {
  theme: PluginTheme;
  account: AccountView;
  /** One of two cards to a row, sized by flex so the row never needs measuring. */
  half?: boolean;
  /** Routing is on, so the default and agent counts apply. */
  routing: boolean;
  /** This account's sidebar meters by window id, with whether each shows; null while they load. */
  meters: ReadonlyMap<string, { meter: Meter; shown: boolean }> | null;
  onToggleMeter(meter: Meter, shown: boolean): void;
  onSignIn(): void;
  onRename(): void;
  onRemove(): void;
}) {
  const refresh = useRpc(refreshAccountRpc);
  const makeDefault = useRpc(setDefaultAccountRpc);
  const setEnabled = useRpc(setAccountEnabledRpc);
  const clearLimit = useRpc(clearLimitRpc);
  const invalidate = useInvalidate();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [hint, setHint] = useState(false);
  const muted = { color: theme.colors.foregroundMuted, fontSize: 12 };
  const plan = account.plan ? account.plan.charAt(0).toUpperCase() + account.plan.slice(1) : null;
  const subtitle = [account.email !== account.label ? account.email : null, plan].filter(Boolean).join(" · ");
  const main = account.kind === "main";
  const indicator = CLI_INDICATOR[account.product];
  const also = main ? indicator.also : null;
  const act = (name: string, action: () => Promise<ReopenSummary | { ok: true }>, done?: string) => {
    setBusy(name);
    void action()
      .then((result) => {
        const moves = "reopened" in result ? describeMoves(result) : null;
        const message = [done, moves].filter(Boolean).join(" ");
        if (message) toast.show(message, { variant: "success" });
      })
      .catch((error: unknown) => toast.error(describe(error)))
      .finally(() => {
        setBusy(null);
        invalidate();
      });
  };
  const status =
    account.status === "limited"
      ? `At its limit${account.limitedUntil ? `, ${formatReset(account.limitedUntil) ?? ""}` : ""}. New sessions skip it.`
      : account.status === "disabled"
        ? "Disabled: nothing is routed to it until you enable it."
        : null;

  return (
    <View
      style={{
        // Two 40% bases plus the gap always fit and three never do; growing fills the row, and a card
        // alone on its row stops at half.
        ...(half ? { flexBasis: "40%", flexGrow: 1, maxWidth: "50%" } : null),
        gap: 10,
        padding: 16,
        borderRadius: 12,
        borderWidth: main ? 2 : 1,
        borderColor: main ? indicator.color : theme.colors.border,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <View style={{ gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <View accessibilityLabel={PRODUCT_NAMES[account.product]}>
            <ProductLogo product={account.product} theme={theme} size={16} />
          </View>
          <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>{account.label}</Text>
          {routing && account.isDefault ? <Badge theme={theme} label="Default" color={theme.colors.accent} /> : null}
          {!main && account.isCliLogin ? (
            <Badge
              theme={theme}
              label={indicator.label}
              color={indicator.color}
              onHint={(shown) => setHint((current) => (shown === "toggle" ? !current : shown))}
            />
          ) : null}
          {routing ? <Badge theme={theme} label={`${account.agentCount} agent${account.agentCount === 1 ? "" : "s"}`} /> : null}
        </View>
        {subtitle ? <Text style={muted}>{subtitle}</Text> : null}
        {hint ? <Text style={{ ...muted, color: theme.colors.foreground, marginTop: 4 }}>{indicator.hint}</Text> : null}
      </View>
      {!account.signedIn ? (
        <Text style={{ color: theme.colors.statusWarning }}>Signed out. Sign in again to keep tracking it.</Text>
      ) : null}
      {status ? <Text style={{ color: theme.colors.statusWarning }}>{status}</Text> : null}
      {account.windows.map((window) => {
        const reset = formatReset(window.resetsAt);
        return (
          <View key={window.id} style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <Text numberOfLines={1} style={{ width: 74, color: theme.colors.foreground, fontSize: 13 }}>
              {windowName(window.label)}
            </Text>
            <MeterBar usedPct={window.usedPct} tone={toneFor(window.usedPct)} theme={theme} height={6} />
            <Text style={{ width: 40, color: theme.colors.foreground, fontVariant: ["tabular-nums"] }}>
              {formatPct(window.usedPct)}
            </Text>
            <Text style={{ ...muted, width: 130 }}>{reset ?? ""}</Text>
            <View style={{ width: 44, alignItems: "flex-end" }}>
              {meters?.has(window.id) ? (
                <Switch
                  accessibilityLabel={`Show ${window.label} in the sidebar`}
                  value={meters.get(window.id)!.shown}
                  onValueChange={(shown) => onToggleMeter(meters.get(window.id)!.meter, shown)}
                />
              ) : null}
            </View>
          </View>
        );
      })}
      <Text style={muted}>
        {account.readAt
          ? `Read ${formatAgo(account.readAt)}${account.source ? `, ${SOURCE_LABEL[account.source]}` : ""}`
          : "No reading yet"}
      </Text>
      {account.error ? <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>{account.error}</Text> : null}
      {also ? <Text style={muted}>{also}</Text> : null}
      <Row>
        <Button
          theme={theme}
          label="Refresh usage"
          onPress={() =>
            void refresh({ accountId: account.id })
              .then(() => toast.show("Queued for the next usage read", { variant: "info" }))
              .then(invalidate)
              .catch((error: unknown) => toast.error(describe(error)))
          }
        />
        {routing && !account.isDefault && account.status !== "disabled" && account.signedIn ? (
          <Button
            theme={theme}
            label="Make default"
            busy={busy === "default"}
            onPress={() => act("default", () => makeDefault({ accountId: account.id }), `${account.label} is the default.`)}
          />
        ) : null}
        {account.status === "limited" ? (
          <Button
            theme={theme}
            label="Mark available"
            busy={busy === "clear"}
            onPress={() => act("clear", () => clearLimit({ accountId: account.id }))}
          />
        ) : null}
        <Button
          theme={theme}
          label={account.disabled ? "Enable" : "Disable"}
          busy={busy === "enabled"}
          onPress={() => act("enabled", () => setEnabled({ accountId: account.id, enabled: account.disabled }))}
        />
        <Button theme={theme} label="Rename" onPress={onRename} />
        {main ? null : <Button theme={theme} label="Sign in again" onPress={onSignIn} />}
        {main ? null : <Button theme={theme} label="Remove" danger onPress={onRemove} />}
      </Row>
    </View>
  );
}

// --------------------------------------------------------------------------- sign-in

function SignInModal({
  theme,
  accountId,
  product,
  logins,
  onClose,
}: {
  theme: PluginTheme;
  accountId?: string;
  product: Product;
  logins: LoginView[];
  onClose(): void;
}) {
  const start = useRpc(startLoginRpc);
  const submit = useRpc(submitLoginCodeRpc);
  const cancel = useRpc(cancelLoginRpc);
  const invalidate = useInvalidate();
  const toast = useToast();
  const [loginId, setLoginId] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const attempt = useRef(0);
  const closed = useRef(false);

  const begin = useCallback(async (device = false) => {
    const mine = ++attempt.current;
    setStartError(null);
    setLoginId((previous) => {
      if (previous) void cancel({ loginId: previous }).catch(() => undefined);
      return null;
    });
    setCode("");
    try {
      const { id } = await start({ accountId, product, device });
      if (closed.current || mine !== attempt.current) {
        void cancel({ loginId: id }).catch(() => undefined);
        return;
      }
      setLoginId(id);
      invalidate();
    } catch (error) {
      if (!closed.current && mine === attempt.current) setStartError(describe(error));
    }
  }, [start, cancel, accountId, product, invalidate]);

  useEffect(() => {
    if (attempt.current === 0) void begin();
  }, [begin]);

  const login = logins.find((entry) => entry.id === loginId) ?? null;
  const ended = login ? ["done", "failed", "canceled"].includes(login.step) : false;
  const close = useCallback(() => {
    closed.current = true;
    if (loginId && !ended) void cancel({ loginId }).catch(() => undefined);
    onClose();
  }, [loginId, ended, cancel, onClose]);

  const send = useCallback(async () => {
    if (!loginId || !code.trim()) return;
    setSubmitting(true);
    try {
      await submit({ loginId, code });
      invalidate();
    } catch (error) {
      toast.error(describe(error));
    } finally {
      setSubmitting(false);
    }
  }, [loginId, code, submit, invalidate, toast]);

  const text = { color: theme.colors.foreground, fontSize: 14 };
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13 };
  let body: ReactNode;
  if (startError) {
    body = (
      <>
        <Text style={{ color: theme.colors.statusDanger }}>{startError}</Text>
        <Row end>
          <Button theme={theme} label="Close" onPress={close} />
          <Button theme={theme} label="Try again" primary onPress={() => void begin()} />
        </Row>
      </>
    );
  } else if (!login || login.step === "starting" || login.step === "verifying") {
    body = (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
        <Text style={muted}>{login?.step === "verifying" ? "Checking the account…" : "Preparing sign-in…"}</Text>
      </View>
    );
  } else if (login.step === "waiting" && login.product === "codex") {
    const link = login.codeUrl;
    const openLink = () => link && void openExternalUrl(link).catch((error: unknown) => toast.error(describe(error)));
    const copy = (value: string, what: string) =>
      void copyText(value)
        .then(() => toast.show(`${what} copied`, { variant: "success" }))
        .catch(() => toast.error(`Couldn't copy the ${what.toLowerCase()}.`));
    body = login.userCode ? (
      <View style={{ gap: 14 }}>
        <Text style={text}>Open the link below on any device, sign in to ChatGPT with the account to add, and enter this code:</Text>
        <Text selectable style={{ color: theme.colors.foreground, fontSize: 24, fontWeight: "700", letterSpacing: 2, fontVariant: ["tabular-nums"] }}>
          {login.userCode}
        </Text>
        <Row>
          <Button theme={theme} label="Open sign-in page" primary disabled={!link} onPress={openLink} />
          <Button theme={theme} label="Copy code" onPress={() => copy(login.userCode!, "Code")} />
          <Button theme={theme} label="Copy link" disabled={!link} onPress={() => link && copy(link, "Link")} />
        </Row>
        <Text style={muted}>It finishes by itself once the page accepts the code.</Text>
        <Row end>
          <Button theme={theme} label="Cancel" onPress={close} />
        </Row>
      </View>
    ) : (
      <View style={{ gap: 14 }}>
        <Text style={text}>
          A ChatGPT sign-in page has opened in a browser on the host computer. Sign in there with the account to add and it finishes by
          itself. The page answers to this computer only, so open the link here rather than on another device.
        </Text>
        <Row>
          <Button theme={theme} label="Open sign-in page" primary disabled={!link} onPress={openLink} />
          <Button theme={theme} label="Copy link" disabled={!link} onPress={() => link && copy(link, "Link")} />
        </Row>
        <Text style={muted}>Away from the host computer? Sign in with a one-time code instead (device-code sign-in must be on in ChatGPT's security settings).</Text>
        <Row end>
          <Button theme={theme} label="Cancel" onPress={close} />
          <Button theme={theme} label="Use a code instead" onPress={() => void begin(true)} />
        </Row>
      </View>
    );
  } else if (login.step === "waiting") {
    const link = login.codeUrl;
    body = (
      <View style={{ gap: 14 }}>
        <Text style={text}>
          1. A Claude sign-in page has opened in a browser on the host computer. Sign in there with the account to add and it
          finishes by itself.
        </Text>
        <Text style={text}>2. Or open the link below on any device, sign in, and paste the code it shows.</Text>
        <Row>
          <Button
            theme={theme}
            label="Open sign-in page"
            primary
            disabled={!link}
            onPress={() => link && void openExternalUrl(link).catch((error: unknown) => toast.error(describe(error)))}
          />
          <Button
            theme={theme}
            label="Copy link"
            disabled={!link}
            onPress={() =>
              link &&
              void copyText(link)
                .then(() => toast.show("Link copied", { variant: "success" }))
                .catch(() => toast.error("Couldn't copy the link."))
            }
          />
        </Row>
        <Field theme={theme} value={code} onChange={setCode} placeholder="Paste code" onSubmit={() => void send()} label="Sign-in code" />
        {login.message ? <Text style={muted}>{login.message}</Text> : null}
        <Row end>
          <Button theme={theme} label="Cancel" onPress={close} />
          <Button theme={theme} label="Continue" primary busy={submitting} disabled={!code.trim()} onPress={() => void send()} />
        </Row>
      </View>
    );
  } else if (login.step === "done") {
    body = (
      <>
        <Text style={text}>Signed in. Its usage shows up after the next read.</Text>
        <Row end>
          <Button theme={theme} label="Done" primary onPress={onClose} />
        </Row>
      </>
    );
  } else {
    body = (
      <>
        <Text style={{ color: login.step === "failed" ? theme.colors.statusDanger : theme.colors.foregroundMuted }}>
          {login.message ?? (login.step === "canceled" ? "Sign-in was canceled." : "Sign-in failed.")}
        </Text>
        <Row end>
          <Button theme={theme} label="Close" onPress={close} />
          <Button theme={theme} label="Try again" primary onPress={() => void begin()} />
        </Row>
      </>
    );
  }

  return (
    <Modal
      title={accountId ? "Sign in again" : `Add ${PRODUCT_NAMES[product]} account`}
      icon={<ProductLogo product={product} theme={theme} size={18} />}
      open
      onOpenChange={(open) => (open ? undefined : close())}
    >
      <Modal.Content>{body}</Modal.Content>
    </Modal>
  );
}

// --------------------------------------------------------------------------- small dialogs

function RenameModal({ theme, account, onClose }: { theme: PluginTheme; account: AccountView; onClose(): void }) {
  const rename = useRpc(renameAccountRpc);
  const invalidate = useInvalidate();
  const toast = useToast();
  const [label, setLabel] = useState(account.label);
  const save = () =>
    void rename({ accountId: account.id, label })
      .then(() => {
        invalidate();
        onClose();
      })
      .catch((error: unknown) => toast.error(describe(error)));
  return (
    <Modal title="Rename account" open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Modal.Content>
        <Field theme={theme} value={label} onChange={setLabel} placeholder={account.email ?? "Name"} onSubmit={save} label="Name" />
        <Row end>
          <Button theme={theme} label="Cancel" onPress={onClose} />
          <Button theme={theme} label="Save" primary onPress={save} />
        </Row>
      </Modal.Content>
    </Modal>
  );
}

function RemoveModal({ theme, account, onClose }: { theme: PluginTheme; account: AccountView; onClose(): void }) {
  const remove = useRpc(removeAccountRpc);
  const invalidate = useInvalidate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    try {
      await remove({ accountId: account.id });
      invalidate();
      onClose();
    } catch (failure) {
      setError(describe(failure));
      setBusy(false);
    }
  };
  return (
    <Modal title="Remove account" open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Modal.Content>
        <Text style={{ color: theme.colors.foreground }}>
          Remove {account.label}? Its sign-in is deleted from this computer. It is not signed out on {PROVIDER[account.product]}'s side,
          so its other logins (other devices) keep working. Agents on it move to another {PRODUCT_NAMES[account.product]} account.
        </Text>
        {error ? <Text style={{ color: theme.colors.statusDanger }}>{error}</Text> : null}
        <Row end>
          <Button theme={theme} label="Cancel" onPress={onClose} />
          <Button theme={theme} label="Remove" danger busy={busy} onPress={() => void run()} />
        </Row>
      </Modal.Content>
    </Modal>
  );
}

// --------------------------------------------------------------------------- routing

function PromptModal({
  theme,
  initial,
  onSave,
  onClose,
}: {
  theme: PluginTheme;
  initial: string;
  onSave(prompt: string): void;
  onClose(): void;
}) {
  const [text, setText] = useState(initial);
  const trimmed = text.trim();
  return (
    <Modal title="Prompt sent after a switch" open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Modal.Content>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          Sent to an agent once it reopens on another account, so the interrupted turn keeps going.
        </Text>
        <TextInput
          value={text}
          onChangeText={setText}
          multiline
          maxLength={PROMPT_MAX}
          textAlignVertical="top"
          accessibilityLabel="Prompt sent after a switch"
          style={{
            minHeight: 160,
            color: theme.colors.foreground,
            backgroundColor: theme.colors.surface2,
            borderColor: theme.colors.border,
            borderWidth: 1,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 10,
            fontSize: 14,
          }}
        />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, textAlign: "right" }}>
          {text.length}/{PROMPT_MAX}
        </Text>
        <Row end>
          <Button theme={theme} label="Use the default" onPress={() => setText(DEFAULT_CONTINUE_PROMPT)} />
          <Button theme={theme} label="Cancel" onPress={onClose} />
          <Button theme={theme} label="Save" primary disabled={!trimmed} onPress={() => onSave(trimmed)} />
        </Row>
      </Modal.Content>
    </Modal>
  );
}

/** The longest prompt the routing settings accept. */
const PROMPT_MAX = 500;

function RoutingSection({ theme, canReopen }: { theme: PluginTheme; canReopen: boolean }) {
  const [editingPrompt, setEditingPrompt] = useState(false);
  const settings = useSettings(routingSettings);
  const values = settings.status === "ready" ? settings.values : null;
  const save = (patch: Partial<RoutingPreferences>) => {
    if (settings.status !== "ready") return;
    void settings.save({ ...settings.values, ...patch }, settings.revision);
  };
  type Flag = { [Key in keyof RoutingPreferences]: RoutingPreferences[Key] extends boolean ? Key : never }[keyof RoutingPreferences];
  const toggle = (key: Flag, label: string, hint: string, needsRouting = true) => (
    <SettingsSwitch
      label={label}
      hint={hint}
      value={values ? values[key] : false}
      disabled={!values || settings.saving || (needsRouting && !values.enabled)}
      onValueChange={(value) => save({ [key]: value })}
    />
  );
  return (
    <SettingsSection title="Routing">
      {settings.saveError ? <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text> : null}
      {toggle(
        "enabled",
        "Choose the account for each Claude and Codex session",
        "Opens each session on the agent's account, among its own provider's accounts. Sessions change account when they next open.",
        false,
      )}
      {toggle("autoSwitch", "Switch accounts at a usage limit", "Moves an agent to the account with the most room when its account runs out or signs out.")}
      {toggle("autoContinue", "Carry on after a switch", "Sends the prompt below so the interrupted turn keeps going.")}
      {values ? (
        <SettingsAction
          label="Prompt sent after a switch"
          hint={values.continuePrompt}
          actionLabel="Edit"
          disabled={!values.enabled || !values.autoContinue}
          onPress={() => setEditingPrompt(true)}
        />
      ) : null}
      {editingPrompt && values ? (
        <PromptModal
          theme={theme}
          initial={values.continuePrompt}
          onSave={(continuePrompt) => {
            save({ continuePrompt });
            setEditingPrompt(false);
          }}
          onClose={() => setEditingPrompt(false)}
        />
      ) : null}
      {toggle("balanceNewAgents", "Spread new agents", "New agents open on the account with the most room instead of the default.")}
      {toggle(
        "moveAgentsOnDefaultChange",
        "Move open agents with the default",
        "Off, open agents stay on the account they run on and the new default is for what comes next.",
      )}
      {toggle("showComposerPill", "Account button in the composer", "Shows accounts in every chat. With routing enabled, picking another provider opens a fork in a new tab.", false)}
      {values?.enabled && !canReopen ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
          Paseo's command-line tool wasn't found, so agents change account the next time their session starts rather than at once.
        </Text>
      ) : null}
    </SettingsSection>
  );
}

// --------------------------------------------------------------------------- page

type Dialog =
  | { kind: "sign-in"; product: Product; accountId?: string }
  | { kind: "rename"; account: AccountView }
  | { kind: "remove"; account: AccountView }
  | null;

/** Below this page width (phones, narrow panes) the page drops its side padding and shows one card per row. */
const NARROW_WIDTH = 900;
const SIDE_PADDING = 0.1;
const GAP = 16;
/** Paseo's default chat width, left-aligned with the accounts above. Plugins can't read the user's own setting. */
const SETTINGS_MAX_WIDTH = 820;

export function AccountsScreen({ theme, layout }: PluginSurfaceProps) {
  const [dialog, setDialog] = useState<Dialog>(null);
  const [pageWidth, setPageWidth] = useState<number | null>(null);
  const narrow = layout.compact || (pageWidth !== null && pageWidth < NARROW_WIDTH);
  const accounts = useAccounts(dialog?.kind === "sign-in");
  const data = accounts.data;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13 };
  const usage = useUsageRows();
  const display = useDisplaySettings();

  // The sidebar's rows are named "Claude (<email>)" and "Codex (<email>)"; a card's switches are that row's meters.
  function metersFor(account: AccountView): ReadonlyMap<string, { meter: Meter; shown: boolean }> | null {
    if (!usage.data || display.settings.status !== "ready" || !account.email) return null;
    const title = `${PRODUCT_NAMES[account.product]} (${account.email})`.toLowerCase();
    const row = usage.data.rows.find((entry) => entry.title.toLowerCase() === title);
    if (!row) return null;
    return new Map(row.meters.map((meter) => [meter.key.slice(row.key.length + 1), { meter, shown: isShown(meter, display.values) }]));
  }

  function toggleMeter(meter: Meter, shown: boolean) {
    const { settings } = display;
    if (settings.status !== "ready" || settings.saving) return;
    void settings.save(setShown(meter, shown, settings.values), settings.revision);
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      onLayout={(event) => setPageWidth(event.nativeEvent.layout.width)}
      contentContainerStyle={{
        paddingVertical: narrow ? 16 : 24,
        paddingHorizontal: narrow ? 16 : `${SIDE_PADDING * 100}%`,
        gap: GAP,
      }}
    >
      <View style={{ gap: 6 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "700" }}>Accounts</Text>
        <Text style={muted}>
          Claude and Codex subscriptions Load Balancer tracks, each provider in its own section. Claude usage comes from model
          responses, read by Load Balancer's Claude Code mod (or the beta proxy), else from a shared poll that reads at most one
          account every two minutes; Codex usage from a poll of ChatGPT, at most one account a minute.
        </Text>
      </View>
      {accounts.isLoading ? <Text style={muted}>Loading accounts…</Text> : null}
      {accounts.error ? <Text style={{ color: theme.colors.statusDanger }}>{describe(accounts.error)}</Text> : null}
      {PRODUCTS.map((product) => {
        const own = data?.accounts.filter((account) => account.product === product) ?? [];
        return (
          <View key={product} style={{ gap: 12 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <ProductLogo product={product} theme={theme} size={18} />
              <Text style={{ color: theme.colors.foreground, fontSize: 17, fontWeight: "700" }}>{PRODUCT_NAMES[product]}</Text>
              <View style={{ flexGrow: 1 }} />
              <Button theme={theme} label={`Add ${PRODUCT_NAMES[product]} account`} primary onPress={() => setDialog({ kind: "sign-in", product })} />
            </View>
            {data && own.length === 0 ? <Text style={muted}>No {PRODUCT_NAMES[product]} accounts yet.</Text> : null}
            <View style={{ flexDirection: narrow ? "column" : "row", flexWrap: "wrap", gap: GAP }}>
              {own.map((account) => (
                <AccountCard
                  key={account.id}
                  theme={theme}
                  account={account}
                  half={!narrow}
                  routing={data!.routing.enabled}
                  meters={metersFor(account)}
                  onToggleMeter={toggleMeter}
                  onSignIn={() => setDialog({ kind: "sign-in", product, accountId: account.id })}
                  onRename={() => setDialog({ kind: "rename", account })}
                  onRemove={() => setDialog({ kind: "remove", account })}
                />
              ))}
            </View>
          </View>
        );
      })}
      {display.settings.saveError ? (
        <Text style={{ color: theme.colors.statusDanger }}>{display.settings.saveError}</Text>
      ) : null}
      {data?.nextReadAt ? <Text style={muted}>Next usage read {formatReset(data.nextReadAt)?.replace("resets in", "in") ?? "soon"}.</Text> : null}
      <View style={{ width: "100%", maxWidth: SETTINGS_MAX_WIDTH, gap: GAP, marginTop: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "700" }}>Settings</Text>
        <RoutingSection theme={theme} canReopen={data?.routing.canReopen ?? true} />
        <BetaSettings theme={theme} />
      </View>

      {dialog?.kind === "sign-in" ? (
        <SignInModal
          theme={theme}
          accountId={dialog.accountId}
          product={dialog.product}
          logins={data?.logins ?? []}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === "rename" ? <RenameModal theme={theme} account={dialog.account} onClose={() => setDialog(null)} /> : null}
      {dialog?.kind === "remove" ? <RemoveModal theme={theme} account={dialog.account} onClose={() => setDialog(null)} /> : null}
    </ScrollView>
  );
}
