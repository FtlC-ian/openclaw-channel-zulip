import { startZulipApprovalObserver, stripLeadingZulipApprovalBotMention, TARGET_TTL_MS, zulipApprovalReactions } from "./approval-reactions.js";
import { resolveZulipApprovers } from "../approval-auth.js";
import { resolveZulipDirectConversation } from "./direct-message.js";
import { zulipProgressCards } from "./progress-card.js";
import { fetchTopicHistory, resolveTopicHistoryConfig, shouldFetchTopicHistory } from "./topic-history.js";
import { startDurableBindings, durableBindings, bindingScope, type DurableRecord } from "./durable-bindings.js";
import { ZulipConnection } from "./connection.js";
import { buildReactionContinuation, claimReactionTrigger, finishReactionTriggerAdmission } from "./reaction-triggers.js";
import { ZulipTopicEngagement } from "./engagement.js";
import { hasAtomicMutations, openCompatibleKeyedStore } from "./keyed-store.js";
import { openZulipQueueCheckpoint } from "./queue-checkpoint.js";
import { fingerprintZulipQueueRegistration } from "./client.js";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  ChannelAccountSnapshot,
  OpenClawConfig,
  OpenClawPluginApi,
  ReplyPayload,
  RuntimeEnv,
} from "../sdk.js";
import { createChannelPairingController } from "../sdk.js";
import { normalizeZulipAllowList as normalizeAllowList } from "../policy-config.js";
import { resolveControlCommandGate } from "openclaw/plugin-sdk/command-auth-native";
import {
  createStatusReactionController,
  DEFAULT_TIMING,
  logTypingFailure,
} from "openclaw/plugin-sdk/channel-feedback";
import { formatInboundEnvelope, logInboundDrop } from "openclaw/plugin-sdk/channel-inbound";
import { mergeDmAllowFromSources, resolveGroupAllowFromSources } from "openclaw/plugin-sdk/allow-from";
import { readChannelIngressStoreAllowFromForDmPolicy } from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  createChannelProgressDraftCompositor,
  createTypingCallbacks,
  resolveChannelPreviewStreamMode,
  resolveChannelStreamingPreviewCommandText,
  resolveChannelStreamingProgressNarration,
} from "openclaw/plugin-sdk/channel-outbound";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { getZulipRuntime } from "../runtime.js";
import { listZulipAccountIds, resolveZulipAccount, resolveZulipRuntimeAccount } from "./accounts.js";
import {
  createZulipClient,
  classifyZulipError,
  fetchZulipMe,
  fetchZulipStream,
  fetchZulipSubscriptions,
  normalizeZulipBaseUrl,
  registerZulipQueue,
  zulipEditLimit,
  setZulipEditLimit,
  getZulipEditLimit,
  getZulipEventsWithRetry,
  deleteZulipQueue,
  addZulipReaction,
  removeZulipReaction,
  editZulipMessage,
  deleteZulipMessage,
  createZulipReadBatcher,
  type ZulipMessage,
  type ZulipStream,
  type ZulipSubscription,
} from "./client.js";
import {
  createDedupeCache,
  formatInboundFromLabel,
} from "./monitor-helpers.js";
import {
  createZulipDurableInboundMessageId,
  createZulipDurableInboundReceiveJournal,
  deserializeZulipDurableInboundMessage,
  serializeZulipDurableInboundMessage,
  type ZulipDurableInboundMetadata,
  type ZulipDurableInboundPayload,
} from "./durable-receive.js";
import {
  buildZulipDirectSessionKey,
  buildZulipStreamConversation,
  buildZulipStreamSessionKey,
} from "../session-conversation.js";
import { sendMessageZulip } from "./send.js";
import {
  runWithZulipQuestionDeliveryContext,
  zulipQuestionZformStore,
  type ZulipQuestionConversation,
} from "./question-zform.js";
import { downloadZulipUpload, extractZulipUploadUrls, sanitizeUploadFilename } from "./uploads.js";
import {
  createZulipStatusReactionAdapter,
  resolveZulipReactionSpec,
  resolveZulipStatusReactionConfig,
} from "./status-reactions.js";
import {
  recordZulipSubagentDiagnostic,
  registerZulipSubagentReactionContext,
} from "./subagent-reactions.js";
import {
  isZulipTopicAllowed,
  resolveZulipInboundStreamPolicy,
  zulipStreamOverridesExpandLegacySelection,
  type ResolvedZulipInboundStreamPolicy,
} from "./stream-policy.js";

export type MonitorZulipOpts = {
  apiKey?: string;
  email?: string;
  baseUrl?: string;
  accountId?: string;
  config?: OpenClawConfig;
  runtime?: RuntimeEnv;
  abortSignal?: AbortSignal;
  getConfig?: () => OpenClawConfig;
  statusSink?: (patch: Partial<ChannelAccountSnapshot>) => void;
};

const RECENT_MESSAGE_TTL_MS = 5 * 60_000;
let accountCapacityWarningLogged = false;
const RECENT_MESSAGE_MAX = 2000;
const DEFAULT_ONCHAR_PREFIXES = [">", "!"];
const PLACEHOLDER_DELETE_MAX_ATTEMPTS = 3;
const PLACEHOLDER_DELETE_RETRY_MS = 50;
const PROGRESS_MUTATION_MIN_INTERVAL_MS = 1_000;
const DEFAULT_ZULIP_PROGRESS_DRAFT_MAX_LINES = 4;
const PROGRESS_DELETE_MAX_ATTEMPTS = 3;
const PROGRESS_DELETE_RETRY_BASE_MS = 100;
const PROGRESS_DELETE_RETRY_MAX_DELAY_MS = 1_000;
// Final-reply cleanup must not block on an unbounded server retry window.
const PROGRESS_DELETE_RETRY_TOTAL_MAX_DELAY_MS = 2_000;
const PROGRESS_RETRY_MAX_DELAY_MS = 120_000;

const recentInboundMessages = createDedupeCache({
  ttlMs: RECENT_MESSAGE_TTL_MS,
  maxSize: RECENT_MESSAGE_MAX,
});

type ProgressOperationError = Error & {
  status?: number;
  retryAfterMs?: number;
};

function getProgressOperationError(err: unknown): ProgressOperationError | undefined {
  return err instanceof Error ? err as ProgressOperationError : undefined;
}

function isRetryableProgressOperationError(err: unknown): boolean {
  const operationError = getProgressOperationError(err);
  const status = operationError?.status;
  if (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    (status !== undefined && status >= 500) ||
    operationError?.retryAfterMs !== undefined
  ) {
    return true;
  }
  return operationError?.name === "TypeError" || /(?:network|socket|timed? out|fetch failed)/iu.test(
    operationError?.message ?? "",
  );
}

function resolveProgressRetryDelayMs(err: unknown, retryAttempt: number): number {
  const retryAfterMs = getProgressOperationError(err)?.retryAfterMs;
  if (retryAfterMs !== undefined && retryAfterMs >= 0) {
    return Math.min(PROGRESS_RETRY_MAX_DELAY_MS, Math.max(PROGRESS_MUTATION_MIN_INTERVAL_MS, retryAfterMs));
  }
  return Math.min(
    PROGRESS_RETRY_MAX_DELAY_MS,
    PROGRESS_MUTATION_MIN_INTERVAL_MS * 2 ** Math.min(retryAttempt, 6),
  );
}

function resolveProgressDeleteRetryDelayMs(retryAttempt: number): number {
  return Math.min(
    PROGRESS_DELETE_RETRY_MAX_DELAY_MS,
    PROGRESS_DELETE_RETRY_BASE_MS * 2 ** retryAttempt,
  );
}

function resolveBoundedProgressDeleteRetryDelayMs(
  err: unknown,
  retryAttempt: number,
  elapsedRetryDelayMs: number,
): number {
  const remainingDelayMs = PROGRESS_DELETE_RETRY_TOTAL_MAX_DELAY_MS - elapsedRetryDelayMs;
  if (remainingDelayMs <= 0) {
    return 0;
  }
  const retryAfterMs = getProgressOperationError(err)?.retryAfterMs;
  const requestedDelayMs =
    retryAfterMs !== undefined && retryAfterMs >= 0
      ? retryAfterMs
      : resolveProgressDeleteRetryDelayMs(retryAttempt);
  return Math.min(remainingDelayMs, requestedDelayMs);
}

const isRetryableProgressEditError = isRetryableProgressOperationError;

function delayProgressRetry(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type ZulipStreamMetadata = {
  streamId: string;
  name?: string | null;
  inviteOnly?: boolean;
  isWebPublic?: boolean;
  historyPublicToSubscribers?: boolean;
  subscriberCount?: number;
};

type ZulipStreamPrivacy = "private" | "public" | "unknown";

const streamMetadataCache = new Map<string, ZulipStreamMetadata>();

function streamMetadataCacheKey(accountId: string, streamId: string): string {
  return `${accountId}:${streamId}`;
}

function normalizeZulipStreamMetadata(
  stream: ZulipStream | ZulipSubscription,
): ZulipStreamMetadata | null {
  const rawStreamId = "id" in stream ? stream.id : stream.stream_id;
  const streamId = String(rawStreamId ?? "").trim();
  if (!streamId) {
    return null;
  }
  return {
    streamId,
    name: stream.name ?? null,
    inviteOnly: stream.invite_only,
    isWebPublic: stream.is_web_public,
    historyPublicToSubscribers: stream.history_public_to_subscribers,
    subscriberCount:
      typeof stream.subscriber_count === "number"
        ? stream.subscriber_count
        : Array.isArray(stream.subscribers)
          ? stream.subscribers.length
          : undefined,
  };
}

function cacheZulipStreamMetadata(accountId: string, metadata: ZulipStreamMetadata): void {
  streamMetadataCache.set(streamMetadataCacheKey(accountId, metadata.streamId), metadata);
}

export function clearZulipAccountMonitorCaches(accountId: string, removed = false): void {
  clearZulipStreamMetadataCache(accountId);
  if (removed) {
    recentInboundMessages.clearPrefix(`${accountId}:`);
    zulipApprovalReactions.clearAccount(accountId);
  }
}

function clearZulipStreamMetadataCache(accountId: string): void {
  const prefix = `${accountId}:`;
  for (const key of streamMetadataCache.keys()) {
    if (key.startsWith(prefix)) {
      streamMetadataCache.delete(key);
    }
  }
}

function resolveZulipStreamPrivacy(
  metadata: ZulipStreamMetadata | undefined,
): ZulipStreamPrivacy {
  if (!metadata) {
    return "unknown";
  }
  if (metadata.inviteOnly === true) {
    return "private";
  }
  if (metadata.inviteOnly === false || metadata.isWebPublic === true) {
    return "public";
  }
  return "unknown";
}

async function seedZulipStreamMetadataCache(params: {
  client: ReturnType<typeof createZulipClient>;
  accountId: string;
  log: (message: string) => void;
}): Promise<void> {
  try {
    const subscriptions = await fetchZulipSubscriptions(params.client, {
      includeAllPublic: true,
      includeSubscribers: true,
    });
    const metadataSnapshot: ZulipStreamMetadata[] = [];
    for (const subscription of subscriptions) {
      const metadata = normalizeZulipStreamMetadata(subscription);
      if (metadata) {
        metadataSnapshot.push(metadata);
      }
    }
    clearZulipStreamMetadataCache(params.accountId);
    for (const metadata of metadataSnapshot) {
      cacheZulipStreamMetadata(params.accountId, metadata);
    }
  } catch (err) {
    params.log(`zulip: stream metadata seed failed: ${String(err)}`);
  }
}

async function resolveCachedZulipStreamMetadata(params: {
  client: ReturnType<typeof createZulipClient>;
  accountId: string;
  streamId: string;
  log: (message: string) => void;
}): Promise<ZulipStreamMetadata | undefined> {
  const streamId = params.streamId.trim();
  if (!streamId) {
    return undefined;
  }
  const key = streamMetadataCacheKey(params.accountId, streamId);
  const cached = streamMetadataCache.get(key);
  if (cached) {
    return cached;
  }
  try {
    const stream = await fetchZulipStream(params.client, streamId);
    const metadata = normalizeZulipStreamMetadata(stream);
    if (metadata) {
      cacheZulipStreamMetadata(params.accountId, metadata);
      return metadata;
    }
  } catch (err) {
    params.log(`zulip: stream metadata lookup failed streamId=${streamId}: ${String(err)}`);
  }
  return undefined;
}

async function resolveFreshZulipStreamMetadata(params: {
  client: ReturnType<typeof createZulipClient>;
  accountId: string;
  streamId: string;
  log: (message: string) => void;
}): Promise<ZulipStreamMetadata | undefined> {
  const streamId = params.streamId.trim();
  if (!streamId) {
    return undefined;
  }
  try {
    const stream = await fetchZulipStream(params.client, streamId);
    const metadata = normalizeZulipStreamMetadata(stream);
    if (!metadata?.name?.trim()) {
      return undefined;
    }
    cacheZulipStreamMetadata(params.accountId, metadata);
    return metadata;
  } catch (err) {
    params.log(`zulip: fresh stream metadata lookup failed streamId=${streamId}: ${String(err)}`);
    return undefined;
  }
}

function resolveRuntime(opts: MonitorZulipOpts): RuntimeEnv {
  return (
    opts.runtime ?? {
      log: console.log,
      error: console.error,
      exit: (code: number): never => {
        throw new Error(`exit ${code}`);
      },
    }
  );
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/@\*\*([^*]+)\*\*/g, "@$1")
    .trim();
}

function normalizeMention(text: string, mention: string | undefined): string {
  if (!mention) {
    return text.trim();
  }
  const escaped = mention.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`@${escaped}\\b`, "gi");
  return text.replace(re, " ").replace(/\s+/g, " ").trim();
}

function resolveOncharPrefixes(prefixes: string[] | undefined): string[] {
  const cleaned = prefixes?.map((entry) => entry.trim()).filter(Boolean) ?? DEFAULT_ONCHAR_PREFIXES;
  return cleaned.length > 0 ? cleaned : DEFAULT_ONCHAR_PREFIXES;
}

function stripOncharPrefix(
  text: string,
  prefixes: string[],
): { triggered: boolean; stripped: string } {
  const trimmed = text.trimStart();
  for (const prefix of prefixes) {
    if (!prefix) {
      continue;
    }
    if (trimmed.startsWith(prefix)) {
      return {
        triggered: true,
        stripped: trimmed.slice(prefix.length).trimStart(),
      };
    }
  }
  return { triggered: false, stripped: text };
}

function extractZulipTopicDirective(text: string): { text: string; topic?: string } {
  const match = text.match(/^\s*\[\[zulip_topic:\s*([^\]]+?)\s*\]\]\s*/i);
  if (!match) {
    return { text };
  }
  const topic = match[1]?.trim();
  if (!topic) {
    return { text: text.slice(match[0].length).trimStart() };
  }
  return {
    text: text.slice(match[0].length).trimStart(),
    topic,
  };
}

function isSenderAllowed(params: {
  senderEmail: string;
  senderUserId: string;
  allowFrom: string[];
}): boolean {
  const allowFrom = params.allowFrom;
  const senderEmail = params.senderEmail.trim().toLowerCase();
  const senderUserId = params.senderUserId;
  if (!senderEmail && !senderUserId) {
    return false;
  }
  if (allowFrom.length === 0) {
    return false;
  }
  if (allowFrom.includes("*")) {
    return true;
  }
  return allowFrom.some(
    (entry) => (Boolean(senderEmail) && entry === senderEmail) ||
      (Boolean(senderUserId) && entry === senderUserId),
  );
}

async function saveZulipMediaBuffer(params: {
  core: ReturnType<typeof getZulipRuntime>;
  buffer: Buffer;
  contentType: string;
  filename: string;
  maxBytes: number;
}): Promise<{ path: string; contentType: string } | null> {
  const { core, buffer, contentType, maxBytes } = params;
  const filename = sanitizeUploadFilename(params.filename);
  if (core.channel.media?.saveMediaBuffer) {
    const saved = await core.channel.media.saveMediaBuffer(
      buffer,
      contentType,
      "inbound",
      maxBytes,
      filename,
    );
    return {
      path: saved.path,
      contentType: saved.contentType ?? contentType,
    };
  }
  const dir = await fs.mkdtemp(path.join(resolvePreferredOpenClawTmpDir(), "zulip-upload-"));
  const filePath = path.join(dir, filename);
  await fs.writeFile(filePath, buffer);
  return { path: filePath, contentType };
}

class ZulipAbortPreservationError extends Error {
  constructor(cause: unknown) {
    super(`Zulip aborted receive preservation failed: ${String(cause)}`, { cause });
  }
}

const ABORTED_INBOUND_MESSAGE = Symbol("aborted-inbound-message");
const DEFERRED_INBOUND_MESSAGE = Symbol("deferred-inbound-message");
type InboundAdmission = "admitted" | "duplicate" | "deferred";
const RETRYABLE_INBOUND_MESSAGE = Symbol("retryable-inbound-message");
const RETRYABLE_STREAM_POLICY = Symbol("retryable-stream-policy");
const HANDLED_INBOUND_MESSAGE = Symbol("handled-inbound-message");
const activeMonitorReactionCleanups = new Set<() => Promise<void>>();
let monitorReactionShutdownStarted = false;

function logHandledReadDiagnostic(event: string): void {
  if (process.env.ZULIP_HANDLED_READ_DIAGNOSTICS !== "1") {
    return;
  }
  process.stderr.write(`ZULIP_HANDLED_READ_DIAGNOSTIC event=${event}\n`);
}

const channelTurnDiagnosticStages = new Set([
  "ingest",
  "classify",
  "preflight",
  "resolve",
  "authorize",
  "assemble",
  "record",
  "dispatch",
  "finalize",
]);
const channelTurnDiagnosticEvents = new Set([
  "start",
  "done",
  "drop",
  "handled",
  "error",
  "warning",
]);
const channelTurnDiagnosticAdmissions = new Set(["dispatch", "drop", "handled", "observeOnly"]);
const channelTurnDiagnosticDeferrals = new Set(["steer", "followup"]);
const channelTurnDiagnosticReasons = new Set([
  "bot-loop-protection",
  "outbound-echo",
  "zero-count-visible-dispatch",
]);

function fixedDiagnosticToken(value: unknown, allowed: ReadonlySet<string>): string {
  return typeof value === "string" && allowed.has(value) ? value : "none";
}

function fixedDiagnosticCount(value: unknown): number {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 9999
    ? Number(value)
    : 0;
}

function logChannelTurnDiagnostic(event: {
  stage: string;
  event: string;
  admission?: string;
  reason?: string;
}): void {
  if (process.env.ZULIP_CHANNEL_TURN_DIAGNOSTICS !== "1") {
    return;
  }
  process.stderr.write(
    "ZULIP_CHANNEL_TURN_DIAGNOSTIC " + [
      `stage=${fixedDiagnosticToken(event.stage, channelTurnDiagnosticStages)}`,
      `event=${fixedDiagnosticToken(event.event, channelTurnDiagnosticEvents)}`,
      `admission=${fixedDiagnosticToken(event.admission, channelTurnDiagnosticAdmissions)}`,
      `reason=${fixedDiagnosticToken(event.reason, channelTurnDiagnosticReasons)}`,
    ].join(" ") + "\n",
  );
}

function logChannelTurnResultDiagnostic(result: {
  dispatched: boolean;
  admission: { kind: string; reason?: string };
  dispatchResult?: {
    queuedFinal?: boolean;
    counts?: Partial<Record<"tool" | "block" | "final", number>>;
    failedCounts?: Partial<Record<"tool" | "block" | "final", number>>;
    settledReceipt?: {
      counts?: Partial<Record<"tool" | "block" | "final", {
        delivered?: number;
        failedBeforeSend?: number;
        failedAfterSend?: number;
      }>>;
      anyVisibleDelivered?: boolean;
      hasPendingDelivery?: true;
    };
    sendPolicyDenied?: boolean;
    observedReplyDelivery?: boolean;
    deferredToActiveRun?: "steer" | "followup";
    noVisibleReplyFallbackEligible?: boolean;
    noVisibleReplyFallbackDelivered?: boolean;
    deliberateSilentTerminalReply?: boolean;
    beforeAgentRunBlocked?: boolean;
  };
}): void {
  if (process.env.ZULIP_CHANNEL_TURN_DIAGNOSTICS !== "1") {
    return;
  }
  const dispatch = result.dispatchResult;
  const settledFinal = dispatch?.settledReceipt?.counts?.final;
  process.stderr.write(
    "ZULIP_CHANNEL_TURN_RESULT " + [
      `dispatched=${result.dispatched}`,
      `admission=${fixedDiagnosticToken(result.admission.kind, channelTurnDiagnosticAdmissions)}`,
      `reason=${fixedDiagnosticToken(result.admission.reason, channelTurnDiagnosticReasons)}`,
      `tool=${fixedDiagnosticCount(dispatch?.counts?.tool)}`,
      `block=${fixedDiagnosticCount(dispatch?.counts?.block)}`,
      `final=${fixedDiagnosticCount(dispatch?.counts?.final)}`,
      `failed_tool=${fixedDiagnosticCount(dispatch?.failedCounts?.tool)}`,
      `failed_block=${fixedDiagnosticCount(dispatch?.failedCounts?.block)}`,
      `failed_final=${fixedDiagnosticCount(dispatch?.failedCounts?.final)}`,
      `settled_visible=${dispatch?.settledReceipt?.anyVisibleDelivered === true}`,
      `settled_pending=${dispatch?.settledReceipt?.hasPendingDelivery === true}`,
      `settled_final_delivered=${fixedDiagnosticCount(settledFinal?.delivered)}`,
      `settled_final_failed_before=${fixedDiagnosticCount(settledFinal?.failedBeforeSend)}`,
      `settled_final_failed_after=${fixedDiagnosticCount(settledFinal?.failedAfterSend)}`,
      `queued_final=${dispatch?.queuedFinal === true}`,
      `deferred=${fixedDiagnosticToken(dispatch?.deferredToActiveRun, channelTurnDiagnosticDeferrals)}`,
      `send_policy_denied=${dispatch?.sendPolicyDenied === true}`,
      `observed_delivery=${dispatch?.observedReplyDelivery === true}`,
      `fallback_eligible=${dispatch?.noVisibleReplyFallbackEligible === true}`,
      `fallback_delivered=${dispatch?.noVisibleReplyFallbackDelivered === true}`,
      `silent_terminal=${dispatch?.deliberateSilentTerminalReply === true}`,
      `before_agent_run_blocked=${dispatch?.beforeAgentRunBlocked === true}`,
    ].join(" ") + "\n",
  );
}

export function startZulipMonitorReactionLifecycles(): void {
  monitorReactionShutdownStarted = false;
}

export async function clearActiveZulipMonitorReactionLifecycles(): Promise<void> {
  monitorReactionShutdownStarted = true;
  await Promise.allSettled(
    Array.from(activeMonitorReactionCleanups, (cleanup) => cleanup()),
  );
}

export function registerZulipMonitorReactionHooks(api: OpenClawPluginApi): void {
  api.on("gateway_start", startZulipMonitorReactionLifecycles);
  api.on("gateway_stop", clearActiveZulipMonitorReactionLifecycles);
}

const MAX_IN_FLIGHT_MESSAGES = 4;

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => finish();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      finish();
      return;
    }
    timer = setTimeout(finish, ms);
  });
}

export async function monitorZulipProvider(opts: MonitorZulipOpts = {}): Promise<void> {
  const core = getZulipRuntime();
  if (!opts.config) {
    throw new Error("monitorZulipProvider requires resolved runtime config");
  }
  const cfg = opts.config;
  const runtime = resolveRuntime(opts);
  const account = await resolveZulipRuntimeAccount({
    cfg,
    accountId: opts.accountId,
  });

  const apiKey = opts.apiKey?.trim() || account.apiKey?.trim();
  const email = opts.email?.trim() || account.email?.trim();
  if (!apiKey || !email) {
    throw new Error(
      `Zulip apiKey/email missing for account "${account.accountId}" (set channels.zulip.accounts.${account.accountId}.apiKey/email or ZULIP_API_KEY/ZULIP_EMAIL for default).`,
    );
  }
  const baseUrl = normalizeZulipBaseUrl(opts.baseUrl ?? account.baseUrl);
  if (!baseUrl) {
    throw new Error(
      `Zulip url missing for account "${account.accountId}" (set channels.zulip.accounts.${account.accountId}.url or ZULIP_URL for default).`,
    );
  }

  const client = createZulipClient({ baseUrl, email, apiKey, cfg, getConfig: () => opts.getConfig?.() ?? cfg });
  const botUser = await fetchZulipMe(client);
  const botUserId = botUser.id;
  const durableInboundIdentity = { realmUrl: baseUrl, botUserId };
  const botEmail = botUser.email ?? "";
  const botUsername = botUser.full_name ?? "";

  runtime.log?.(`zulip connected as ${botUsername ? botUsername : botUserId} (${botEmail})`);

  const logger = core.logging.getChildLogger({ module: "zulip" });
  const logVerboseMessage = core.logging.shouldLogVerbose()
    ? (message: string) => logger.debug?.(message)
    : () => {};
  await seedZulipStreamMetadataCache({
    client,
    accountId: account.accountId,
    log: logVerboseMessage,
  });

  let stopApprovalObserver = () => {};
  let approvalRestorationReady = false;
  const heldApprovalReplayIds = new Set<string>();

  const activeMessageTasks = new Set<Promise<void>>();
  let inFlightMessages = 0;
  const admissionWaiters = new Set<() => void>();
  const acquireMessageSlot = async (): Promise<(() => void) | undefined> => {
    while (!opts.abortSignal?.aborted) {
      if (inFlightMessages < MAX_IN_FLIGHT_MESSAGES) {
        inFlightMessages++;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          inFlightMessages--;
          for (const wake of admissionWaiters) wake();
        };
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          admissionWaiters.delete(wake);
          opts.abortSignal?.removeEventListener("abort", wake);
          resolve();
        };
        admissionWaiters.add(wake);
        opts.abortSignal?.addEventListener("abort", wake, { once: true });
        if (opts.abortSignal?.aborted) wake();
      });
    }
    return undefined;
  };
  let abortedMessagePreservationFailed = false;
  let abortedMessagePreservationError: unknown;
  const activeReactionCleanups = new Set<() => Promise<void>>();
  let reactionCleanupChain = Promise.resolve();
  const cleanupActiveReactionLifecycles = (): Promise<void> => {
    const pending = Array.from(activeReactionCleanups, (cleanup) => cleanup());
    reactionCleanupChain = Promise.allSettled([reactionCleanupChain, ...pending]).then(
      () => undefined,
    );
    return reactionCleanupChain;
  };

  const pairing = createChannelPairingController({
    core,
    channel: "zulip",
    accountId: account.accountId,
  });

  type InboundStreamDecision = {
    accepted: boolean;
    streamId: string;
    streamName: string;
    topic: string;
    policy: ResolvedZulipInboundStreamPolicy;
  };
  type InboundStreamResolution =
    | {
      ok: true;
      decision: InboundStreamDecision | typeof RETRYABLE_STREAM_POLICY | undefined;
    }
    | { ok: false; error: unknown };

  const resolveInboundStreamDecision = async (
    message: ZulipMessage,
    options: { replay?: boolean } = {},
  ): Promise<InboundStreamDecision | typeof RETRYABLE_STREAM_POLICY | undefined> => {
    if (message.type === "private") {
      return undefined;
    }
    const streamId = String(message.stream_id ?? "").trim();
    if (!streamId || typeof message.subject !== "string") {
      return {
        accepted: false,
        streamId,
        streamName: "",
        topic: "",
        policy: { enabled: false },
      };
    }

    const eventStreamName =
      typeof message.display_recipient === "string"
        ? message.display_recipient.trim()
        : "";
    let streamName = options.replay ? "" : eventStreamName;
    if (options.replay) {
      const metadata = await resolveFreshZulipStreamMetadata({
        client,
        accountId: account.accountId,
        streamId,
        log: logVerboseMessage,
      });
      if (!metadata?.name?.trim()) {
        return RETRYABLE_STREAM_POLICY;
      }
      streamName = metadata.name.trim();
    } else if (!streamName) {
      const metadata = await resolveCachedZulipStreamMetadata({
        client,
        accountId: account.accountId,
        streamId,
        log: logVerboseMessage,
      });
      streamName = metadata?.name?.trim() || streamName;
    } else {
      const key = streamMetadataCacheKey(account.accountId, streamId);
      const cached = streamMetadataCache.get(key);
      if (cached) {
        cacheZulipStreamMetadata(account.accountId, {
          ...cached,
          name: streamName,
        });
      }
    }

    const topic = message.subject;
    const policy = resolveZulipInboundStreamPolicy({
      config: opts.getConfig
        ? (await resolveZulipRuntimeAccount({ cfg: opts.getConfig(), accountId: account.accountId })).config
        : account.config,
      streamName,
      streamId,
    });
    return {
      accepted: policy.enabled && isZulipTopicAllowed({ topic, policy }),
      streamId,
      streamName,
      topic,
      policy,
    };
  };

  const logRejectedStreamDecision = (
    decision: InboundStreamDecision,
    senderIdentity: string,
  ): void => {
    logInboundDrop({
      log: logVerboseMessage,
      channel: "zulip",
      reason: decision.policy.enabled
        ? `topic filter (${decision.streamName || decision.streamId}:${decision.topic})`
        : `stream disabled (${decision.streamName || decision.streamId})`,
      target: senderIdentity,
    });
  };

  const engagement = new ZulipTopicEngagement();
  const handleMessage = async (
    message: ZulipMessage,
    options: {
      skipRecentDedupe?: boolean;
      questionVote?: boolean;
      streamDecision?: InboundStreamDecision;
      replay?: boolean;
      replayReceivedAt?: number;
      acceptInbound?: () => Promise<InboundAdmission>;
      preserveOnly?: boolean;
      releaseSlot?: () => void;
    } = {},
  ) => {
    const cfg = opts.getConfig?.() ?? opts.config!;
    const messageAccount = opts.getConfig
      ? await resolveZulipRuntimeAccount({ cfg, accountId: opts.accountId })
      : account;

    const mediaMaxBytes =
      (messageAccount.config.mediaMaxMb || cfg.agents?.defaults?.mediaMaxMb || 5) * 1024 * 1024;

    const statusReactionConfig = resolveZulipStatusReactionConfig({
      accountConfig: messageAccount.config,
      globalStatusReactions: cfg.messages?.statusReactions,
    });
    const thinkingPlaceholderConfig = messageAccount.config.thinkingPlaceholder;
    const thinkingPlaceholderEnabled = thinkingPlaceholderConfig?.enabled === true;
    const thinkingPlaceholderText = thinkingPlaceholderConfig?.text?.trim() || "Thinking…";
    const thinkingPlaceholderErrorText =
      thinkingPlaceholderConfig?.errorText?.trim() || "I couldn't complete that response.";
    if (!options.preserveOnly && (opts.abortSignal?.aborted || monitorReactionShutdownStarted)) {
      return ABORTED_INBOUND_MESSAGE;
    }
    const messageId = String(message.id ?? "");
    if (!messageId) {
      return;
    }
    const dedupeKey = messageAccount.accountId + ":" + (message.reactionTriggerKey ?? messageId);
    if (!options.skipRecentDedupe && !options.acceptInbound && recentInboundMessages.check(dedupeKey)) {
      return;
    }

    const senderEmail = message.sender_email?.trim() || "";
    const senderUserId = String(message.sender_id ?? "");
    const senderIdentity = senderEmail || senderUserId;
    if (!senderIdentity) {
      return;
    }
    if (senderEmail === botEmail || senderUserId === String(botUserId)) {
      return;
    }

    const senderName = message.sender_full_name?.trim() || senderIdentity;
    const isDM = message.type === "private";
    const kind = isDM ? "dm" : "channel";
    const chatType = isDM ? "direct" : "channel";
    const dmConversation = isDM ? resolveZulipDirectConversation(message, { id: String(botUserId), email: botEmail }) : undefined;
    const dmTargetIdentity = dmConversation?.recipient ?? senderIdentity;

    let streamName = "";
    let streamId = "";
    let topic = "";
    let channelId = "";
    let inboundStreamPolicy: ResolvedZulipInboundStreamPolicy | undefined;

    if (isDM) {
      channelId = dmTargetIdentity;
    } else {
      const streamDecision =
        options.streamDecision ??
        await resolveInboundStreamDecision(message, { replay: options.replay });
      if (streamDecision === RETRYABLE_STREAM_POLICY) {
        return RETRYABLE_STREAM_POLICY;
      }
      if (!streamDecision || !streamDecision.accepted) {
        if (streamDecision) {
          logRejectedStreamDecision(streamDecision, senderIdentity);
        }
        return;
      }
      streamId = streamDecision.streamId;
      channelId = streamId;
      streamName = streamDecision.streamName;
      topic = streamDecision.topic;
      inboundStreamPolicy = streamDecision.policy;
    }

    const streamConversation = isDM ? null : buildZulipStreamConversation({
      accountId: messageAccount.accountId,
      baseUrl,
      botIdentity: email,
      streamId,
      topic,
    });

    const rawText = stripHtmlToText(message.content ?? "");
    const oncharPrefixes = resolveOncharPrefixes(inboundStreamPolicy?.oncharPrefixes ?? messageAccount.oncharPrefixes);
    const oncharEnabled = (inboundStreamPolicy?.chatmode ?? messageAccount.chatmode) === "onchar";
    const oncharResult = stripOncharPrefix(rawText, oncharPrefixes);
    const oncharTriggered = oncharEnabled && oncharResult.triggered;
    const bodySource = oncharTriggered ? oncharResult.stripped : rawText;
    const bodyText = normalizeMention(bodySource, botUsername);
    const approvalCommandText = stripHtmlToText(stripLeadingZulipApprovalBotMention(message.content ?? "", { userId: String(botUserId), email: botEmail }));

    const questionConversation: ZulipQuestionConversation = isDM
      ? { kind: "dm", recipient: dmTargetIdentity }
      : { kind: "stream", stream: streamId, topic };
    const questionMessage = {
      accountId: messageAccount.accountId,
      conversation: questionConversation,
      senderId: senderIdentity,
      senderName,
      text: rawText,
      coreText: bodyText,
      html: message.content ?? "",
      expectedBotMention: botUsername,
    };
    const mentionRegexes = core.channel.mentions.buildMentionRegexes(cfg, "main");
    // Queue flags target the authenticated bot, even with raw Markdown content.
    // Wildcard-only mentions do not activate the bot; configured triggers remain separate.
    const wasMentioned =
      !isDM &&
      (message.flags?.includes("mentioned") === true ||
        core.channel.mentions.matchesMentionPatterns(rawText, mentionRegexes));

    const dmPolicy = messageAccount.config.dmPolicy ?? "pairing";
    const defaultGroupPolicy = cfg.channels?.defaults?.groupPolicy;
    const groupPolicy = messageAccount.config.groupPolicy ?? defaultGroupPolicy ?? "allowlist";
    const normalizedAllowFrom = normalizeAllowList(messageAccount.config.allowFrom ?? []);
    const normalizedGroupAllowFrom = normalizeAllowList(messageAccount.config.groupAllowFrom ?? []);
    const storeAllowFrom = normalizeAllowList(
      await readChannelIngressStoreAllowFromForDmPolicy({
        provider: "zulip",
        accountId: messageAccount.accountId,
        dmPolicy,
        readStore: pairing.readStoreForDmPolicy,
      }),
    );
    const effectiveAllowFrom = mergeDmAllowFromSources({
      dmPolicy,
      allowFrom: normalizedAllowFrom,
      storeAllowFrom,
    });
    const effectiveGroupAllowFrom = resolveGroupAllowFromSources({
      allowFrom: normalizedAllowFrom,
      groupAllowFrom: normalizedGroupAllowFrom,
    });

    const allowTextCommands = core.channel.commands.shouldHandleTextCommands({
      cfg,
      surface: "zulip",
    });
    const isQuestionControl = zulipQuestionZformStore.recognizes(questionMessage);
    const hasOrdinaryControlCommand = core.channel.text.hasControlCommand(approvalCommandText, cfg);
    const hasControlCommand = isQuestionControl || hasOrdinaryControlCommand;
    const isControlCommand = allowTextCommands && hasControlCommand;
    const useAccessGroups = true;
    const senderAllowedForCommands = isSenderAllowed({
      senderEmail,
      senderUserId,
      allowFrom: effectiveAllowFrom,
    });
    const groupAllowedForCommands = isSenderAllowed({
      senderEmail,
      senderUserId,
      allowFrom: effectiveGroupAllowFrom,
    });
    const streamCommandAllowFrom = resolveGroupAllowFromSources({
      allowFrom: normalizedAllowFrom.filter(entry => entry !== "*"),
      groupAllowFrom: normalizedGroupAllowFrom,
    });
    const commandGate = resolveControlCommandGate({
      useAccessGroups,
      authorizers: [
        ...(kind === "dm" ? [{ configured: effectiveAllowFrom.length > 0, allowed: senderAllowedForCommands }] : []),
        {
          configured: (kind === "dm" ? effectiveGroupAllowFrom : streamCommandAllowFrom).length > 0,
          allowed: kind === "dm" ? groupAllowedForCommands : isSenderAllowed({ senderEmail, senderUserId, allowFrom: streamCommandAllowFrom }),
        },
      ],
      allowTextCommands,
      hasControlCommand,
    });
    const commandAuthorized =
      kind === "dm"
        ? dmPolicy === "open" || senderAllowedForCommands
        : commandGate.commandAuthorized;

    const needsPairing = kind === "dm" && dmPolicy === "pairing" && !senderAllowedForCommands && !isQuestionControl;
    if (kind === "dm") {
      if (dmPolicy === "disabled") {
        logVerboseMessage(`zulip: drop dm (dmPolicy=disabled sender=${senderIdentity})`);
        return;
      }
      if (dmPolicy !== "open" && !senderAllowedForCommands && !needsPairing) {
        logVerboseMessage(`zulip: drop dm sender=${senderIdentity} (dmPolicy=${dmPolicy})`);
        return;
      }
    } else {
      if (groupPolicy === "disabled") {
        logVerboseMessage("zulip: drop group message (groupPolicy=disabled)");
        return;
      }
      if (groupPolicy === "allowlist") {
        if (effectiveGroupAllowFrom.length === 0) {
          logVerboseMessage("zulip: drop group message (no group allowlist)");
          return;
        }
        if (!groupAllowedForCommands) {
          logVerboseMessage(`zulip: drop group sender=${senderIdentity} (not in groupAllowFrom)`);
          return;
        }
      }
    }

    if (kind !== "dm" && commandGate.shouldBlock) {
      logInboundDrop({
        log: logVerboseMessage,
        channel: "zulip",
        reason: "control command (unauthorized)",
        target: senderIdentity,
      });
      return;
    }

    if (isQuestionControl && !commandAuthorized) {
      return;
    }

    const replayedApprovalControl = options.replay && /^\/approve\s+\S+\s+(allow-once|allow-always|deny)$/u.test(approvalCommandText);
    if (replayedApprovalControl && !resolveZulipApprovers(opts.getConfig?.() ?? cfg, account.accountId).length) {
      runtime.log?.(`zulip: held approval control ${message.id} has no configured approvers; recognized no-op`);
      return;
    }
    if (replayedApprovalControl && !approvalRestorationReady) {
      if (options.replayReceivedAt !== undefined && Date.now() - options.replayReceivedAt >= TARGET_TTL_MS) {
        runtime.log?.(`zulip: warning: expired held approval control ${message.id} after 24 hours; recognized no-op`);
        return;
      }
      heldApprovalReplayIds.add(createZulipDurableInboundMessageId({ identity: durableInboundIdentity, accountId: account.accountId, messageId: String(message.id) }));
      throw new Error("Approval restoration unavailable; retain replayed control for retry");
    }
    const isApprovalControl = replayedApprovalControl || zulipApprovalReactions.recognizesCommand({
      accountId: account.accountId, text: approvalCommandText, botUserId: String(botUserId), botEmail,
    });
    const earlyAction = needsPairing || isApprovalControl || isQuestionControl;
    const engagementConfig = messageAccount.config.engagement;
    const engagementKey = engagementConfig?.enabled === true && !isDM
      ? JSON.stringify([messageAccount.accountId, streamConversation!.conversationId,
        engagementConfig.scope === "sender" ? senderIdentity : null])
      : undefined;
    const engagedFollowUp = () => engagementKey !== undefined && engagement.has(engagementKey);
    const endsEngagement = engagementKey !== undefined && !message.reactionTriggerKey &&
      bodyText.trim().toLowerCase() === "/unlisten" &&
      (wasMentioned || oncharTriggered || engagedFollowUp());
    const shouldRequireMention =
      kind !== "dm" &&
      core.channel.groups.resolveRequireMention({
        cfg,
        channel: "zulip",
        accountId: messageAccount.accountId,
        groupId: channelId,
        requireMentionOverride: inboundStreamPolicy?.requireMention ?? messageAccount.requireMention,
      });
    const mentionedForControl = (control: boolean) => wasMentioned || oncharTriggered || engagedFollowUp() ||
      (control && shouldRequireMention && commandAuthorized);
    const canDetectMention = true;
    const shouldApplyOncharGate =
      oncharEnabled && (kind === "dm" || inboundStreamPolicy?.requireMention !== false);
    const passesMessageGates = (control: boolean) =>
      !(shouldApplyOncharGate && !oncharTriggered && !wasMentioned && !engagedFollowUp() && !control) &&
      !(shouldRequireMention && !mentionedForControl(control)) && Boolean(bodyText);
    if (!earlyAction && !endsEngagement && !passesMessageGates(isControlCommand)) return;

    const liveEngagementTurn = engagementKey !== undefined && !options.replay &&
      !options.preserveOnly && !options.questionVote && !message.reactionTriggerKey &&
      engagement.claimLiveMessage(messageId);
    const engagementSentAt = typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
      ? message.timestamp * 1000 : undefined;
    if (liveEngagementTurn && !earlyAction) {
      if (endsEngagement) {
        engagement.end(engagementKey!, Date.now(), engagementSentAt);
      } else if (engagementSentAt !== undefined && (wasMentioned || oncharTriggered || engagedFollowUp())) {
        engagement.refresh(engagementKey!, (engagementConfig?.idleTtlMinutes ?? 30) * 60_000,
          Date.now(), engagementSentAt);
      }
    }

    if (options.acceptInbound) {
      const admission = await options.acceptInbound();
      if (admission === "deferred") return DEFERRED_INBOUND_MESSAGE;
      if (admission === "duplicate") return;
    }
    if (options.preserveOnly) return;
    if (opts.abortSignal?.aborted || monitorReactionShutdownStarted) return ABORTED_INBOUND_MESSAGE;
    if (needsPairing) {
      const { code, created } = await pairing.upsertPairingRequest({ id: senderIdentity, meta: { name: senderName } });
      logVerboseMessage(`zulip: pairing request sender=${senderIdentity} created=${created}`);
      if (created) {
        try {
          await sendMessageZulip(`user:${senderIdentity}`, core.channel.pairing.buildPairingReply({
            channel: "zulip", idLine: `Your Zulip email: ${senderIdentity}`, code,
          }), { cfg, accountId: messageAccount.accountId });
          opts.statusSink?.({ lastOutboundAt: Date.now() });
        } catch (err) {
          logVerboseMessage(`zulip: pairing reply failed for ${senderIdentity}: ${String(err)}`);
        }
      }
      return;
    }
    if (await zulipApprovalReactions.command({
      cfg,
      getConfig: opts.getConfig,
      abortSignal: opts.abortSignal,
      accountId: account.accountId,
      senderId: senderIdentity,
      senderName: message.sender_full_name?.trim() || undefined,
      text: approvalCommandText,
      botUserId: String(botUserId),
      botEmail,
    })) return;
    if (replayedApprovalControl) {
      await zulipApprovalReactions.replayUnboundCommand({ cfg: opts.getConfig?.() ?? cfg, getConfig: opts.getConfig, accountId: account.accountId, senderId: senderIdentity, text: approvalCommandText, abortSignal: opts.abortSignal, log: message => runtime.log?.(message) });
      return;
    }

    const questionControl = await zulipQuestionZformStore.intercept({
      message: questionMessage,
      cfg,
      logDebug: logVerboseMessage,
      abortSignal: opts.abortSignal,
      questionVote: options.questionVote,
    });
    if (questionControl.recognized) {
      if (questionControl.status !== "answered" && !options.questionVote &&
          !(questionControl.status === "rejected" && questionControl.suppressFeedback)) {
        try {
          await sendMessageZulip(
            isDM ? `user:${dmTargetIdentity}` : `stream:${streamId}:${topic}`,
            questionControl.feedback,
            { cfg, accountId: messageAccount.accountId, topic },
          );
          opts.statusSink?.({ lastOutboundAt: Date.now() });
        } catch (error) {
          logVerboseMessage(`zulip: failed sending ask_user control feedback: ${String(error)}`);
        }
      }
      return;
    }

    if (endsEngagement) {
      return;
    }
    const ordinaryControlCommand = allowTextCommands && hasOrdinaryControlCommand;
    if (options.questionVote || !passesMessageGates(ordinaryControlCommand)) return;
    const effectiveWasMentioned = mentionedForControl(ordinaryControlCommand);
    const uploadUrls = extractZulipUploadUrls(message.content ?? "", baseUrl);
    const mediaPaths: string[] = [];
    const mediaTypes: string[] = [];
    const mediaUrls: string[] = [];
    const maxInboundAttachments = 10;
    let remainingUploadBytes = mediaMaxBytes * 4;
    let attemptedUploads = 0;
    let skippedAttachments = false;
    if (uploadUrls.length > 0) {
      logVerboseMessage(
        `zulip: discovered ${uploadUrls.length} upload${uploadUrls.length === 1 ? "" : "s"} for message ${messageId} maxBytes=${mediaMaxBytes}`,
      );
      for (const uploadUrl of uploadUrls) {
        if (attemptedUploads >= maxInboundAttachments || remainingUploadBytes <= 0) {
          skippedAttachments = true;
          break;
        }
        attemptedUploads += 1;
        const downloadLimit = Math.min(mediaMaxBytes, remainingUploadBytes);
        // Failed transfers consume their allowance too, so oversized bodies cannot bypass the budget.
        remainingUploadBytes -= downloadLimit;
        try {
          logVerboseMessage(`zulip: downloading upload ${uploadUrl}`);
          const downloaded = await downloadZulipUpload(
            uploadUrl,
            baseUrl,
            client.authHeader,
            downloadLimit,
          );
          remainingUploadBytes += downloadLimit - downloaded.buffer.length;
          logVerboseMessage(
            `zulip: downloaded upload filename=${downloaded.filename} type=${downloaded.contentType} bytes=${downloaded.buffer.length}`,
          );
          const saved = await saveZulipMediaBuffer({
            core,
            buffer: downloaded.buffer,
            contentType: downloaded.contentType,
            filename: downloaded.filename,
            maxBytes: mediaMaxBytes,
          });
          if (saved) {
            mediaPaths.push(saved.path);
            mediaTypes.push(saved.contentType);
            mediaUrls.push(saved.path);
            logVerboseMessage(
              `zulip: saved upload filename=${downloaded.filename} path=${saved.path} type=${saved.contentType}`,
            );
          }
        } catch (err) {
          logVerboseMessage(`zulip: failed to download/save upload ${uploadUrl}: ${String(err)}`);
          skippedAttachments = true;
        }
      }
    }

    core.channel.activity.record({
      channel: "zulip",
      accountId: messageAccount.accountId,
      direction: "inbound",
    });

    const roomLabel = streamName ? `#${streamName}` : `stream:${streamId}`;
    const fromLabel = formatInboundFromLabel({
      isGroup: kind !== "dm",
      groupLabel: roomLabel,
      groupId: channelId,
      groupFallback: "Stream",
      directLabel: senderName,
      directId: senderIdentity,
    });

    const streamMetadata =
      kind === "dm"
        ? undefined
        : await resolveCachedZulipStreamMetadata({
            client,
            accountId: messageAccount.accountId,
            streamId: channelId,
            log: logVerboseMessage,
          });
    const channelPrivacy = kind === "dm" ? undefined : resolveZulipStreamPrivacy(streamMetadata);

    const route = core.channel.routing.resolveAgentRoute({
      cfg,
      channel: "zulip",
      accountId: messageAccount.accountId,
      teamId: undefined,
      peer: {
        kind: chatType,
        id: isDM ? dmTargetIdentity : (streamConversation?.conversationId ?? channelId),
      },
      parentPeer:
        !isDM
          ? {
              kind: chatType,
              id: channelId,
            }
          : undefined,
    });

    const sessionKey = isDM
      ? buildZulipDirectSessionKey({
          agentId: route.agentId,
          accountId: route.accountId,
          baseUrl,
          botIdentity: email,
          senderIdentity: dmTargetIdentity,
        })
      : buildZulipStreamSessionKey({
          agentId: route.agentId,
          conversationId: streamConversation!.conversationId,
        });

    // Bind only keys constructed by the v2 account-scoped routing helpers.
    zulipProgressCards.bind(sessionKey, { accountId: account.accountId, client, logDebug: logVerboseMessage, conversation: questionConversation, enabled: () => resolveZulipAccount({ cfg: opts.getConfig?.() ?? cfg, accountId: account.accountId }).config.progressCard?.enabled === true, activeEmoji: () => resolveZulipAccount({ cfg: opts.getConfig?.() ?? cfg, accountId: account.accountId }).config.progressCard?.activeEmoji });
    const timestamp = message.timestamp ? message.timestamp * 1000 : undefined;
    const hasOpenQuestion = zulipQuestionZformStore.hasOpenQuestion({
      accountId: messageAccount.accountId, conversation: questionConversation,
    });
    const historyConfig = resolveTopicHistoryConfig(inboundStreamPolicy?.topicHistory);
    let hasPriorSession = true;
    if (!hasOpenQuestion && !isDM && historyConfig.mode === "on-demand") {
      try {
        hasPriorSession = Boolean(core.channel.session.readSessionUpdatedAt({
          storePath: core.agent.session.resolveStorePath(cfg.session?.store, { agentId: route.agentId }),
          sessionKey,
        }));
      } catch {
        // Unknown session state must not turn every on-demand message into a fetch.
      }
    }
    const topicHistory = !hasOpenQuestion && !isDM && shouldFetchTopicHistory(historyConfig.mode, bodyText, hasPriorSession)
      ? await fetchTopicHistory({ client, accountId: messageAccount.accountId, streamId, topic, messageId,
          botUserId: String(botUserId), botEmail, config: historyConfig,
          isSenderAuthorized: historyMessage => groupPolicy === "open" || (groupPolicy === "allowlist" && isSenderAllowed({
            senderEmail: historyMessage.sender_email ?? "", senderUserId: String(historyMessage.sender_id ?? ""),
            allowFrom: effectiveGroupAllowFrom,
          })),
          placeholderTexts: [thinkingPlaceholderText, thinkingPlaceholderConfig?.errorText ?? ""], log: message => runtime.log?.(message) })
      : undefined;
    const attachmentNote = skippedAttachments
      ? "[Some Zulip attachments were skipped because they could not be downloaded or exceeded inbound attachment limits.]"
      : undefined;
    // Core can claim a pending answer from this body rather than rawBody.
    const bodyForAgent = hasOpenQuestion ? bodyText : [bodyText, attachmentNote, topicHistory].filter(Boolean).join("\n\n");
    const textWithId = `${bodyText}\n[zulip message id: ${messageId}]${attachmentNote ? `\n\n${attachmentNote}` : ""}${topicHistory ? `\n\n${topicHistory}` : ""}`;
    const body = formatInboundEnvelope({
      channel: "Zulip",
      from: fromLabel,
      timestamp,
      body: textWithId,
      chatType,
      sender: { name: senderName, id: senderIdentity },
    });

    const to =
      kind === "dm" ? `user:${dmTargetIdentity}` : `stream:${streamId}:${topic}`;
    const ctxPayload = core.channel.inbound.buildContext({
      channel: "zulip",
      accountId: route.accountId,
      messageId,
      timestamp,
      from: kind === "dm" ? `zulip:${senderIdentity}` : `zulip:channel:${channelId}`,
      sender: { name: senderName, id: senderIdentity },
      conversation: {
        kind: chatType,
        id: isDM ? dmTargetIdentity : (streamConversation?.conversationId ?? channelId),
        label: fromLabel,
        threadId: isDM ? undefined : topic,
      },
      route: {
        agentId: route.agentId,
        accountId: route.accountId,
        routeSessionKey: sessionKey,
      },
      reply: {
        to,
        replyToId: messageId,
        messageThreadId: isDM ? undefined : topic,
      },
      message: { body, rawBody: bodyText, commandBody: bodyText,
        ...(hasOpenQuestion || topicHistory || attachmentNote ? { bodyForAgent } : {}) },
      access: {
        commands: { authorized: commandAuthorized },
        ...(kind !== "dm" ? {
          mentions: { canDetectMention, wasMentioned: effectiveWasMentioned },
        } : {}),
      },
      media: mediaPaths.map((mediaPath, index) => ({
        path: mediaPath,
        url: mediaUrls[index],
        contentType: mediaTypes[index],
      })),
      extra: {
        ChannelPrivacy: channelPrivacy,
        IsPrivateChannel:
          kind !== "dm" && channelPrivacy !== "unknown" ? channelPrivacy === "private" : undefined,
        InviteOnly: streamMetadata?.inviteOnly,
        IsWebPublic: streamMetadata?.isWebPublic,
        HistoryPublicToSubscribers: streamMetadata?.historyPublicToSubscribers,
        SubscriberCount: streamMetadata?.subscriberCount,
        StreamId: kind !== "dm" ? streamId : undefined,
        ...(kind !== "dm" ? { TopicName: topic } : {}),
        ThreadLabel: kind !== "dm" && streamName ? `#${streamName} > ${topic}` : undefined,
        GroupSubject: kind !== "dm" ? roomLabel : undefined,
        GroupChannel: streamName ? `#${streamName}` : undefined,
      },
    });

    const previewLine = bodyText.slice(0, 200).replace(/\n/g, "\\n");
    logVerboseMessage(
      `zulip inbound: from=${ctxPayload.From} len=${bodyText.length} preview="${previewLine}"`,
    );

    const addReactionSafe = async (reaction: {
      emojiName: string;
      emojiCode?: string;
      reactionType?: string;
    }) => {
      if (
        monitorReactionShutdownStarted ||
        !statusReactionConfig.enabled ||
        !reaction.emojiName
      ) {
        return;
      }
      try {
        await addZulipReaction(client, { messageId, ...reaction });
        recordZulipSubagentDiagnostic("reaction_add_succeeded");
      } catch (err) {
        recordZulipSubagentDiagnostic("reaction_add_failed");
        logVerboseMessage(`zulip: failed to add reaction ${reaction.emojiName}: ${String(err)}`);
      }
    };
    const addStatusReaction = async (reaction: {
      emojiName: string;
      emojiCode?: string;
      reactionType?: string;
    }) => {
      if (
        !monitorReactionShutdownStarted &&
        statusReactionConfig.enabled &&
        reaction.emojiName
      ) {
        await addZulipReaction(client, { messageId, ...reaction });
      }
    };
    const removeStatusReaction = async (reaction: {
      emojiName: string;
      emojiCode?: string;
      reactionType?: string;
    }) => {
      if (statusReactionConfig.enabled && reaction.emojiName) {
        await removeZulipReaction(client, { messageId, ...reaction });
      }
    };
    const removeReactionSafe = async (reaction: {
      emojiName: string;
      emojiCode?: string;
      reactionType?: string;
    }) => {
      if (!statusReactionConfig.enabled || !reaction.emojiName) {
        return;
      }
      try {
        await removeZulipReaction(client, { messageId, ...reaction });
        recordZulipSubagentDiagnostic("reaction_remove_succeeded");
      } catch (err) {
        recordZulipSubagentDiagnostic("reaction_remove_failed");
        logVerboseMessage(`zulip: failed to remove reaction ${reaction.emojiName}: ${String(err)}`);
      }
    };
    let replyDeliveryCommitted = false;
    let placeholderMessageId: string | undefined;
    let placeholderCreationPromise: Promise<void> | undefined;
    let placeholderDeletionPromise: Promise<boolean> | undefined;
    let placeholderEditPromise: Promise<boolean> | undefined;
    let placeholderRemovedForDelivery = false;
    let deliveredReply = false;

    const deletePlaceholder = async (forDelivery = false): Promise<boolean> => {
      await placeholderEditPromise;
      const activeDeletion = placeholderDeletionPromise;
      if (activeDeletion) {
        const deleted = await activeDeletion;
        if (deleted && forDelivery) {
          placeholderRemovedForDelivery = true;
        }
        return deleted;
      }
      const placeholderId = placeholderMessageId;
      if (!placeholderId) {
        return false;
      }
      const deletion = (async () => {
        try {
          await deleteZulipMessage(client, { messageId: placeholderId });
          if (placeholderMessageId === placeholderId) {
            placeholderMessageId = undefined;
          }
          return true;
        } catch (err) {
          logVerboseMessage(`zulip: failed to delete thinking placeholder: ${String(err)}`);
          return false;
        }
      })();
      placeholderDeletionPromise = deletion;
      const deleted = await deletion;
      if (placeholderDeletionPromise === deletion) {
        placeholderDeletionPromise = undefined;
      }
      if (deleted && forDelivery) {
        placeholderRemovedForDelivery = true;
      }
      return deleted;
    };

    const replacePlaceholder = async (content: string): Promise<boolean> => {
      const activeDeletion = placeholderDeletionPromise;
      if (activeDeletion) {
        await activeDeletion;
        return false;
      }
      const activeEdit = placeholderEditPromise;
      if (activeEdit) {
        return await activeEdit;
      }
      const placeholderId = placeholderMessageId;
      if (!placeholderId) {
        return false;
      }
      const edit = (async () => {
        try {
          await editZulipMessage(client, { messageId: placeholderId, content });
          if (placeholderMessageId === placeholderId) {
            placeholderMessageId = undefined;
          }
          core.channel.activity.record({
            channel: "zulip",
            accountId: messageAccount.accountId,
            direction: "outbound",
          });
          return true;
        } catch (err) {
          logVerboseMessage(`zulip: failed to replace thinking placeholder: ${String(err)}`);
          return false;
        }
      })();
      placeholderEditPromise = edit;
      const edited = await edit;
      if (placeholderEditPromise === edit) {
        placeholderEditPromise = undefined;
      }
      return edited;
    };

    const cleanupPlaceholderLifecycle = async (): Promise<void> => {
      await placeholderCreationPromise;
      await placeholderEditPromise;
      for (
        let attempt = 1;
        placeholderMessageId && attempt <= PLACEHOLDER_DELETE_MAX_ATTEMPTS;
        attempt += 1
      ) {
        if (await deletePlaceholder()) {
          return;
        }
        if (attempt < PLACEHOLDER_DELETE_MAX_ATTEMPTS) {
          await delay(PLACEHOLDER_DELETE_RETRY_MS);
        }
      }
      if (placeholderMessageId) {
        runtime.error?.(
          `zulip: thinking placeholder cleanup failed after ${PLACEHOLDER_DELETE_MAX_ATTEMPTS} attempts`,
        );
      }
    };
    const streamingMode = messageAccount.config.streaming?.mode === "progress"
      ? resolveChannelPreviewStreamMode(messageAccount.config, "off")
      : "off";
    const progressDraftActive = streamingMode === "progress";
    const progressStreamingConfig = messageAccount.config.streaming;
    const progressDraftEntry = progressDraftActive && progressStreamingConfig
      ? {
          ...messageAccount.config,
          streaming: {
            ...progressStreamingConfig,
            progress: {
              ...progressStreamingConfig.progress,
              maxLines:
                progressStreamingConfig.progress?.maxLines ?? DEFAULT_ZULIP_PROGRESS_DRAFT_MAX_LINES,
            },
          },
        }
      : messageAccount.config;
    const narrationHideCommandText =
      progressDraftActive && resolveChannelStreamingPreviewCommandText(messageAccount.config) !== "raw";
    let progressMessageId: string | undefined;
    const progressMessageIds = new Set<string>();
    const durableDrafts = new Map<string, DurableRecord>();
    let progressOperation = Promise.resolve();
    let progressClosing = false;
    let progressRotationUsed = false;
    let queuedProgressText: string | undefined;
    let queuedProgressRevision = 0;
    let progressEditRetryAttempt = 0;
    let progressUpdateTimer: ReturnType<typeof setTimeout> | undefined;
    let progressUpdateInFlight: Promise<boolean> | undefined;
    let nextProgressMutationAt = 0;
    const runProgressOperation = async <T>(operation: () => Promise<T>): Promise<T> => {
      const result = progressOperation.then(operation, operation);
      progressOperation = result.then(
        () => undefined,
        () => undefined,
      );
      return await result;
    };
    const deleteProgressMessage = async (messageId: string): Promise<boolean> => {
      let elapsedRetryDelayMs = 0;
      for (let attempt = 0; attempt < PROGRESS_DELETE_MAX_ATTEMPTS; attempt += 1) {
        try {
          await deleteZulipMessage(client, { messageId });
          const durable = durableDrafts.get(messageId);
          if (durable) { await durableBindings.remove(`draft:${account.accountId}:${messageId}`, durable); durableDrafts.delete(messageId); }
          progressMessageIds.delete(messageId);
          if (progressMessageId === messageId) {
            progressMessageId = undefined;
          }
          return true;
        } catch (err) {
          if (!isRetryableProgressOperationError(err)) {
            logVerboseMessage(`zulip: failed to delete task-progress draft: ${String(err)}`);
            return false;
          }
          const retryDelayMs = resolveBoundedProgressDeleteRetryDelayMs(
            err,
            attempt,
            elapsedRetryDelayMs,
          );
          if (attempt + 1 >= PROGRESS_DELETE_MAX_ATTEMPTS || retryDelayMs <= 0) {
            logVerboseMessage(
              "zulip: failed to delete task-progress draft " +
                `after ${PROGRESS_DELETE_MAX_ATTEMPTS} attempts: ${String(err)}`,
            );
            return false;
          }
          elapsedRetryDelayMs += retryDelayMs;
          await delayProgressRetry(retryDelayMs);
        }
      }
      return false;
    };
    const deleteProgressDraft = async (): Promise<void> => {
      await runProgressOperation(async () => {
        for (const messageId of progressMessageIds) {
          await deleteProgressMessage(messageId);
        }
      });
    };
    const scheduleProgressUpdate = (delayMs: number): void => {
      if (progressClosing || progressUpdateTimer || !queuedProgressText) {
        return;
      }
      progressUpdateTimer = setTimeout(() => {
        progressUpdateTimer = undefined;
        void flushProgressUpdate().catch((err) => {
          logVerboseMessage(`zulip: failed to schedule task-progress draft update: ${String(err)}`);
        });
      }, Math.max(0, delayMs));
    };
    const flushProgressUpdate = async (): Promise<boolean> => {
      if (progressUpdateInFlight) {
        return false;
      }
      const update = runProgressOperation(async () => {
        if (progressClosing) {
          return false;
        }
        const text = queuedProgressText;
        const textRevision = queuedProgressRevision;
        queuedProgressText = undefined;
        if (!text) {
          return false;
        }
        const remainingDelayMs = nextProgressMutationAt - Date.now();
        if (remainingDelayMs > 0) {
          if (queuedProgressRevision <= textRevision) {
            queuedProgressText = text;
            queuedProgressRevision = textRevision;
          }
          scheduleProgressUpdate(remainingDelayMs);
          return false;
        }
        if (progressMessageId) {
          const messageId = progressMessageId;
          try {
            nextProgressMutationAt = Date.now() + PROGRESS_MUTATION_MIN_INTERVAL_MS;
            await editZulipMessage(client, { messageId, content: text });
            progressEditRetryAttempt = 0;
            core.channel.activity.record({
              channel: "zulip",
              accountId: messageAccount.accountId,
              direction: "outbound",
            });
            return true;
          } catch (err) {
            if (isRetryableProgressEditError(err)) {
              if (!progressClosing) {
                if (queuedProgressRevision <= textRevision) {
                  queuedProgressText = text;
                  queuedProgressRevision = textRevision;
                }
                const retryDelayMs = resolveProgressRetryDelayMs(err, progressEditRetryAttempt);
                progressEditRetryAttempt += 1;
                scheduleProgressUpdate(retryDelayMs);
              }
              logVerboseMessage(`zulip: retrying task-progress draft edit later: ${String(err)}`);
              return false;
            }
            if (progressRotationUsed) {
              logVerboseMessage(
                `zulip: task-progress draft edit failed after rotation; retaining draft: ${String(err)}`,
              );
              return false;
            }
            progressRotationUsed = true;
            logVerboseMessage(`zulip: task-progress draft edit failed; rotating it once: ${String(err)}`);
            if (!await deleteProgressMessage(messageId) || progressClosing) {
              return false;
            }
          }
        }
        if (progressClosing) {
          return false;
        }
        nextProgressMutationAt = Date.now() + PROGRESS_MUTATION_MIN_INTERVAL_MS;
        const sent = await sendMessageZulip(to, text, {
          cfg,
          accountId: messageAccount.accountId,
          topic,
        });
        if (sent.messageId !== "unknown") {
          progressMessageId = sent.messageId;
          progressMessageIds.add(sent.messageId);
          const durable = await durableBindings.claim(`draft:${account.accountId}:${sent.messageId}`, { kind: "draft", accountId: account.accountId, scope: bindingScope(client), messageId: sent.messageId, expiresAt: Date.now() + 86400_000 });
          if (durable) durableDrafts.set(sent.messageId, durable);
        }
        progressEditRetryAttempt = 0;
        core.channel.activity.record({
          channel: "zulip",
          accountId: messageAccount.accountId,
          direction: "outbound",
        });
        return Boolean(progressMessageId);
      });
      progressUpdateInFlight = update;
      try {
        return await update;
      } catch (err) {
        logVerboseMessage(`zulip: failed to update task-progress draft: ${String(err)}`);
        return false;
      } finally {
        if (progressUpdateInFlight === update) {
          progressUpdateInFlight = undefined;
        }
        if (!progressClosing && queuedProgressText) {
          scheduleProgressUpdate(Math.max(0, nextProgressMutationAt - Date.now()));
        }
      }
    };
    const progressDraft = createChannelProgressDraftCompositor({
      presentation: "summary",
      entry: progressDraftEntry,
      mode: streamingMode,
      active: progressDraftActive,
      seed: `${messageAccount.accountId}:${to}`,
      reasoningLinePrefix: "🧠 ",
      commentaryLinePrefix: "💬 ",
      commentaryItalics: false,
      update: async (text) => {
        if (progressClosing) {
          return false;
        }
        queuedProgressText = text;
        queuedProgressRevision += 1;
        if (progressUpdateInFlight) {
          return false;
        }
        const remainingDelayMs = nextProgressMutationAt - Date.now();
        if (remainingDelayMs > 0) {
          scheduleProgressUpdate(remainingDelayMs);
          return false;
        }
        return await flushProgressUpdate();
      },
      deleteCurrent: deleteProgressDraft,
    });
    const cleanupProgressDraft = async (): Promise<void> => {
      progressClosing = true;
      progressDraft.cancel();
      queuedProgressText = undefined;
      if (progressUpdateTimer) {
        clearTimeout(progressUpdateTimer);
        progressUpdateTimer = undefined;
      }
      await progressUpdateInFlight;
      await deleteProgressDraft();
    };
    if (opts.abortSignal?.aborted || monitorReactionShutdownStarted) {
      return ABORTED_INBOUND_MESSAGE;
    }
    const statusReactions = createStatusReactionController({
      enabled: statusReactionConfig.enabled,
      adapter: createZulipStatusReactionAdapter({
        add: addStatusReaction,
        remove: removeStatusReaction,
      }),
      initialEmoji: statusReactionConfig.emojis.queued,
      emojis: statusReactionConfig.emojis,
      timing: statusReactionConfig.timing,
      onError: (err) => {
        runtime.error?.(`zulip: status reaction update failed: ${String(err)}`);
      },
    });
    statusReactions.setQueued();

    const subagentReaction = resolveZulipReactionSpec(statusReactionConfig.subagent);
    const subagentContext = registerZulipSubagentReactionContext({
      requesterSessionKey: String(ctxPayload.SessionKey ?? sessionKey),
      requesterSessionKeyAliases: [sessionKey],
      show: () => addReactionSafe(subagentReaction),
      hide: () => removeReactionSafe(subagentReaction),
    });
    let terminalCleanupTimer: ReturnType<typeof setTimeout> | undefined;
    let reactionLifecycleCancelled = false;
    let statusLifecycleSettled = false;
    let subagentLifecycleSettled = false;
    const releaseReactionCleanupIfSettled = () => {
      if (statusLifecycleSettled && subagentLifecycleSettled && progressMessageIds.size === 0 && !placeholderMessageId) {
        activeReactionCleanups.delete(cancelReactionLifecycle);
      }
    };
    let cleanupTyping = () => {};
    let reactionLifecycleCleanup: Promise<void> | undefined;
    const cancelReactionLifecycle = () => {
      reactionLifecycleCleanup ??= (async () => {
        reactionLifecycleCancelled = true;
        cleanupTyping();
        if (terminalCleanupTimer) {
          clearTimeout(terminalCleanupTimer);
          terminalCleanupTimer = undefined;
        }
        activeReactionCleanups.delete(cancelReactionLifecycle);
        await Promise.allSettled([
          statusReactions.clear(),
          subagentContext.cancel(),
          cleanupProgressDraft(),
          cleanupPlaceholderLifecycle(),
        ]);
      })();
      return reactionLifecycleCleanup;
    };
    activeReactionCleanups.add(cancelReactionLifecycle);
    void subagentContext.closed.then(() => {
      subagentLifecycleSettled = true;
      releaseReactionCleanupIfSettled();
    });
    if (opts.abortSignal?.aborted || monitorReactionShutdownStarted) {
      await cancelReactionLifecycle();
      opts.statusSink?.({ lastInboundAt: Date.now() });
      return ABORTED_INBOUND_MESSAGE;
    }

    const textLimit = core.channel.text.resolveTextChunkLimit(cfg, "zulip", messageAccount.accountId, {
      fallbackLimit: messageAccount.textChunkLimit ?? 4000,
    });
    const tableMode = core.channel.text.resolveMarkdownTableMode({
      cfg,
      channel: "zulip",
      accountId: messageAccount.accountId,
    });

    const typingParams = isDM
      ? { op: "start" as const, type: "direct" as const, to: dmConversation!.userIds }
      : streamId
        ? { op: "start" as const, type: "stream" as const, streamId: Number(streamId), topic }
        : null;

    const typingOwner = typingParams ? connection.claimMonitor(typingParams) : undefined;
    const typingCallbacks = createTypingCallbacks({
      start: async () => {
        if (typingParams) {
          await typingOwner?.start();
        }
      },
      stop: async () => {
        if (typingParams) {
          await typingOwner?.stop();
        }
      },
      onStartError: (err) => {
        logTypingFailure({
          log: logVerboseMessage,
          channel: "zulip",
          target: isDM ? dmTargetIdentity : `stream:${streamId}:${topic}`,
          error: err,
        });
      },
      onStopError: (err) => {
        logTypingFailure({
          log: logVerboseMessage,
          channel: "zulip",
          target: isDM ? dmTargetIdentity : `stream:${streamId}:${topic}`,
          error: err,
        });
      },
    });

    let typingCleaned = false;
    const stopTyping = () => {
      if (typingCleaned) return;
      typingCleaned = true;
      typingCallbacks.onCleanup?.();
    };
    cleanupTyping = () => {
      stopTyping();
      void typingOwner?.close().catch(err => logVerboseMessage(`zulip: typing cleanup failed: ${String(err)}`));
    };
    if (reactionLifecycleCancelled) cleanupTyping();

    if (
      thinkingPlaceholderEnabled &&
      !progressDraftActive &&
      !reactionLifecycleCancelled &&
      !monitorReactionShutdownStarted &&
      !opts.abortSignal?.aborted
    ) {
      placeholderCreationPromise = (async () => {
        try {
          const placeholder = await sendMessageZulip(to, thinkingPlaceholderText, {
            cfg,
            accountId: messageAccount.accountId,
            topic,
          });
          if (placeholder.messageId !== "unknown") {
            placeholderMessageId = placeholder.messageId;
          } else {
            logVerboseMessage("zulip: thinking placeholder send returned no message id");
          }
        } catch (err) {
          logVerboseMessage(`zulip: failed to create thinking placeholder: ${String(err)}`);
        }
      })();
      await placeholderCreationPromise;
      if (reactionLifecycleCancelled || monitorReactionShutdownStarted || opts.abortSignal?.aborted) {
        await cancelReactionLifecycle();
        opts.statusSink?.({ lastInboundAt: Date.now() });
        return ABORTED_INBOUND_MESSAGE;
      }
    }
    let deliveryError: unknown;
    let hasDeliveryError = false;
    const replyTypingCallbacks = {
      ...typingCallbacks,
      onReplyStart: async () => {
        await typingCallbacks.onReplyStart();
        await statusReactions.setThinking();
      },
    };
    const delivery = {
      deliver: async (payload: ReplyPayload) => {
        progressDraft.markFinalReplyStarted();
        await cleanupProgressDraft();
        let deliveredThisPayload = false;
        const mediaUrls = payload.mediaUrls ?? (payload.mediaUrl ? [payload.mediaUrl] : []);
        const hasOutboundMetadata = Boolean(payload.presentation || payload.channelData);
        const rawText = core.channel.text.convertMarkdownTables(payload.text ?? "", tableMode);
        const { text, topic: topicOverride } = extractZulipTopicDirective(rawText);
        const resolvedTopic = topicOverride ? topicOverride.slice(0, 60) : topic;
        if (mediaUrls.length === 0) {
          const chunkMode = core.channel.text.resolveChunkMode(cfg, "zulip", messageAccount.accountId);
          const chunks = core.channel.text.chunkMarkdownTextWithMode(text, textLimit, chunkMode);
          let first = true;
          for (const chunk of chunks.length > 0 ? chunks : [text]) {
            if (!chunk && !(first && hasOutboundMetadata)) {
              continue;
            }
            const replacedPlaceholder =
              first &&
              chunk &&
              !hasOutboundMetadata &&
              resolvedTopic === topic &&
              (await replacePlaceholder(chunk));
            if (replacedPlaceholder) {
              replyDeliveryCommitted = true;
              deliveredReply = true;
              deliveredThisPayload = true;
              first = false;
              continue;
            }
            if (first) {
              await deletePlaceholder(true);
            }
            await runWithZulipQuestionDeliveryContext(
              { authorizedSenderId: senderIdentity, conversation: questionConversation },
              () => sendMessageZulip(to, chunk, {
                cfg,
                accountId: messageAccount.accountId,
                topic: resolvedTopic,
                presentation: first ? payload.presentation : undefined,
                channelData: first ? payload.channelData : undefined,
              }),
            );
            replyDeliveryCommitted = true;
            deliveredReply = true;
            deliveredThisPayload = true;
            first = false;
          }
        } else {
          await deletePlaceholder(true);
          let first = true;
          for (const mediaUrl of mediaUrls) {
            const isFirst = first;
            const caption = isFirst ? text : "";
            await runWithZulipQuestionDeliveryContext(
              { authorizedSenderId: senderIdentity, conversation: questionConversation },
              () => sendMessageZulip(to, caption, {
                cfg,
                accountId: messageAccount.accountId,
                mediaUrl,
                topic: resolvedTopic,
                presentation: isFirst ? payload.presentation : undefined,
                channelData: isFirst ? payload.channelData : undefined,
              }),
            );
            replyDeliveryCommitted = true;
            deliveredReply = true;
            deliveredThisPayload = true;
            first = false;
          }
        }
        if (deliveredThisPayload) {
          progressDraft.markFinalReplyDelivered();
          opts.statusSink?.({ lastOutboundAt: Date.now() });
        }
      },
      onError: (err: unknown) => {
        if (!hasDeliveryError) {
          deliveryError = err;
          hasDeliveryError = true;
        }
        runtime.error?.(`zulip reply failed: ${String(err)}`);
      },
    };

    let dispatchError: unknown;
    let dispatched = false;
    let dispatchResult:
      | {
          queuedFinal?: boolean;
          counts?: Partial<Record<"tool" | "block" | "final", number>>;
          failedCounts?: Partial<Record<"tool" | "block" | "final", number>>;
          settledReceipt?: {
            counts?: Partial<Record<"tool" | "block" | "final", {
              delivered?: number;
              deliveredNotVisible?: number;
              cancelled?: number;
              failedBeforeSend?: number;
              failedAfterSend?: number;
            }>>;
            anyVisibleDelivered?: boolean;
            hasPendingDelivery?: true;
          };
          sendPolicyDenied?: boolean;
          observedReplyDelivery?: boolean;
          deferredToActiveRun?: "steer" | "followup";
          noVisibleReplyFallbackEligible?: boolean;
          noVisibleReplyFallbackDelivered?: boolean;
          deliberateSilentTerminalReply?: boolean;
          beforeAgentRunBlocked?: boolean;
        }
      | undefined;
    try {
      options.releaseSlot?.();
      const turnResult = await subagentContext.run(() =>
        core.channel.inbound.dispatch({
          cfg,
          channel: "zulip",
          accountId: route.accountId,
          route: { agentId: route.agentId, sessionKey },
          ctxPayload,
          record: {
            updateLastRoute: {
              sessionKey,
              channel: "zulip",
              to,
              accountId: route.accountId,
              ...(isDM ? {} : { threadId: topic }),
            },
            onRecordError: (err) => {
              runtime.error?.(`zulip: inbound session recording failed: ${String(err)}`);
            },
          },
          delivery,
          replyPipeline: { typingCallbacks: replyTypingCallbacks },
          dispatcherOptions: { propagateRetryableNoSendFailure: true },
          replyOptions: {
            disableBlockStreaming:
              typeof messageAccount.blockStreaming === "boolean" ? !messageAccount.blockStreaming : undefined,
            abortSignal: opts.abortSignal,
            allowToolLifecycleWhenProgressHidden:
              statusReactionConfig.enabled || progressDraftActive ? true : undefined,
            suppressDefaultToolProgressMessages:
              progressDraft.suppressDefaultToolProgressMessages || undefined,
            narrationHideCommandText: narrationHideCommandText || undefined,
            commentaryProgressEnabled: progressDraft.commentaryProgressEnabled || undefined,
            progressPreambleEnabled: progressDraftActive ? true : undefined,
            reasoningPayloadsEnabled: progressDraftActive ? true : undefined,
            isProgressDraftVisible: progressDraftActive ? () => progressDraft.isVisible : undefined,
            onNarrationUpdate: progressDraftActive && resolveChannelStreamingProgressNarration(messageAccount.config)
              ? async (payload) => {
                  await progressDraft.pushNarrationProgress(payload.text);
                }
              : undefined,
            onToolStart: async (payload) => {
              const visible = await progressDraft.pushToolEvent(payload);
              if (payload.phase === "end") {
                statusReactions.cancelPending();
                await statusReactions.setThinking();
                return visible;
              }
              await statusReactions.setTool(payload.name);
              return visible;
            },
            onToolResult: async () => await progressDraft.noteActivity(),
            onItemEvent: async (payload) => {
              const preambleVisible = await progressDraft.pushPreambleHeadline(payload.progressText, {
                itemId: payload.itemId,
              });
              if (payload.kind === "preamble" || payload.kind === "commentary") {
                return await progressDraft.pushCommentaryProgress(payload.progressText, {
                  itemId: payload.itemId,
                });
              }
              const itemVisible = await progressDraft.pushItemEvent(payload);
              return preambleVisible || itemVisible;
            },
            onPlanUpdate: async (payload) =>
              payload.phase === "update"
                ? await progressDraft.pushPlanProgress(payload.steps, {
                    explanation: payload.explanation,
                  })
                : false,
            onReasoningStream: async (payload) =>
              await progressDraft.pushReasoningProgress(payload.text, {
                snapshot: payload.isReasoningSnapshot === true,
              }),
            onReasoningProgress: async () => {
              await progressDraft.noteActivity();
            },
            onReasoningEnd: async () => {
              progressDraft.resetReasoningProgress();
              return false;
            },
            onAssistantMessageStart: async () => {
              progressDraft.resetReasoningProgress();
              return false;
            },
            onApprovalEvent: async (payload) => await progressDraft.pushApprovalEvent(payload),
            onCommandOutput: async (payload) =>
              await progressDraft.pushCommandOutputEvent(payload),
            onPatchSummary: async (payload) => await progressDraft.pushPatchEvent(payload),
            onCompactionStart: async () => {
              await statusReactions.setCompacting();
              await progressDraft.pushToolEvent({ name: "compaction", phase: "start" });
            },
            onCompactionEnd: async () => {
              statusReactions.cancelPending();
              await statusReactions.setThinking();
              await progressDraft.pushToolEvent({ name: "compaction", phase: "end" });
            },
          },
          messageId,
          log: logChannelTurnDiagnostic,
        }),
      );
      logChannelTurnResultDiagnostic(turnResult);
      dispatched = turnResult.dispatched;
      dispatchResult = turnResult.dispatched ? turnResult.dispatchResult : undefined;
    } catch (err) {
      dispatchError = err;
      runtime.error?.(`zulip reply failed: ${String(err)}`);
    }
    if (dispatchError === undefined && hasDeliveryError) {
      dispatchError = deliveryError;
    }

    const settledReceipt = dispatchResult?.settledReceipt;
    const settledFinal = settledReceipt?.counts?.final;
    const settledFinalFailedBeforeSend = settledFinal?.failedBeforeSend ?? 0;
    const settledFinalFailedAfterSend = settledFinal?.failedAfterSend ?? 0;
    replyDeliveryCommitted ||=
      settledReceipt?.anyVisibleDelivered === true ||
      settledFinalFailedAfterSend > 0 ||
      settledReceipt?.hasPendingDelivery === true;
    const abortOutcome = () =>
      replyDeliveryCommitted ? undefined : ABORTED_INBOUND_MESSAGE;

    if (reactionLifecycleCancelled || opts.abortSignal?.aborted) {
      await cleanupProgressDraft();
      await deletePlaceholder();
      await cancelReactionLifecycle();
      opts.statusSink?.({ lastInboundAt: Date.now() });
      return abortOutcome();
    }

    stopTyping();
    await typingOwner?.stop().catch(err => logVerboseMessage(`zulip: typing stop failed: ${String(err)}`));
    await subagentContext.finish();
    cleanupTyping();
    await typingOwner?.close().catch(() => {});
    if (reactionLifecycleCancelled || opts.abortSignal?.aborted) {
      await cleanupProgressDraft();
      await deletePlaceholder();
      await cancelReactionLifecycle();
      opts.statusSink?.({ lastInboundAt: Date.now() });
      return abortOutcome();
    }
    const finalDeliveryFailed =
      (dispatchResult?.failedCounts?.final ?? 0) > 0 ||
      settledFinalFailedBeforeSend > 0 ||
      settledFinalFailedAfterSend > 0 ||
      settledReceipt?.hasPendingDelivery === true;
    const terminalError = Boolean(dispatchError) || finalDeliveryFailed;
    progressDraft.markFinalReplyDelivered();
    await cleanupProgressDraft();
    if (placeholderMessageId) {
      const cancelled = dispatchError instanceof Error && dispatchError.name === "AbortError";
      if (!terminalError || cancelled || deliveredReply || replyDeliveryCommitted) {
        await deletePlaceholder();
      } else {
        const errorFeedbackCommitted = await replacePlaceholder(thinkingPlaceholderErrorText);
        if (errorFeedbackCommitted) {
          replyDeliveryCommitted = true;
          opts.statusSink?.({ lastOutboundAt: Date.now() });
        } else {
          await deletePlaceholder();
        }
      }
    } else if (
      dispatchError &&
      !(dispatchError instanceof Error && dispatchError.name === "AbortError") &&
      placeholderRemovedForDelivery &&
      !deliveredReply &&
      !replyDeliveryCommitted
    ) {
      try {
        await sendMessageZulip(to, thinkingPlaceholderErrorText, {
          cfg,
          accountId: messageAccount.accountId,
          topic,
        });
        core.channel.activity.record({
          channel: "zulip",
          accountId: messageAccount.accountId,
          direction: "outbound",
        });
        replyDeliveryCommitted = true;
        opts.statusSink?.({ lastOutboundAt: Date.now() });
      } catch (err) {
        logVerboseMessage(`zulip: failed to send thinking placeholder error: ${String(err)}`);
      }
    }
    const retryableNoDelivery = terminalError && !replyDeliveryCommitted;
    const emptyTurn = dispatched && dispatchResult?.noVisibleReplyFallbackEligible === true &&
      !terminalError && !deliveredReply && !replyDeliveryCommitted &&
      !dispatchResult?.observedReplyDelivery && !dispatchResult?.noVisibleReplyFallbackDelivered &&
      !dispatchResult?.deliberateSilentTerminalReply && !dispatchResult?.deferredToActiveRun &&
      !dispatchResult?.sendPolicyDenied && !dispatchResult?.beforeAgentRunBlocked;
    if (emptyTurn) {
      runtime.log?.("zulip: warning: dispatched turn completed without a visible reply or intentional silence");
    }
    if (terminalError || emptyTurn) {
      await statusReactions.setError();
    } else {
      await statusReactions.setDone();
    }
    if (reactionLifecycleCancelled || opts.abortSignal?.aborted) {
      await cleanupProgressDraft();
      await deletePlaceholder();
      await cancelReactionLifecycle();
      opts.statusSink?.({ lastInboundAt: Date.now() });
      return abortOutcome();
    }
    if (messageAccount.config.reactions?.clearOnFinish !== false) {
      const terminalHoldMs = terminalError || emptyTurn
        ? (statusReactionConfig.timing?.errorHoldMs ?? DEFAULT_TIMING.errorHoldMs)
        : (statusReactionConfig.timing?.doneHoldMs ?? DEFAULT_TIMING.doneHoldMs);
      terminalCleanupTimer = setTimeout(() => {
        terminalCleanupTimer = undefined;
        if (reactionLifecycleCancelled) {
          return;
        }
        void statusReactions.clear().finally(() => {
          statusLifecycleSettled = true;
          releaseReactionCleanupIfSettled();
        });
      }, terminalHoldMs);
      terminalCleanupTimer.unref?.();
    } else {
      statusLifecycleSettled = true;
      releaseReactionCleanupIfSettled();
    }

    opts.statusSink?.({ lastInboundAt: Date.now() });
    if (retryableNoDelivery) {
      return RETRYABLE_INBOUND_MESSAGE;
    }
    return terminalError ? undefined : HANDLED_INBOUND_MESSAGE;
  };

  // Register event queue
  const streams = account.streams ?? ["*"];
  const registrationStreams = zulipStreamOverridesExpandLegacySelection({
    streams: account.streams,
    streamOverrides: account.config.streamOverrides,
  }) ? ["*"] : streams;
  const durableInboundJournal = (() => {
    try {
      return createZulipDurableInboundReceiveJournal(account.accountId, durableInboundIdentity, runtime.log);
    } catch (err) {
      logVerboseMessage(`zulip: durable inbound receive journal unavailable: ${String(err)}`);
      return undefined;
    }
  })();
  const pendingReceiveCheckpoints = new Set<Promise<void>>();
  if (!accountCapacityWarningLogged && listZulipAccountIds(cfg).filter(accountId => resolveZulipAccount({ cfg, accountId }).enabled).length > 10) {
    accountCapacityWarningLogged = true;
    runtime.error?.("zulip: configured accounts exceed the 10-account capacity of zulip.queue-checkpoint.v1 and zulip.reaction-triggers.v1; excess accounts may lose queue continuity or have reaction admissions rejected");
  }
  const reactionLedger = openCompatibleKeyedStore<{ keys: string[]; pendingAdmissions?: string[] }>(core.state, {
    namespace: "zulip.reaction-triggers.v1", maxEntries: 10, overflowPolicy: "reject-new",
  });
  if (account.config.reactionTriggers?.enabled && (!durableInboundJournal || !hasAtomicMutations(reactionLedger))) {
    throw new Error("reactionTriggers requires durable ingress and atomic plugin state updates");
  }
  const registration = {
    eventTypes: ["message", "reaction", ...(account.config.questions?.widget === "poll" ||
      listZulipAccountIds(cfg).some(id => resolveZulipAccount({ cfg, accountId: id }).config.questions?.widget === "poll")
      ? ["submessage"] : [])],
    streams: registrationStreams,
    idleTimeoutSeconds: account.config.eventQueue?.idleTimeoutSeconds,
  };
  const checkpointStore = openZulipQueueCheckpoint(core.state, account.accountId);
  let continuityMode: "resumable" | "non-resumable" = process.env.OPENCLAW_ALLOW_MULTI_GATEWAY !== "1" &&
    checkpointStore && durableInboundJournal?.rawReadsAvailable ? "resumable" : "non-resumable";
  if (continuityMode === "non-resumable") runtime.log?.("zulip: queue continuity non-resumable (requires single gateway, durable checkpoint and raw ingress reads)");
  const checkpointIdentity = { version: 1 as const, realmOrigin: new URL(baseUrl).origin, botUserId: String(botUserId),
    registrationFingerprint: fingerprintZulipQueueRegistration(registration) };
  let savedCheckpoint = continuityMode === "resumable" ? await checkpointStore!.load() : undefined;
  if (continuityMode === "non-resumable" && checkpointStore) await checkpointStore.disable();
  const matchingCheckpoint = savedCheckpoint && savedCheckpoint.realmOrigin === checkpointIdentity.realmOrigin &&
    savedCheckpoint.botUserId === checkpointIdentity.botUserId && savedCheckpoint.registrationFingerprint === checkpointIdentity.registrationFingerprint;
  if (matchingCheckpoint) setZulipEditLimit(account.accountId, client.baseUrl, zulipEditLimit(savedCheckpoint!.realmMessageContentEditLimitSeconds));
  const queue = matchingCheckpoint ? savedCheckpoint! : await registerZulipQueue(client, registration, account.accountId);
  opts.statusSink?.({ connected: true, lastConnectedAt: Date.now() });
  let queueId = queue.queueId;
  const connection = new ZulipConnection(account.accountId, client, opts.getConfig ?? (() => cfg), opts.abortSignal, cfg);
  let lastEventId = queue.lastEventId;
  let pollBackoffMs = 0;
  let persistingStoppedBatch = false;
  let unsavedPrefixEvents = 0;
  let checkpointFailures = 0;
  const saveCheckpoint = async (): Promise<boolean> => {
    if (continuityMode !== "resumable") return true;
    if (savedCheckpoint?.queueId === queueId && savedCheckpoint.lastEventId === lastEventId &&
      savedCheckpoint.realmOrigin === checkpointIdentity.realmOrigin && savedCheckpoint.botUserId === checkpointIdentity.botUserId &&
      savedCheckpoint.registrationFingerprint === checkpointIdentity.registrationFingerprint) return true;
    while (!opts.abortSignal?.aborted) {
      try {
        const limit = getZulipEditLimit(account.accountId, client.baseUrl);
        const value = { ...checkpointIdentity, queueId, lastEventId, ...(limit === undefined ? {} : { realmMessageContentEditLimitSeconds: limit }) };
        await checkpointStore!.save(value, savedCheckpoint?.queueId);
        savedCheckpoint = value;
        unsavedPrefixEvents = 0;
        checkpointFailures = 0;
        return true;
      } catch (error) {
        runtime.error?.(`zulip: queue checkpoint save failed; admissions paused: ${String(error)} (account=${account.accountId}, namespace=zulip.queue-checkpoint.v1, account capacity=10)`);
        checkpointFailures++;
        if (checkpointFailures >= 5) {
          try { await checkpointStore!.disable(); }
          catch (cause) { throw new Error("Queue checkpoint invalidation failed; acknowledgment remains paused", { cause }); }
          continuityMode = "non-resumable";
          runtime.error?.("zulip: queue checkpoint failed five times; switching to non-resumable mode for this run");
          return false;
        }
        await delay(Math.min(30000, 1000 * 2 ** (checkpointFailures - 1)), opts.abortSignal);
      }
    }
    return false;
  };
  await saveCheckpoint();
  const replaceQueue = async () => {
    runtime.log?.("zulip: queue expired, gap unrecovered in Phase A; re-registering");
    const replacement = await registerZulipQueue(client, registration, account.accountId);
    opts.statusSink?.({ connected: true, lastConnectedAt: Date.now() });
    queueId = replacement.queueId;
    lastEventId = replacement.lastEventId;
    await saveCheckpoint();
    runtime.log?.(`zulip event queue re-registered: ${queueId}`);
  };

  runtime.log?.(`zulip event queue registered: ${queueId}`);

  const resetPollBackoff = () => {
    pollBackoffMs = 0;
  };

  const completeDurableInboundMessage = async (
    durableId: string | undefined,
    metadata: ZulipDurableInboundMetadata | undefined,
  ): Promise<void> => {
    if (!durableInboundJournal || !durableId) {
      return;
    }
    await durableInboundJournal.complete(
      durableId,
      metadata?.queueEventId !== undefined
        ? { metadata: { queueEventId: metadata.queueEventId } }
        : undefined,
    );
  };
  const handledReadBatcher = createZulipReadBatcher(client);

  const markHandledInboundMessageRead = async (message: ZulipMessage): Promise<void> => {
    const currentAccount = opts.getConfig
      ? await resolveZulipRuntimeAccount({ cfg: opts.getConfig(), accountId: account.accountId })
      : account;
    if (currentAccount.config.markHandledRead !== true) {
      logHandledReadDiagnostic("disabled");
      return;
    }
    const messageId = String(message.id ?? "");
    if (!messageId) {
      logHandledReadDiagnostic("missing_id");
      return;
    }
    if (message.flags?.includes("read")) {
      logHandledReadDiagnostic("already_read");
      return;
    }
    try {
      logHandledReadDiagnostic("attempted");
      await handledReadBatcher.markRead(messageId);
      logHandledReadDiagnostic("succeeded");
      logVerboseMessage(`zulip: marked handled inbound message ${messageId} read`);
    } catch (err) {
      logHandledReadDiagnostic("failed");
      runtime.error?.(`zulip: failed to mark handled inbound message ${messageId} read: ${String(err)}`);
    }
  };

  const deliverDurableInboundMessage = async (
    durableId: string | undefined,
    message: ZulipMessage,
    metadata?: ZulipDurableInboundMetadata,
    options: {
      replay?: boolean;
      streamDecision?: InboundStreamDecision;
      replayReceivedAt?: number;
      acceptInbound?: () => Promise<InboundAdmission>;
      durableAccepted?: () => boolean;
      releaseSlot?: () => void;
    } = {},
  ): Promise<"settled" | "pending-delivery" | "pending-completion" | "pending-completion-handled"> => {
    try {
      const outcome = await handleMessage(message, {
        skipRecentDedupe: options.replay,
        replay: options.replay,
        streamDecision: options.streamDecision,
        replayReceivedAt: options.replayReceivedAt,
        acceptInbound: options.acceptInbound,
        releaseSlot: options.releaseSlot,
      });
      if (outcome === DEFERRED_INBOUND_MESSAGE) return "pending-delivery";
      if (outcome === ABORTED_INBOUND_MESSAGE && options.acceptInbound && options.durableAccepted?.() !== true) {
        await options.acceptInbound();
      }
      const manageDurableRecord =
        Boolean(durableId) &&
        (!options.acceptInbound || options.durableAccepted?.() === true);
      if (outcome === ABORTED_INBOUND_MESSAGE) {
        if (durableInboundJournal && durableId && manageDurableRecord) {
          await durableInboundJournal.release(durableId, {
            lastError: "Zulip monitor stopped before delivery",
          });
        }
        return "pending-delivery";
      }
      if (outcome === RETRYABLE_INBOUND_MESSAGE) {
        if (durableInboundJournal && durableId && manageDurableRecord) {
          await durableInboundJournal.release(durableId, {
            lastError: "Zulip reply delivery failed before any visible response",
          });
        }
        return "pending-delivery";
      }
      if (outcome === RETRYABLE_STREAM_POLICY) {
        if (durableInboundJournal && durableId && manageDurableRecord) {
          await durableInboundJournal.release(durableId, {
            lastError: "Zulip stream metadata unavailable during durable replay",
          });
        }
        return "pending-delivery";
      }
      if (manageDurableRecord) {
        logHandledReadDiagnostic(
          outcome === HANDLED_INBOUND_MESSAGE ? "delivery_handled" : "delivery_unhandled",
        );
        try {
          await completeDurableInboundMessage(durableId, metadata);
        } catch (err) {
          runtime.error?.(`zulip: durable inbound completion failed: ${String(err)}`);
          return outcome === HANDLED_INBOUND_MESSAGE
            ? "pending-completion-handled"
            : "pending-completion";
        }
        if (outcome === HANDLED_INBOUND_MESSAGE) {
          await markHandledInboundMessageRead(message);
        }
      }
      return "settled";
    } catch (err) {
      if (err instanceof ZulipAbortPreservationError) throw err;
      if (
        durableInboundJournal &&
        durableId &&
        options.acceptInbound &&
        options.durableAccepted?.() !== true
      ) {
        await options.acceptInbound();
      }
      if (
        durableInboundJournal &&
        durableId &&
        (!options.acceptInbound || options.durableAccepted?.() === true)
      ) {
        await durableInboundJournal.release(durableId, {
          lastError: String(err),
        });
      }
      runtime.error?.(`zulip message handler failed: ${String(err)}`);
      return "pending-delivery";
    }
  };

  const deferredDurableReplayIds = new Set<string>();
  const deferredDurableCompletionIds = new Set<string>();
  const deferredDurableHandledIds = new Set<string>();
  const deferredDurableRetryState = new Map<
    string,
    { delayMs: number; nextAttemptAt: number }
  >();
  let deferredDurableReplayTask: Promise<void> | undefined;
  let wakeDeferredDurableReplay: (() => void) | undefined;
  const waitForDeferredDurableReplay = (ms: number): Promise<void> => {
    if (opts.abortSignal?.aborted || ms <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        opts.abortSignal?.removeEventListener("abort", finish);
        if (wakeDeferredDurableReplay === finish) {
          wakeDeferredDurableReplay = undefined;
        }
        resolve();
      };
      wakeDeferredDurableReplay = finish;
      opts.abortSignal?.addEventListener("abort", finish, { once: true });
      timer = setTimeout(finish, ms);
      timer.unref?.();
    });
  };
  const deferDurableReplayRetry = (durableId: string) => {
    const current = deferredDurableRetryState.get(durableId) ?? {
      delayMs: 250,
      nextAttemptAt: 0,
    };
    deferredDurableRetryState.set(durableId, {
      delayMs: Math.min(30000, current.delayMs * 2),
      nextAttemptAt: Date.now() + current.delayMs,
    });
    deferredDurableReplayIds.delete(durableId);
    deferredDurableReplayIds.add(durableId);
  };
  const startDeferredDurableReplay = () => {
    if (
      deferredDurableReplayTask ||
      !durableInboundJournal ||
      opts.abortSignal?.aborted ||
      deferredDurableReplayIds.size === 0
    ) {
      return;
    }
    const replayTask = (async () => {
      while (!opts.abortSignal?.aborted && deferredDurableReplayIds.size > 0) {
        const now = Date.now();
        let durableId: string | undefined;
        let waitMs = Number.POSITIVE_INFINITY;
        for (const candidateId of deferredDurableReplayIds) {
          const nextAttemptAt =
            deferredDurableRetryState.get(candidateId)?.nextAttemptAt ?? 0;
          if (nextAttemptAt <= now) {
            durableId = candidateId;
            break;
          }
          waitMs = Math.min(waitMs, nextAttemptAt - now);
        }
        if (!durableId) {
          await waitForDeferredDurableReplay(waitMs);
          continue;
        }
        try {
          const pending = await durableInboundJournal.pending();
          const record = pending.find((entry) => entry.id === durableId);
          if (record) {
            let disposition:
              | "settled"
              | "pending-delivery"
              | "pending-completion"
              | "pending-completion-handled";
            if (deferredDurableCompletionIds.has(durableId)) {
              await completeDurableInboundMessage(record.id, record.metadata);
              if (deferredDurableHandledIds.has(durableId)) {
                const payload = record.payload as ZulipDurableInboundPayload;
                await markHandledInboundMessageRead(
                  deserializeZulipDurableInboundMessage<ZulipMessage>(payload.message),
                );
              }
              disposition = "settled";
            } else {
              const payload = record.payload as ZulipDurableInboundPayload;
              const releaseSlot = await acquireMessageSlot();
              if (!releaseSlot) break;
              try {
                disposition = await deliverDurableInboundMessage(
                  record.id,
                  deserializeZulipDurableInboundMessage<ZulipMessage>(payload.message),
                  record.metadata,
                  { replay: true, replayReceivedAt: payload.receivedAt ?? record.receivedAt, releaseSlot },
                );
              } finally {
                releaseSlot();
              }
            }
            if (disposition !== "settled") {
              if (
                disposition === "pending-completion" ||
                disposition === "pending-completion-handled"
              ) {
                deferredDurableCompletionIds.add(durableId);
                if (disposition === "pending-completion-handled") {
                  deferredDurableHandledIds.add(durableId);
                }
              }
              deferDurableReplayRetry(durableId);
              continue;
            }
          }
          deferredDurableReplayIds.delete(durableId);
          heldApprovalReplayIds.delete(durableId);
          deferredDurableCompletionIds.delete(durableId);
          deferredDurableHandledIds.delete(durableId);
          deferredDurableRetryState.delete(durableId);
        } catch (err) {
          runtime.error?.(`zulip: deferred durable replay failed: ${String(err)}`);
          deferDurableReplayRetry(durableId);
        }
      }
    })();
    deferredDurableReplayTask = replayTask;
    activeMessageTasks.add(replayTask);
    void replayTask.finally(() => {
      activeMessageTasks.delete(replayTask);
      if (deferredDurableReplayTask === replayTask) {
        deferredDurableReplayTask = undefined;
      }
      startDeferredDurableReplay();
    });
  };
  const schedulePendingDurableReplay = (durableId: string) => {
    deferredDurableReplayIds.add(durableId);
    if (!deferredDurableRetryState.has(durableId)) {
      deferredDurableRetryState.set(durableId, { delayMs: 250, nextAttemptAt: 0 });
    }
    wakeDeferredDurableReplay?.();
    startDeferredDurableReplay();
  };
  const schedulePendingDurableCompletion = (durableId: string, handled: boolean) => {
    deferredDurableCompletionIds.add(durableId);
    if (handled) {
      deferredDurableHandledIds.add(durableId);
    }
    schedulePendingDurableReplay(durableId);
  };

  const processMessage = async (
    message: ZulipMessage,
    queueEventId: number | undefined,
    streamResolution: InboundStreamResolution | undefined,
    onReceiveCheckpoint: (result?: InboundAdmission) => void,
    releaseSlot: () => void,
  ): Promise<void> => {
    const messageId = String(message.id ?? "");
    if (message.reactionTriggerKey && (!durableInboundJournal || !hasAtomicMutations(reactionLedger))) {
      runtime.error?.("zulip: reaction continuation requires durable ingress and atomic plugin state updates");
      return;
    }
    const metadata: ZulipDurableInboundMetadata | undefined =
      queueEventId !== undefined ? { queueEventId } : undefined;
    let durableId: string | undefined;
    let durableAccepted = false;
    let acceptInbound: (() => Promise<InboundAdmission>) | undefined;
    if (durableInboundJournal && messageId) {
      const acceptedDurableId = createZulipDurableInboundMessageId({
        accountId: account.accountId,
        identity: durableInboundIdentity,
        messageId: message.reactionTriggerKey ?? messageId,
      });
      durableId = acceptedDurableId;
      acceptInbound = async (): Promise<InboundAdmission> => {
        let reactionClaimed = false;
        try {
          const accepted = await durableInboundJournal.accept(
            acceptedDurableId,
            {
              message: serializeZulipDurableInboundMessage(message),
              receivedAt: Date.now(),
            },
            {
              ...(metadata ? { metadata } : {}),
              receivedAt:
                typeof message.timestamp === "number" ? message.timestamp * 1000 : Date.now(),
            },
            message.reactionTriggerKey ? async () => {
              reactionClaimed = await claimReactionTrigger(reactionLedger!, bindingScope(client) + ":" + account.accountId, message.reactionTriggerKey!, true);
              return reactionClaimed;
            } : undefined,
          );
          if (accepted.kind === "full") {
            onReceiveCheckpoint("deferred");
            if (opts.abortSignal?.aborted || monitorReactionShutdownStarted) throw new ZulipAbortPreservationError("ingress full");
            return "deferred";
          }
          durableAccepted = accepted.kind === "accepted";
          if (message.reactionTriggerKey && reactionClaimed) {
            try {
              await finishReactionTriggerAdmission(reactionLedger!, bindingScope(client) + ":" + account.accountId, message.reactionTriggerKey);
            } catch (err) {
              if (accepted.kind === "accepted" || accepted.kind === "pending") schedulePendingDurableReplay(acceptedDurableId);
              throw err;
            }
            if (accepted.kind === "pending") schedulePendingDurableReplay(acceptedDurableId);
          }
          if (
            accepted.kind === "pending" &&
            "retryInProcess" in accepted &&
            accepted.retryInProcess === true
          ) {
            schedulePendingDurableReplay(acceptedDurableId);
          }
          onReceiveCheckpoint();
          return durableAccepted ? "admitted" : "duplicate";
        } catch (err) {
          if (opts.abortSignal?.aborted || monitorReactionShutdownStarted) {
            throw new ZulipAbortPreservationError(err);
          }
          if (continuityMode === "resumable" || message.reactionTriggerKey) {
            runtime.error?.(`zulip: durable inbound deferred: ${String(err)}`);
            onReceiveCheckpoint("deferred");
            return "deferred";
          }
          runtime.log?.(`zulip: failed persisting durable inbound; delivering live: ${String(err)}`);
          return "admitted";
        }
      };
    }

    let streamDecision: InboundStreamDecision | typeof RETRYABLE_STREAM_POLICY | undefined;
    try {
      if (streamResolution?.ok === false) {
        throw streamResolution.error;
      }
      streamDecision = streamResolution?.ok
        ? streamResolution.decision
        : await resolveInboundStreamDecision(message);
    } catch (err) {
      if (acceptInbound) {
        await acceptInbound();
      }
      if (durableInboundJournal && durableId && durableAccepted) {
        await durableInboundJournal.release(durableId, { lastError: String(err) });
      }
      runtime.error?.(`zulip ingress policy evaluation failed: ${String(err)}`);
      return;
    }
    if (streamDecision === RETRYABLE_STREAM_POLICY) {
      onReceiveCheckpoint("deferred");
      return;
    }
    if (streamDecision && !streamDecision.accepted) {
      logRejectedStreamDecision(
        streamDecision,
        message.sender_email?.trim() || String(message.sender_id ?? ""),
      );
      return;
    }

    const disposition = await deliverDurableInboundMessage(durableId, message, metadata, {
      streamDecision,
      acceptInbound,
      durableAccepted: () => durableAccepted,
      releaseSlot,
    });
    if (
      (disposition === "pending-completion" || disposition === "pending-completion-handled") &&
      durableId
    ) {
      schedulePendingDurableCompletion(
        durableId,
        disposition === "pending-completion-handled",
      );
    }
  };

  const handleMonitorAbort = () => {
    void cleanupActiveReactionLifecycles();
  };
  opts.abortSignal?.addEventListener("abort", handleMonitorAbort, { once: true });

  const replayPendingDurableInboundMessages = async (): Promise<void> => {
    if (!durableInboundJournal) {
      return;
    }
    const pending = await durableInboundJournal.pending();
    for (const record of pending) {
      if (opts.abortSignal?.aborted) {
        break;
      }
      const payload = record.payload as ZulipDurableInboundPayload;
      const releaseSlot = await acquireMessageSlot();
      if (!releaseSlot) break;
      let disposition;
      try {
        disposition = await deliverDurableInboundMessage(
          record.id,
          deserializeZulipDurableInboundMessage<ZulipMessage>(payload.message),
          record.metadata,
          { replay: true, replayReceivedAt: payload.receivedAt ?? record.receivedAt, releaseSlot },
        );
      } finally {
        releaseSlot();
      }
      if (disposition === "pending-delivery" && heldApprovalReplayIds.has(record.id)) {
        schedulePendingDurableReplay(record.id);
      }
      if (
        disposition === "pending-completion" ||
        disposition === "pending-completion-handled"
      ) {
        schedulePendingDurableCompletion(
          record.id,
          disposition === "pending-completion-handled",
        );
      }
    }
  };

  activeMonitorReactionCleanups.add(cleanupActiveReactionLifecycles);
  try {
    startDurableBindings();
    const reconcile = async (operation: () => Promise<void>) => {
      try { await operation(); } catch (error) { runtime.error?.(`zulip: durable binding reconciliation failed (retained for retry): ${String(error)}`); }
    };
    await reconcile(() => zulipProgressCards.restore({ accountId: account.accountId, client, logDebug: logVerboseMessage, enabled: () => !opts.abortSignal?.aborted && resolveZulipAccount({ cfg: opts.getConfig?.() ?? cfg, accountId: account.accountId }).config.progressCard?.enabled === true, activeEmoji: () => resolveZulipAccount({ cfg: opts.getConfig?.() ?? cfg, accountId: account.accountId }).config.progressCard?.activeEmoji }));
    await reconcile(async () => {
    for (const { key, record } of await durableBindings.records(account.accountId, client)) {
      if (record.kind !== "draft") continue;
      await deleteZulipMessage(client, { messageId: record.messageId });
      await durableBindings.remove(key, record);
    }
    });
    await reconcile(() => zulipQuestionZformStore.restore({ cfg, accountId: account.accountId, client, hostVersion: core.version }));
    const approvalObserver = await startZulipApprovalObserver({
      cfg, getConfig: opts.getConfig, accountId: account.accountId, zulipClient: client, abortSignal: opts.abortSignal,
      onUnavailable: () => { approvalRestorationReady = false; },
      onWarning: (message) => runtime.log?.(`warning: ${message}`),
      onRestored: () => {
        approvalRestorationReady = true;
        for (const id of heldApprovalReplayIds) {
          deferredDurableRetryState.delete(id);
          schedulePendingDurableReplay(id);
        }
      },
      onError: (error) => runtime.error?.(`zulip: approval terminal observer failed: ${String(error)}`),
    });
    stopApprovalObserver = approvalObserver;
    approvalRestorationReady = await approvalObserver.restorationReady || approvalRestorationReady;

    await replayPendingDurableInboundMessages();

    // Long-poll at 90s — nginx proxy_read_timeout is now 120s
    while (!opts.abortSignal?.aborted) {
      // The next poll acknowledges lastEventId; wait for receive admission, not agent completion.
      await Promise.all(Array.from(pendingReceiveCheckpoints));
      if (abortedMessagePreservationFailed) throw abortedMessagePreservationError;
      if (opts.abortSignal?.aborted) break;
      if (!await saveCheckpoint()) continue;
      let pollingRequest = true;
      try {
        connection.polling = true;
        const response = await getZulipEventsWithRetry(client, {
          queueId,
          lastEventId,
          timeoutMs: 90000,
          retryBaseDelayMs: 1000,
          signal: opts.abortSignal,
          dontBlock: false,
          onHealthChanged: healthy => { connection.polling = healthy; },
        });
        pollingRequest = false;

        if (response.result === "error") {
          connection.polling = false;
          const msg = response.msg ?? "";
          const isBadQueue =
            response.code === "BAD_EVENT_QUEUE_ID" || (!response.code && msg.toLowerCase().includes("bad event queue"));
          if (isBadQueue) {
            await replaceQueue();
            resetPollBackoff();
            continue;
          }
          throw new Error(`Zulip events error: ${response.msg}`);
        }

        const events = response.events ?? [];
        runtime.log?.(`zulip: poll ok, ${events.length} events, lastEventId=${lastEventId}`);
        opts.statusSink?.({
          connected: true,
          lastConnectedAt: Date.now(),
        });

        if (events.length === 0) {
          await delay(200, opts.abortSignal);
        }

        resetPollBackoff();

        const ledger: { eventId: number | undefined; state: "unresolved" | "resolved" }[] = [];
        let prefixIndex = 0;
        let batchDeferred = false;
        const advancePrefix = () => {
          while (ledger[prefixIndex]?.state === "resolved") {
            const item = ledger[prefixIndex++]!;
            if (item.eventId !== undefined) lastEventId = item.eventId;
            unsavedPrefixEvents++;
          }
        };

        // Non-resumable hosts still preserve eligible messages through the shared broker.
        const persistStoppedBatch = async (fromIndex: number) => {
          if (!durableInboundJournal || continuityMode === "resumable") return;
          persistingStoppedBatch = true;
          for (const pendingEvent of events.slice(fromIndex)) {
            if (pendingEvent.type !== "message" || !pendingEvent.message) continue;
            const pendingMessage = pendingEvent.flags
              ? { ...pendingEvent.message, flags: [...pendingEvent.flags] }
              : pendingEvent.message;
            const messageId = String(pendingMessage.id ?? "");
            if (!messageId) continue;
            const eventId = Number(pendingEvent.id);
            let full = false;
            await handleMessage(pendingMessage, { preserveOnly: true, skipRecentDedupe: true, acceptInbound: async () => {
              const result = await durableInboundJournal.accept(
                createZulipDurableInboundMessageId({ accountId: account.accountId, identity: durableInboundIdentity, messageId }),
                { message: serializeZulipDurableInboundMessage(pendingMessage), receivedAt: Date.now() },
                {
                  receivedAt: Date.now(),
                  ...(Number.isFinite(eventId) && eventId >= 0 ? { metadata: { queueEventId: eventId } } : {}),
                },
              );
              full = result.kind === "full";
              return full ? "deferred" : "duplicate";
            } });
            if (full) break;
          }
          persistingStoppedBatch = false;
        };

        // Wait before advancing the event cursor so a full account backpressures polling.
        for (const [eventIndex, event] of events.entries()) {
          if (batchDeferred) break;
          if (continuityMode === "resumable" && unsavedPrefixEvents + ledger.length - prefixIndex >= 200) {
            await Promise.all(Array.from(pendingReceiveCheckpoints));
            if (!await saveCheckpoint()) break;
          }
          const eventId = Number(event.id);
          const item = { eventId: Number.isSafeInteger(eventId) && eventId >= 0 ? eventId : undefined, state: "unresolved" as "unresolved" | "resolved" };
          ledger.push(item);
          let receiveLaunched = false;
          let releaseSlot = event.type === "message" && event.message
            ? await acquireMessageSlot()
            : undefined;
          try {
            if (batchDeferred) break;
            if (opts.abortSignal?.aborted) {
              await persistStoppedBatch(eventIndex);
              break;
            }
            const validEventId = item.eventId;

            let inboundEventMessage = event.type === "message" ? event.message : undefined;
            if (event.type === "submessage") {
              try {
                const voteMessage = await zulipQuestionZformStore.readVote({ event,
                  accountId: account.accountId, client, botUserId: String(botUserId), abortSignal: opts.abortSignal });
                if (voteMessage) {
                  const outcome = await handleMessage(voteMessage, { skipRecentDedupe: true, questionVote: true });
                  if (outcome === RETRYABLE_STREAM_POLICY) {
                    batchDeferred = true;
                    break;
                  }
                }
              } catch (error) {
                batchDeferred = true;
                throw error;
              }
            }
            if (event.type === "reaction") {
              try {
                await zulipApprovalReactions.react({
                  abortSignal: opts.abortSignal,
                  getConfig: opts.getConfig,
                  cfg: opts.getConfig?.() ?? cfg,
                  accountId: account.accountId,
                  botUserId: String(botUserId),
                  event,
                  client,
                });
              } catch (error) {
                runtime.error?.(`zulip: approval reaction failed: ${String(error)}`);
              }
            }
            if (event.type === "reaction") {
              try {
                const currentAccount = await resolveZulipRuntimeAccount({ cfg: opts.getConfig?.() ?? cfg, accountId: account.accountId });
                const continuation = await buildReactionContinuation({
                  event, config: currentAccount.config, client, botUserId: String(botUserId),
                  isApprovalPrompt: messageId => zulipApprovalReactions.isPrompt(account.accountId, messageId, client),
                });
                inboundEventMessage = continuation;
              } catch (error) {
                runtime.error?.("zulip: reaction continuation failed: " + String(error));
              }
            }
            if (inboundEventMessage) {
              releaseSlot ??= await acquireMessageSlot();
              if (!releaseSlot) {
                await persistStoppedBatch(eventIndex + 1);
                break;
              }
              const inboundMessage = event.flags
                ? { ...inboundEventMessage, flags: [...event.flags] }
                : inboundEventMessage;
              let streamResolution: InboundStreamResolution;
              try {
                streamResolution = {
                  ok: true,
                  decision: await resolveInboundStreamDecision(inboundMessage),
                };
              } catch (error) {
                streamResolution = { ok: false, error };
              }
              if (streamResolution.ok) {
                const streamDecision = streamResolution.decision;
                if (streamDecision === RETRYABLE_STREAM_POLICY) {
                  batchDeferred = true;
                  break;
                }
                if (streamDecision && !streamDecision.accepted) {
                  logRejectedStreamDecision(
                    streamDecision,
                    inboundMessage.sender_email?.trim() || String(inboundMessage.sender_id ?? ""),
                  );
                  continue;
                }
              }
              const releaseMessageSlot = releaseSlot!;
              releaseSlot = undefined;
              let checkpointDone = false;
              let receiveCheckpoint!: (result?: InboundAdmission) => void;
              const checkpoint = new Promise<void>((resolve) => { receiveCheckpoint = () => resolve(); });
              const settleCheckpoint = receiveCheckpoint;
              receiveCheckpoint = (result?: InboundAdmission) => {
                if (checkpointDone) return;
                checkpointDone = true;
                if (result === "deferred") batchDeferred = true;
                else { item.state = "resolved"; advancePrefix(); }
                settleCheckpoint();
              };
              receiveLaunched = true;
              pendingReceiveCheckpoints.add(checkpoint);
              void checkpoint.then(() => pendingReceiveCheckpoints.delete(checkpoint));
              if (!durableInboundJournal) receiveCheckpoint();
              const messageTask = processMessage(inboundMessage, validEventId, streamResolution, receiveCheckpoint, releaseMessageSlot).catch(
                (err) => {
                  receiveCheckpoint("deferred");
                  if (err instanceof ZulipAbortPreservationError || opts.abortSignal?.aborted) {
                    abortedMessagePreservationFailed = true;
                    abortedMessagePreservationError ??= err;
                  }
                  runtime.error?.(`zulip: message processing failed: ${String(err)}`);
                },
              ).finally(() => {
                receiveCheckpoint();
                releaseMessageSlot();
              });
              activeMessageTasks.add(messageTask);
              void messageTask.finally(() => {
                activeMessageTasks.delete(messageTask);
              });
              // Small delay between starting each eligible message for natural pacing
              await delay(200, opts.abortSignal);
              if (batchDeferred) break;
            }
          } finally {
            if (!receiveLaunched && !batchDeferred && !opts.abortSignal?.aborted) { item.state = "resolved"; advancePrefix(); }
            releaseSlot?.();
          }
        }
        await Promise.all(Array.from(pendingReceiveCheckpoints));
        if (batchDeferred && !opts.abortSignal?.aborted) {
          await saveCheckpoint();
          if (durableInboundJournal) await durableInboundJournal.waitForCapacityChange(opts.abortSignal);
          else await delay(1000, opts.abortSignal);
        }
      } catch (err) {
        connection.polling = false;
        if (opts.abortSignal?.aborted) {
          if (persistingStoppedBatch) throw err;
          break;
        }
        const errStr = String(err);
        const classification = classifyZulipError(err);
        if (classification === "bad-queue" || (pollingRequest && classification === "uncoded" && /bad[ _]event[ _]queue/i.test(errStr))) {
          await replaceQueue();
          resetPollBackoff();
          continue;
        }
        const status = (err as { status?: number })?.status;
        const retryAfterMs = (err as { retryAfterMs?: number })?.retryAfterMs;
        runtime.error?.(`zulip polling error: ${String(err)}`);
        opts.statusSink?.({
          connected: false,
          lastError: String(err),
        });
        const baseDelay = status === 429 ? 10000 : 1000;
        if (!pollBackoffMs) {
          pollBackoffMs = baseDelay;
        } else {
          pollBackoffMs = Math.min(120000, pollBackoffMs * 2);
        }
        const waitMs =
          retryAfterMs && retryAfterMs > 0 ? Math.min(120000, retryAfterMs) : pollBackoffMs;
        await delay(waitMs, opts.abortSignal);
      }
    }
  } finally {
    await connection.close();
    stopApprovalObserver();
    zulipApprovalReactions.clearAccount(account.accountId);
    opts.abortSignal?.removeEventListener("abort", handleMonitorAbort);
    if (opts.abortSignal?.aborted) await cleanupActiveReactionLifecycles();
    await Promise.allSettled(Array.from(activeMessageTasks));
    await cleanupActiveReactionLifecycles();
    activeMonitorReactionCleanups.delete(cleanupActiveReactionLifecycles);
    if (continuityMode === "resumable") {
      try {
        await checkpointStore!.save({ ...checkpointIdentity, queueId, lastEventId }, savedCheckpoint?.queueId);
        runtime.log?.(`zulip: retaining resumable queue ${queueId} at ${lastEventId}`);
      } catch (error) {
        runtime.error?.(`zulip: retaining queue ${queueId}; shutdown checkpoint failed, previous saved prefix remains: ${String(error)}`);
        if (!abortedMessagePreservationFailed) throw error;
      }
    } else if (abortedMessagePreservationFailed || persistingStoppedBatch) {
      runtime.error?.(`zulip: retaining unacknowledged queue ${queueId} after failed durable shutdown preservation`);
    } else {
      await deleteZulipQueue(client, queueId);
    }
  }
  if (abortedMessagePreservationFailed) throw abortedMessagePreservationError;
  runtime.log?.("zulip monitor stopped");
}
