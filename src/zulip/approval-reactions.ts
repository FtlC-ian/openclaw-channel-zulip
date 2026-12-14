import { createLazyRuntimeSurface } from "openclaw/plugin-sdk/lazy-runtime";
import { durableBindings, bindingScope, type DurableRecord } from "./durable-bindings.js";
import { resolveZulipApprovers, zulipApprovalAuth } from "../approval-auth.js";
import type { OpenClawConfig, ReplyPayload } from "../sdk.js";
import { isZulipAccountConfigured, listZulipAccountIds, resolveZulipAccount } from "./accounts.js";
import { createApprovalReactionTargetStore, listApprovalReactionBindings, readApprovalBinding, settleApprovalReaction, type ApprovalBindingMetadata, type ApprovalDecision } from "./approval-sdk.js";
import { addZulipReaction, deleteZulipMessage, removeZulipReaction, editZulipMessage, fetchZulipUser, type ZulipClient, type ZulipEvent } from "./client.js";
import { resolveZulipReactionSpec } from "./status-reactions.js";

type Binding = ApprovalBindingMetadata & {
  approvers: string[];
  accountId: string; messageId: string; client: ZulipClient; sourceText: string;
  widgetMessageId?: string;
  durable?: DurableRecord;
  resolvingActor?: { id: string; name: string };
  seeding?: Promise<PromiseSettledResult<void>[]>;
  expiresAtMs: number; emojis: Map<string, ApprovalDecision>; resolving: boolean;
};
type Terminal = { outcome: string; actor?: string; elsewhere?: boolean; systemResolver?: boolean; humanResolver?: boolean };

const SYSTEM_RESOLVER_STATUSES: Readonly<Record<string, string>> = {
  "approval-scope-closed": "⚪ Cancelled: approval session ended before a decision",
  "permission-change": "⚪ Cancelled: permissions changed before a decision",
  "no-approval-route": "⚪ Closed: no approval route available",
  "storage-error": "⚪ Closed: approval storage unavailable",
  "worker-dispatch": "⚪ Cancelled: approval session is no longer active",
};

function renderSystemTerminal(entry: Binding, terminal: Terminal): string | undefined {
  const id = terminal.actor;
  const identity = id?.replace(/^(?:zulip:|user:|dm:)/iu, "").toLowerCase();
  const human = identity && (entry.approvers.includes(identity) || /^[^\s@]+@[^\s@]+$/u.test(identity));
  if (terminal.humanResolver || human || (!terminal.systemResolver && (!id || !Object.hasOwn(SYSTEM_RESOLVER_STATUSES, id)))) return undefined;
  return id && Object.hasOwn(SYSTEM_RESOLVER_STATUSES, id) ? SYSTEM_RESOLVER_STATUSES[id]
    : terminal.outcome === "expired" ? "⌛ Expired"
    : terminal.outcome === "cancelled" ? "⚪ Cancelled by the system"
    : `⚪ Closed by the system${id ? ` (${inertStatusValue(id)})` : ""}`;
}

function escapeStatusValue(value: string): string {
  return value.replace(/[\r\n\u0000-\u001f\u007f]/gu, " ").replace(/@/gu, "@\u200b").replace(/[\\`*_\[\]<>~]/gu, "\\$&");
}

// Render user-controlled names as a code span so Zulip never linkifies or mentions them.
function inertStatusValue(value: string): string | undefined {
  const text = value.replace(/[\r\n\u0000-\u001f\u007f]/gu, " ").replace(/`/gu, "\u02cb").trim();
  return text ? `\`${text}\`` : undefined;
}

function renderTerminal(entry: Binding, terminal: Terminal): string {
  const { outcome } = terminal;
  const systemStatus = renderSystemTerminal(entry, terminal);
  const status = systemStatus ?? (outcome === "expired" ? "⌛ Expired"
    : outcome === "cancelled" ? "🚫 Cancelled"
    : outcome === "expired or already resolved" ? "⌛ Expired or already resolved"
    : terminal.elsewhere && !terminal.actor ? `Resolved elsewhere: ${escapeStatusValue(outcome)}`
    : outcome === "allow-once" ? "✅ Approved (allow once)"
    : outcome === "allow-always" ? "✅ Approved (allow always)"
    : outcome === "deny" ? "❌ Denied" : "Resolved");
  const actorText = !systemStatus && terminal.actor && ["allow-once", "allow-always", "deny"].includes(outcome) ? inertStatusValue(terminal.actor) : undefined;
  const actor = actorText ? ` by ${actorText}` : "";
  // Retain only the command already displayed, never Gateway result metadata.
  const displayedCommand = entry.sourceText.match(/^(?:\*\*)?(?:Pending command|Command):(?:\*\*)?[ \t]*\n(?:[ \t]*\n)*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1[ \t]*(?:\n|$)/imu)?.[2]
    ?? entry.sourceText.match(/^(?:\*\*)?Command:(?:\*\*)?[ \t]*(\S[^\n]*)$/imu)?.[1];
  const command = displayedCommand?.replace(/^`(?!`)([\s\S]*?)(?<!`)`$/u, "$1");
  const fence = "`".repeat(Math.max(3, ...[...(command ?? "").matchAll(/`+/gu)].map(([run]) => run.length + 1)));
  return `${status}${actor}\n\nID: ${escapeStatusValue(entry.approvalId)}${command ? `\nCommand:\n${fence}\n${command}\n${fence}` : ""}`;
}
export const TARGET_TTL_MS = 24 * 60 * 60 * 1000;
const loadResolver = createLazyRuntimeSurface(
  () => import("openclaw/plugin-sdk/approval-gateway-runtime"),
  (runtime) => runtime.resolveApprovalOverGateway,
);

// Strip identity-qualified leading mentions only, never mutable display names.
export function stripLeadingZulipApprovalBotMention(text: string, bot: { userId?: string; email?: string }): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^@_?\*\*([^*\n]+)\*\*\s+/u);
  if (!match) return trimmed;
  const identity = match[1].split("|").at(-1)!;
  if (identity !== bot.userId && (!bot.email || identity.toLowerCase() !== bot.email.toLowerCase())) return trimmed;
  return trimmed.slice(match[0].length);
}

const warnedObserverScopes = new Set<string>();

type ApprovalObserverParams = { cfg: OpenClawConfig; getConfig?: () => OpenClawConfig; accountId: string; zulipClient?: ZulipClient; abortSignal?: AbortSignal; onRestored?: () => void; onUnavailable?: () => void; onWarning?: (message: string) => void; onError: (error: unknown) => void };

export async function startZulipApprovalObserver(params: ApprovalObserverParams): Promise<(() => void) & { restorationReady: Promise<boolean> }> {
  let active: { controller: AbortController; stop?: () => void } | undefined;
  let approversKey: string | undefined;
  let retryAt = 0;
  let retryDelayMs = 1000;
  let stopped = params.abortSignal?.aborted ?? false;
  const reportError = (error: unknown) => {
    const scope = String(error).match(/missing scope: (operator\.[\w.]+)/u)?.[1];
    if (!scope) { params.onError(error); return; }
    if (warnedObserverScopes.has(scope)) return;
    warnedObserverScopes.add(scope);
    params.onWarning?.(`zulip: approval terminal observer unavailable: missing scope: ${scope}. Ask the Gateway operator to check the failing RPC in the Gateway request log, repair plugin/host compatibility, then restart the Zulip channel (see docs/APPROVAL_REACTIONS.md). Held approval controls remain pending for up to 24 hours; no admin scope is requested.`);
  };
  const reconcile = async () => {
    if (stopped) return;
    const cfg = params.getConfig?.() ?? params.cfg;
    const approvers = resolveZulipApprovers(cfg, params.accountId);
    const key = JSON.stringify([...approvers].sort());
    if (key !== approversKey) {
      approversKey = key;
      retryAt = 0;
      retryDelayMs = 1000;
      active?.controller.abort();
      active?.stop?.();
      active = undefined;
      params.onUnavailable?.();
    }
    if (!approvers.length || active || Date.now() < retryAt) return;
    const current = { controller: new AbortController(), stop: undefined as (() => void) | undefined };
    active = current;
    const retry = () => {
      if (active !== current || current.controller.signal.aborted) return;
      current.controller.abort();
      current.stop?.();
      active = undefined;
      retryAt = Date.now() + retryDelayMs;
      retryDelayMs = Math.min(60_000, retryDelayMs * 2);
      params.onUnavailable?.();
    };
    try {
      const observer = await connectZulipApprovalObserver({ ...params, cfg, abortSignal: current.controller.signal,
        onError: reportError,
        onReconnectPaused: retry,
        onRestored: () => {
          if (current.controller.signal.aborted) return;
          retryDelayMs = 1000;
          retryAt = 0;
          params.onRestored?.();
        },
      });
      current.stop = observer;
      if (current.controller.signal.aborted) observer();
      return observer;
    } catch (error) { if (!current.controller.signal.aborted) { retry(); reportError(error); } }
  };
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    active?.controller.abort();
    active?.stop?.();
    params.abortSignal?.removeEventListener("abort", stop);
  };
  const timer = setInterval(() => { void reconcile().catch(reportError); }, 1000);
  timer.unref?.();
  params.abortSignal?.addEventListener("abort", stop, { once: true });
  try {
    const initial = await reconcile();
    if (stopped) stop();
    return Object.assign(stop, { restorationReady: initial?.restorationReady ?? Promise.resolve(false) });
  } catch (error) { stop(); throw error; }
}

async function connectZulipApprovalObserver(params: ApprovalObserverParams & { onReconnectPaused: () => void }): Promise<(() => void) & { restorationReady: Promise<boolean> }> {
  if (params.abortSignal?.aborted) return Object.assign(() => {}, { restorationReady: Promise.resolve(false) });
  if (!resolveZulipApprovers(params.cfg, params.accountId).length) return Object.assign(() => {}, { restorationReady: Promise.resolve(false) });
  const { createOperatorApprovalsGatewayClient, startGatewayClientWhenEventLoopReady } = await import("openclaw/plugin-sdk/gateway-runtime");
  let settle!: (ready: boolean) => void;
  const restorationReady = new Promise<boolean>(resolve => { settle = resolve; });
  const timer = setTimeout(() => settle(false), 10_000);
  const cancel = () => settle(false);
  params.abortSignal?.addEventListener("abort", cancel, { once: true });
  void restorationReady.then(() => { clearTimeout(timer); params.abortSignal?.removeEventListener("abort", cancel); });
  let restoration: AbortController | undefined;
  const unavailable = () => {
    restoration?.abort();
    settle(false);
    if (!params.abortSignal?.aborted) params.onUnavailable?.();
  };
  const client = await createOperatorApprovalsGatewayClient({
    config: params.cfg, clientDisplayName: "Zulip approval terminal observer",
    onEvent: (event) => { if (!params.abortSignal?.aborted) void zulipApprovalReactions.observeTerminal(params.accountId, event).catch(params.onError); },
    onConnectError: (error) => { unavailable(); if (!params.abortSignal?.aborted) params.onError(error); },
    onClose: unavailable,
    onReconnectPaused: () => { unavailable(); if (!params.abortSignal?.aborted) params.onReconnectPaused(); },
    onHelloOk: () => {
      if (params.abortSignal?.aborted) return;
      restoration?.abort();
      restoration = new AbortController();
      const signal = AbortSignal.any([restoration.signal, ...(params.abortSignal ? [params.abortSignal] : [])]);
      const restored = () => { if (signal.aborted) return; settle(true); params.onRestored?.(); };
      if (params.zulipClient) void zulipApprovalReactions.restore({ ...params, abortSignal: signal, client: params.zulipClient, request: (method) => client.request(method, {}) })
        .then(result => { if (result === false) settle(false); else restored(); }, error => {
          if (signal.aborted) return;
          unavailable();
          params.onError(error);
          params.onReconnectPaused();
        });
      else restored();
    },
  }).catch(error => { settle(false); throw error; });
  let stopped = false;
  const stop = () => { if (stopped) return; stopped = true; restoration?.abort(); settle(false); client.stop(); params.abortSignal?.removeEventListener("abort", stop); };
  params.abortSignal?.addEventListener("abort", stop, { once: true });
  try {
    if (params.abortSignal?.aborted) stop();
    else await startGatewayClientWhenEventLoopReady(client, { signal: params.abortSignal });
  } catch (error) { stop(); throw error; }
  return Object.assign(stop, { restorationReady });
}

export function resolveZulipApprovalReactionControls(
  allowedDecisions: readonly ApprovalDecision[],
  config?: { approve?: string; deny?: string },
) {
  const allowed = new Set(listApprovalReactionBindings({ allowedDecisions }).map((binding: { decision: ApprovalDecision }) => binding.decision));
  const controls = [
    { emoji: config?.approve ?? "✅", decision: "allow-once" as const, label: "Allow once" },
    { emoji: config?.deny ?? "❌", decision: "deny" as const, label: "Deny" },
  ].filter(({ decision }) => allowed.has(decision))
    .map((control) => ({ ...control, spec: resolveZulipReactionSpec(control.emoji) }));
  return new Set(controls.map(({ spec }) => spec.emojiName)).size === controls.length ? controls : [];
}

export class ZulipApprovalReactions {
  private readonly bindings = new Map<string, Binding>();
  private readonly accountGenerations = new Map<string, number>();
  private readonly terminals = new Map<string, Terminal & { expiresAtMs: number }>();
  private readonly targets;
  constructor(private readonly maxEntries = 1000) {
    this.targets = createApprovalReactionTargetStore({
      namespace: "zulip.approval-reactions", maxEntries, defaultTtlMs: TARGET_TTL_MS,
    }) as {
      register: (key: string, target: Binding) => Promise<void>;
      lookup: (key: string) => Promise<Binding | null>;
      delete: (key: string) => Promise<void>;
    };
  }
  private key(accountId: string, id: string): string { return JSON.stringify([accountId, id]); }
  async isPrompt(accountId: string, messageId: string, client: ZulipClient): Promise<boolean> {
    if (await this.targets.lookup(this.key(accountId, messageId))) return true;
    if ([...this.bindings.values()].some(binding => binding.accountId === accountId && binding.widgetMessageId === messageId)) return true;
    return (await durableBindings.records(accountId, client)).some(({ record }) =>
      record.kind === "approval" && (record.messageId === messageId || record.companionId === messageId));
  }
  private prune(): void {
    const now = Date.now();
    for (const [key, terminal] of this.terminals) if (terminal.expiresAtMs <= now) this.terminals.delete(key);
    for (const [key, binding] of this.bindings) if (binding.expiresAtMs <= now) {
      this.bindings.delete(key);
      void this.targets.delete(key);
    }
  }
  private retire(accountId: string, id: string): Binding[] {
    const entries = [...this.bindings.entries()].filter(([, binding]) => binding.accountId === accountId && binding.approvalId === id);
    for (const [key] of entries) { this.bindings.delete(key); void this.targets.delete(key); }
    return entries.map(([, binding]) => binding);
  }
  clearAccount(accountId: string): void {
    this.accountGenerations.set(accountId, (this.accountGenerations.get(accountId) ?? 0) + 1);
    for (const key of this.terminals.keys()) if (JSON.parse(key)[0] === accountId) this.terminals.delete(key);
    for (const [key, binding] of this.bindings) if (binding.accountId === accountId) {
      this.bindings.delete(key); void this.targets.delete(key);
    }
  }
  async register(params: { cfg: OpenClawConfig; accountId: string; messageId: string; widgetMessageId?: string; client: ZulipClient; sourceText: string; payload: Pick<ReplyPayload, "channelData" | "presentation"> }): Promise<void> {
    this.prune();
    const metadata = readApprovalBinding({ payload: params.payload });
    if (!metadata || !params.messageId || params.messageId === "unknown" || resolveZulipApprovers(params.cfg, params.accountId).length === 0) return;
    const key = this.key(params.accountId, params.messageId);
    if (this.bindings.has(key) || this.bindings.size >= this.maxEntries) return;
    const config = resolveZulipAccount({ cfg: params.cfg, accountId: params.accountId }).config.approvalReactions;
    const specs = resolveZulipApprovalReactionControls(metadata.allowedDecisions, config);
    const binding: Binding = { ...metadata, approvers: resolveZulipApprovers(params.cfg, params.accountId), accountId: params.accountId, messageId: params.messageId, widgetMessageId: params.widgetMessageId, client: params.client, sourceText: params.sourceText, expiresAtMs: Date.now() + TARGET_TTL_MS, resolving: false, emojis: new Map(specs.map(({ spec, decision }) => [spec.emojiName, decision])) };
    this.bindings.set(key, binding);
    binding.durable = await durableBindings.claim(`approval:${key}`, { kind: "approval", accountId: binding.accountId, scope: bindingScope(binding.client), messageId: binding.messageId, companionId: binding.widgetMessageId, id: binding.approvalId, approvalKind: binding.approvalKind, decisions: binding.allowedDecisions, emojis: [...binding.emojis], expiresAt: binding.expiresAtMs });
    await this.targets.register(key, binding);
    const terminal = this.terminals.get(JSON.stringify([params.accountId, metadata.approvalKind, metadata.approvalId]));
    if (terminal) {
      await this.finish(this.retire(params.accountId, metadata.approvalId), terminal);
      return;
    }
    binding.seeding = Promise.allSettled(specs.map(({ spec }) => addZulipReaction(params.client, { messageId: params.messageId, ...spec })));
    await binding.seeding;
  }
  async restore(params: { cfg: OpenClawConfig; accountId: string; client: ZulipClient; abortSignal?: AbortSignal; onWarning?: (message: string) => void; request: (method: string) => Promise<unknown> }): Promise<void | false> {
    const generation = this.accountGenerations.get(params.accountId) ?? 0;
    const isCurrent = () => !params.abortSignal?.aborted && (this.accountGenerations.get(params.accountId) ?? 0) === generation;
    if (!isCurrent()) return false;
    const stored = await durableBindings.records(params.accountId, params.client);
    if (!isCurrent()) return false;
    const unsupported = new Map<string, number>();
    for (const { record } of stored) {
      const persistedKind: unknown = record.approvalKind;
      if (record.kind !== "approval" || persistedKind === "exec" || persistedKind === "plugin") continue;
      const kind = typeof persistedKind === "string" ? persistedKind.replace(/[^a-z0-9-]/giu, "?").slice(0, 32) || "<invalid>" : "<missing>";
      const label = unsupported.has(kind) || unsupported.size < 8 ? kind : "<other>";
      unsupported.set(label, (unsupported.get(label) ?? 0) + 1);
    }
    if (unsupported.size) params.onWarning?.(`zulip: preserved unsupported approval records by kind: ${JSON.stringify(Object.fromEntries(unsupported))}`);
    const records = stored.filter(({ record }) =>
      record.kind === "approval" && (record.approvalKind === "exec" || record.approvalKind === "plugin"));
    const existing = [...this.bindings.entries()].filter(([, binding]) => binding.accountId === params.accountId);
    const existingKeys = new Set(existing.map(([key]) => key));
    if (!records.length && !existing.length) return;
    const pending = new Map<string, Set<string>>();
    for (const kind of new Set([...records.map(({ record }) => record.approvalKind!), ...existing.map(([, binding]) => binding.approvalKind)])) {
      const list = await params.request(`${kind}.approval.list`);
      if (!isCurrent()) return false;
      if (!Array.isArray(list) || list.some(entry => !entry || typeof entry.id !== "string" || !entry.id.trim())) throw new Error("Invalid public approval replay list");
      // The in-process Gateway owns approval state, so a well-formed [] is authoritative.
      pending.set(kind, new Set(list.map(entry => entry.id)));
    }
    for (const [key, binding] of existing) {
      if (!isCurrent()) return false;
      if (this.bindings.get(key) !== binding) continue;
      if (binding.expiresAtMs <= Date.now() || !pending.get(binding.approvalKind)?.has(binding.approvalId)) {
        await this.finish(this.retire(binding.accountId, binding.approvalId), { outcome: binding.expiresAtMs <= Date.now() ? "expired" : "expired or already resolved" }, params.abortSignal, isCurrent);
        if (!isCurrent()) return false;
      }
    }
    for (const { key, record } of records) {
      if (!isCurrent()) return false;
      if (!record.id || !record.approvalKind || !record.decisions || !record.emojis) continue;
      const bindingKey = this.key(params.accountId, record.messageId);
      if (existingKeys.has(bindingKey) || this.bindings.has(bindingKey)) continue;
      const claimed = await durableBindings.claim(key, record, undefined, isCurrent);
      if (!isCurrent()) return false;
      if (!claimed) continue;
      const binding: Binding = { approvers: resolveZulipApprovers(params.cfg, params.accountId), approvalId: record.id, approvalKind: record.approvalKind, allowedDecisions: record.decisions as ApprovalDecision[], accountId: params.accountId, messageId: record.messageId, widgetMessageId: record.companionId, client: params.client, sourceText: "", expiresAtMs: record.expiresAt, emojis: new Map(record.emojis as [string, ApprovalDecision][]), resolving: false, durable: claimed };
      if (record.expiresAt <= Date.now() || !pending.get(record.approvalKind)?.has(record.id)) {
        // Pending lists deliberately do not expose resolved command content.
        await this.finish([binding], { outcome: record.expiresAt <= Date.now() ? "expired" : "expired or already resolved" }, params.abortSignal, isCurrent);
        if (!isCurrent()) return false;
        continue;
      }
      this.bindings.set(bindingKey, binding); await this.targets.register(bindingKey, binding);
      if (!isCurrent()) return false;
    }
  }
  async react(params: { abortSignal?: AbortSignal; getConfig?: () => OpenClawConfig; cfg: OpenClawConfig; accountId: string; botUserId: string; event: ZulipEvent; client: ZulipClient }): Promise<void> {
    this.prune();
    const { event } = params;
    if (event.type !== "reaction" || event.op !== "add" || !event.user_id || String(event.user_id) === params.botUserId || event.reaction_type !== "unicode_emoji" && event.reaction_type !== "realm_emoji") return;
    const binding = await this.targets.lookup(this.key(params.accountId, String(event.message_id)));
    const decision = binding?.emojis.get(event.emoji_name ?? "");
    if (!binding || !decision || binding.resolving) return;
    const user = await fetchZulipUser(params.client, String(event.user_id));
    if (params.abortSignal?.aborted || !user.email || user.is_bot || user.is_active === false) return;
    await this.decide({ ...params, cfg: params.getConfig?.() ?? params.cfg, binding, senderId: user.email, senderName: user.full_name ?? undefined, decision });
  }
  private matchCommand(params: { accountId: string; text: string; botUserId?: string; botEmail?: string }) {
    const match = stripLeadingZulipApprovalBotMention(params.text, { userId: params.botUserId, email: params.botEmail }).match(/^\/approve\s+(\S+)\s+(allow-once|allow-always|deny)$/u);
    if (!match) return;
    const binding = [...this.bindings.values()].find(value => value.accountId === params.accountId && value.approvalId === match[1] && value.expiresAtMs > Date.now());
    return binding ? { binding, decision: match[2] as ApprovalDecision } : undefined;
  }
  recognizesCommand(params: { accountId: string; text: string; botUserId?: string; botEmail?: string }): boolean {
    return Boolean(this.matchCommand(params));
  }
  async replayUnboundCommand(params: { cfg: OpenClawConfig; getConfig?: () => OpenClawConfig; accountId: string; senderId: string; text: string; abortSignal?: AbortSignal; log: (message: string) => void }): Promise<void> {
    const match = params.text.match(/^\/approve\s+(\S+)\s+(allow-once|allow-always|deny)$/u);
    if (!match) return;
    // Like core commands-approve, try the authorized owner kinds by full ID.
    // A missing local prompt is not evidence that the Gateway approval is gone.
    for (const approvalKind of ["exec", "plugin"] as const) {
      if (params.abortSignal?.aborted) throw new Error("Approval replay aborted");
      const status = await settleApprovalReaction({
        request: { cfg: params.cfg, channel: "zulip", accountId: params.accountId, senderId: params.senderId, approvalId: match[1], approvalKind, decision: match[2] as ApprovalDecision },
        approvers: resolveZulipApprovers(params.cfg, params.accountId),
        authorizeActorAction: zulipApprovalAuth.authorizeActorAction,
        loadResolver: async () => {
          const resolve = await loadResolver();
          return async request => {
            const cfg = params.getConfig?.() ?? params.cfg;
            const account = resolveZulipAccount({ cfg, accountId: params.accountId });
            if (params.abortSignal?.aborted || !listZulipAccountIds(cfg).includes(params.accountId) || !account.enabled || !isZulipAccountConfigured(account) || !zulipApprovalAuth.authorizeActorAction({ ...request, cfg, action: "approve" }).authorized) throw new Error("Approval replay authorization changed before settlement");
            return resolve({ ...request, cfg });
          };
        }, clearTarget: () => {}, onResolved: () => {},
      });
      if (status === "resolved") return;
    }
    params.log(`zulip: replayed approval control ${match[1]} has no pending authorized approval; recognized no-op`);
  }
  async command(params: { abortSignal?: AbortSignal; getConfig?: () => OpenClawConfig; cfg: OpenClawConfig; accountId: string; senderId: string; senderName?: string; text: string; botUserId?: string; botEmail?: string }): Promise<boolean> {
    this.prune();
    const match = this.matchCommand(params);
    if (!match) return false;
    if (params.abortSignal?.aborted) return true;
    await this.decide({ ...params, cfg: params.getConfig?.() ?? params.cfg, ...match });
    return true;
  }
  async observeTerminal(accountId: string, event: { event: string; payload?: unknown }): Promise<void> {
    this.prune();
    const kind = event.event === "exec.approval.resolved" ? "exec" : event.event === "plugin.approval.resolved" ? "plugin" : undefined;
    const payload = event.payload as { id?: unknown; decision?: unknown; terminalStatus?: unknown; resolvedBy?: unknown } | undefined;
    if (!kind || typeof payload?.id !== "string") return;
    const outcome = payload.terminalStatus === "expired" || payload.terminalStatus === "cancelled" ? payload.terminalStatus : payload.decision;
    if (outcome !== "expired" && outcome !== "cancelled" && outcome !== "allow-once" && outcome !== "allow-always" && outcome !== "deny") return;
    const key = JSON.stringify([accountId, kind, payload.id]);
    if (this.terminals.has(key)) return;
    const actorId = typeof payload.resolvedBy === "string" ? payload.resolvedBy.trim() || undefined : undefined;
    const knownActor = [...this.bindings.values()].find((entry) => entry.accountId === accountId && entry.approvalId === payload.id && entry.approvalKind === kind && entry.resolvingActor?.id === actorId)?.resolvingActor;
    const terminal: Terminal = { outcome, actor: knownActor?.name || actorId, humanResolver: Boolean(knownActor), elsewhere: true };
    this.terminals.set(key, { ...terminal, expiresAtMs: Date.now() + TARGET_TTL_MS });
    while (this.terminals.size > this.maxEntries) this.terminals.delete(this.terminals.keys().next().value!);
    if (![...this.bindings.values()].some((entry) => entry.accountId === accountId && entry.approvalId === payload.id && entry.approvalKind === kind)) return;
    await this.finish(this.retire(accountId, payload.id), terminal);
  }
  private async finish(entries: Binding[], terminal: Terminal, abortSignal?: AbortSignal, isCurrent = () => !abortSignal?.aborted): Promise<void> {
    if (!isCurrent()) return;
    const current = await Promise.all(entries.map(async entry => !entry.durable || await durableBindings.current(`approval:${this.key(entry.accountId, entry.messageId)}`, entry.durable)));
    if (!isCurrent()) return;
    entries = entries.filter((_, index) => current[index]);
    // Zulip widgets are immutable. Edit the prompt, delete its companion zform,
    // and remove bot-seeded reactions independently even if an API call fails.
    await Promise.all(entries.map((entry) => entry.seeding));
    if (!isCurrent()) return;
    const operations = entries.flatMap((entry) => [
      editZulipMessage(entry.client, { messageId: entry.messageId, content: renderTerminal(entry, terminal) }),
      ...(entry.widgetMessageId ? [deleteZulipMessage(entry.client, { messageId: entry.widgetMessageId })] : []),
      ...[...entry.emojis.keys()].map((emojiName) => removeZulipReaction(entry.client, { messageId: entry.messageId, emojiName })),
    ]);
    const results = await Promise.allSettled(operations);
    if (!isCurrent()) return;
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    await Promise.all(entries.map(entry => entry.durable ? durableBindings.remove(`approval:${this.key(entry.accountId, entry.messageId)}`, entry.durable, isCurrent) : Promise.resolve()));
  }
  private canSettle(params: { cfg: OpenClawConfig; accountId: string; senderId: string; binding: Binding; abortSignal?: AbortSignal }): boolean {
    const { binding, cfg, accountId } = params;
    const account = resolveZulipAccount({ cfg, accountId });
    return !params.abortSignal?.aborted
      && this.bindings.get(this.key(binding.accountId, binding.messageId)) === binding
      && binding.expiresAtMs > Date.now()
      && listZulipAccountIds(cfg).includes(accountId)
      && account.enabled
      && isZulipAccountConfigured(account)
      && resolveZulipApprovers(cfg, accountId).length > 0
      && zulipApprovalAuth.authorizeActorAction({ cfg, accountId, senderId: params.senderId, approvalKind: binding.approvalKind, action: "approve" }).authorized;
  }
  private async decide(params: { abortSignal?: AbortSignal; getConfig?: () => OpenClawConfig; cfg: OpenClawConfig; accountId: string; senderId: string; senderName?: string; binding: Binding; decision: ApprovalDecision }): Promise<void> {
    const { binding } = params;
    if (binding.resolving || !binding.allowedDecisions.includes(params.decision) || !this.canSettle(params)) return;
    const siblings = [...this.bindings.values()].filter((entry) => entry.accountId === binding.accountId && entry.approvalId === binding.approvalId);
    if (siblings.some((entry) => entry.resolving)) return;
    for (const entry of siblings) {
      entry.resolving = true;
      entry.resolvingActor = { id: params.senderId, name: params.senderName?.trim() || params.senderId };
    }
    try {
      let terminal: Terminal = { outcome: "resolved" };
      let retired: Binding[] = [];
      const status = await settleApprovalReaction({
        request: { cfg: params.cfg, channel: "zulip", accountId: params.accountId, senderId: params.senderId, approvalId: binding.approvalId, approvalKind: binding.approvalKind, decision: params.decision },
        approvers: resolveZulipApprovers(params.cfg, params.accountId),
        authorizeActorAction: zulipApprovalAuth.authorizeActorAction,
        loadResolver: async () => {
          const resolve = await loadResolver();
          return async (request) => {
            if (binding.durable && !await durableBindings.current(`approval:${this.key(binding.accountId, binding.messageId)}`, binding.durable)) throw new Error("Stale Zulip approval generation");
            const cfg = params.getConfig?.() ?? params.cfg;
            if (!this.canSettle({ ...params, cfg })) {
              throw new Error("Zulip approval authorization changed before settlement");
            }
            return resolve({ ...request, cfg });
          };
        },
        clearTarget: () => { retired = this.retire(binding.accountId, binding.approvalId); },
        onResolved: (result) => {
          const resolver = result.approval.resolver;
          terminal = {
            outcome: result.approval.status === "expired" || result.approval.status === "cancelled" ? result.approval.status : result.approval.decision,
            actor: result.applied ? params.senderName?.trim() || params.senderId : resolver?.kind === "channel" || resolver?.kind === "system" ? resolver.id ?? undefined : undefined,
            systemResolver: !result.applied && resolver?.kind === "system",
            humanResolver: result.applied,
            elsewhere: !result.applied,
          };
        },
      });
      if (status !== "denied") {
        if (status === "not-found") terminal = { outcome: "expired or already resolved" };
        await this.finish(retired, terminal);
      }
    } finally {
      for (const entry of siblings) {
        entry.resolving = false;
        entry.resolvingActor = undefined;
      }
    }
  }
}
export const zulipApprovalReactions = new ZulipApprovalReactions();
