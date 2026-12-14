import { validateZulipResourceId } from "./resource-id.js";
import { parseZulipGroupRecipient } from "./direct-message.js";
import { parseZulipTarget } from "./destination.js";
import { createHash } from "node:crypto";
import type { OpenClawConfig } from "../sdk.js";
import { createOutboundCredentialGuard } from "./outbound-guard.js";

type ZulipRequestInit = RequestInit & { credentialNotice?: boolean };
type ZulipClientConfigSource =
  | { cfg: OpenClawConfig; getConfig?: () => OpenClawConfig }
  | { cfg?: OpenClawConfig; getConfig: () => OpenClawConfig };

export type ZulipClient = {
  baseUrl: string;
  authHeader: string;
  fetchImpl: typeof fetch;
  request: <T>(path: string, init?: ZulipRequestInit) => Promise<T>;
  log?: ZulipRequestLogger;
};

const ZULIP_EDIT_WINDOW_MARGIN_SECONDS = 60;
const zulipEditLimits = new Map<string, number | null>();

function editLimitKey(accountId: string, baseUrl: string): string {
  return JSON.stringify([accountId, normalizeZulipBaseUrl(baseUrl)]);
}

export function setZulipEditLimit(accountId: string, baseUrl: string, limit: number | null | undefined): void {
  const key = editLimitKey(accountId, baseUrl);
  zulipEditLimits.delete(key);
  if (limit === undefined) return;
  if (zulipEditLimits.size >= 1000) zulipEditLimits.delete(zulipEditLimits.keys().next().value!);
  zulipEditLimits.set(key, limit);
}

export function getZulipEditLimit(accountId: string, baseUrl: string): number | null | undefined {
  return zulipEditLimits.get(editLimitKey(accountId, baseUrl));
}

export function shouldHandoffZulipMessage(accountId: string, baseUrl: string, createdAt: number | undefined): boolean {
  const limit = getZulipEditLimit(accountId, baseUrl);
  if (limit === null || createdAt === undefined) return false;
  const seconds = limit ?? 600;
  if (seconds <= 2 * ZULIP_EDIT_WINDOW_MARGIN_SECONDS) return false;
  return Date.now() - createdAt >= (seconds - ZULIP_EDIT_WINDOW_MARGIN_SECONDS) * 1000;
}

export function zulipEditLimit(value: unknown): number | null | undefined {
  if (value === null || value === 0) return null; // Zulip before 6.0 represented unlimited as 0.
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

const zulipErrorClassification = Symbol("zulipErrorClassification");
type ZulipErrorClassification = "bad-queue" | "other-coded" | "uncoded";

export function classifyZulipError(error: unknown): ZulipErrorClassification {
  return (error as { [zulipErrorClassification]?: ZulipErrorClassification } | null)?.[zulipErrorClassification] ?? "uncoded";
}

function classifyApiError(error: Error, code: string | undefined): void {
  Object.defineProperty(error, zulipErrorClassification, {
    value: code === "BAD_EVENT_QUEUE_ID" ? "bad-queue" : code !== undefined ? "other-coded" : "uncoded",
  });
}

export type ZulipRequestLogEvent = {
  path: string;
  method: string;
  attempt: number;
  maxRetries: number;
  status?: number;
  statusText?: string;
  retryAfterMs?: number;
  waitMs?: number;
  detail?: string;
  error?: string;
};

export type ZulipRequestLogger = {
  retry?: (event: ZulipRequestLogEvent) => void;
  failure?: (event: ZulipRequestLogEvent) => void;
};

export type ZulipApiResponse = {
  result: "success" | "error";
  msg: string;
  code?: string;
  [key: string]: unknown;
};

export type ZulipUser = {
  id: string;
  email?: string | null;
  full_name?: string | null;
  is_admin?: boolean | null;
  is_bot?: boolean;
  is_active?: boolean;
  bot_owner_id?: number | null;
};

export type ZulipStream = {
  id: string;
  name?: string | null;
  description?: string | null;
  invite_only?: boolean;
  is_web_public?: boolean;
  history_public_to_subscribers?: boolean;
  subscriber_count?: number;
  subscribers?: Array<number | string>;
};

export type ZulipSubscription = {
  stream_id?: number;
  name?: string;
  description?: string | null;
  email_address?: string | null;
  invite_only?: boolean;
  is_web_public?: boolean;
  history_public_to_subscribers?: boolean;
  subscriber_count?: number;
  subscribers?: Array<number | string>;
};

export type ZulipMessage = {
  submessages?: Array<{ msg_type?: string }>;
  reactionTriggerKey?: string;
  id: string;
  flags?: string[];
  sender_id?: string | null;
  sender_email?: string | null;
  sender_full_name?: string | null;
  content?: string | null;
  timestamp?: number | null;
  type?: "stream" | "private" | string | null;
  stream_id?: string | null;
  display_recipient?: string | Array<{ id?: number; email: string; full_name: string }> | null;
  subject?: string | null;
  recipient_id?: string | null;
};

export type ZulipEvent = {
  sender_id?: number;
  msg_type?: string;
  content?: string;
  op?: string;
  user_id?: number;
  message_id?: number;
  emoji_name?: string;
  reaction_type?: string;
  id: number;
  type: string;
  message?: ZulipMessage;
  flags?: string[];
};

export function normalizeZulipBaseUrl(raw?: string | null): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.replace(/\/+$/, "");
}

function buildZulipApiUrl(baseUrl: string, path: string): string {
  const normalized = normalizeZulipBaseUrl(baseUrl);
  if (!normalized) {
    throw new Error("Zulip baseUrl is required");
  }
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${normalized}/api/v1${suffix}`;
}

function resolveRetryAfterMs(res: Response): number | undefined {
  const retryAfter = res.headers.get("retry-after");
  if (!retryAfter) {
    return undefined;
  }
  const seconds = Number(retryAfter);
  if (!Number.isNaN(seconds)) {
    return Math.max(0, seconds) * 1000;
  }
  const dateMs = Date.parse(retryAfter);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

function delay(ms: number, signal?: AbortSignal | null): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function prepareZulipRequestHeaders(init?: RequestInit, authHeader?: string): Headers {
  const headers = new Headers(init?.headers);
  if (authHeader) {
    headers.set("Authorization", `Basic ${authHeader}`);
  }
  if (!headers.has("Accept-Encoding")) {
    headers.set("Accept-Encoding", "identity");
  }
  if (init?.body && !headers.has("Content-Type") && typeof init.body === "string") {
    headers.set("Content-Type", "application/x-www-form-urlencoded");
  }
  return headers;
}

async function withZulipRequestDeadline<T>(
  path: string,
  init: RequestInit | undefined,
  work: (init: RequestInit) => Promise<T>,
): Promise<T> {
  init?.signal?.throwIfAborted();
  const method = (init?.method ?? "GET").toUpperCase();
  // Polling owns its longer timeout; multipart transfers may legitimately exceed 30 seconds.
  if ((method === "GET" && /^\/?events(?:\?|$)/.test(path)) ||
    (method === "POST" && /^\/?user_uploads(?:\?|$)/.test(path))) return work(init ?? {});
  const controller = new AbortController();
  const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(new DOMException("Zulip request timed out after 30000ms", "TimeoutError")), 30000);
  try {
    return await work({ ...init, signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readZulipErrorDetails(res: Response): Promise<{ detail: string; code?: string }> {
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const data = (await res.json()) as ZulipApiResponse | undefined;
    return { detail: data?.msg || JSON.stringify(data), ...(typeof data?.code === "string" ? { code: data.code } : {}) };
  }
  return { detail: await res.text() };
}

export async function readZulipError(res: Response): Promise<string> {
  return (await readZulipErrorDetails(res)).detail;
}

export function createZulipClient(params: {
  baseUrl: string;
  email: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  log?: ZulipRequestLogger;
} & ZulipClientConfigSource): ZulipClient {
  const baseUrl = normalizeZulipBaseUrl(params.baseUrl);
  if (!baseUrl) {
    throw new Error("Zulip baseUrl is required");
  }
  const email = params.email?.trim();
  const apiKey = params.apiKey?.trim();
  if (!email || !apiKey) {
    throw new Error("Zulip email + apiKey are required");
  }
  const authHeader = Buffer.from(`${email}:${apiKey}`).toString("base64");
  const transport = params.fetchImpl ?? fetch;
  const apiPathPrefix = new URL(`${baseUrl}/api/v1`).pathname;
  const getRedactor = createOutboundCredentialGuard(() => params.getConfig?.() ?? params.cfg ?? {}, apiKey);
  const fetchImpl: typeof fetch = async (input, rawInit) => {
    const init = rawInit as ZulipRequestInit | undefined;
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.slice(apiPathPrefix.length);
    const { credentialNotice = true, ...requestInit } = init ?? {};
    const messageRequest = path === "/messages" || /^\/messages\/\d+$/u.test(path) || path === "/submessage";
    if ((messageRequest || path === "/typing" || path === "/users/me/subscriptions" || /^\/streams\/\d+$/u.test(path)) &&
      (init?.method === "POST" || init?.method === "PATCH") && init.body != null) {
      const redact = getRedactor();
      const body = new URLSearchParams(String(init.body));
      let changed = false;
      const redactText = (text: string): string => {
        const safe = redact(text);
        if (safe !== text) changed = true;
        return safe;
      };
      const redactJson = (value: unknown): unknown => {
        if (typeof value === "string") return redactText(value);
        if (Array.isArray(value)) return value.map(redactJson);
        if (value && typeof value === "object") {
          const safe = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactJson(item)]));
          if (path === "/submessage" && safe.type === "question" && typeof safe.question === "string" && safe.question.length > 512) {
            safe.question = `${safe.question.slice(0, 511).replace(/[\uD800-\uDBFF]$/u, "")}…`;
          }
          return safe;
        }
        return value;
      };
      const textFields = messageRequest ? ["content", "topic", "widget_content"]
        : path === "/typing" ? ["topic"] : ["new_name", "description", "subscriptions"];
      if (path === "/messages" && body.get("type") === "stream") textFields.push("to");
      for (const field of textFields) {
        const value = body.get(field);
        if (value === null) continue;
        body.set(field, field === "widget_content" || field === "subscriptions" || (field === "content" && path === "/submessage")
          ? JSON.stringify(redactJson(JSON.parse(value))) : redactText(value));
      }
      if (changed) {
        console.warn("zulip: removed a credential from an outbound message");
        const notice = "⚠️ A credential was removed from this message.";
        if (credentialNotice && messageRequest && path !== "/submessage" && body.has("content") && !body.get("content")!.includes(notice)) {
          const suffix = `\n${notice}`;
          const content = body.get("content")!.slice(0, 10000 - suffix.length).replace(/[\uD800-\uDBFF]$/u, "");
          body.set("content", `${content}${suffix}`);
        }
      }
      requestInit.body = body.toString();
    }
    return transport(input, requestInit);
  };

  const request = async <T>(path: string, init?: ZulipRequestInit): Promise<T> => withZulipRequestDeadline(path, init, async requestInit => {
    const url = buildZulipApiUrl(baseUrl, path);
    const headers = prepareZulipRequestHeaders(init, authHeader);
    const res = await fetchImpl(url, { ...requestInit, headers });
    if (!res.ok) {
      const { detail, code } = await readZulipErrorDetails(res);
      const error = new Error(
        `Zulip API ${res.status} ${res.statusText}: ${detail || "unknown error"}`,
      ) as Error & { status?: number; retryAfterMs?: number };
      classifyApiError(error, code);
      error.status = res.status;
      error.retryAfterMs = resolveRetryAfterMs(res);
      throw error;
    }
    return (await res.json()) as T;
  });

  return { baseUrl, authHeader, fetchImpl, request, log: params.log };
}

function assertSuccess(payload: ZulipApiResponse, context: string): void {
  if (payload.result === "success") {
    return;
  }
  throw new Error(`${context}: ${payload.msg || "unknown error"}`);
}

function isHarmlessReactionError(
  payload: ZulipApiResponse,
  operation: "add" | "remove",
): boolean {
  const normalizedMessage = (payload.msg ?? "")
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[.。]+$/g, "")
    .trim();

  if (operation === "add") {
    return (
      payload.code === "REACTION_ALREADY_EXISTS" ||
      normalizedMessage === "reaction already exists" ||
      normalizedMessage === "reaction already exists."
    );
  }

  return (
    payload.code === "REACTION_DOES_NOT_EXIST" ||
    normalizedMessage === "reaction doesn't exist" ||
    normalizedMessage === "reaction does not exist"
  );
}

export async function zulipRequestWithRetry<T>(
  client: ZulipClient,
  path: string,
  init?: ZulipRequestInit,
  options?: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    retryStatuses?: number[];
    rateLimitDelayMs?: number;
  },
): Promise<T> {
  const maxRetries = options?.maxRetries ?? 3;
  const baseDelayMs = options?.baseDelayMs ?? 1000;
  const maxDelayMs = options?.maxDelayMs ?? 120000;
  const retryStatuses = new Set(options?.retryStatuses ?? [429, 502, 503, 504]);
  const rateLimitDelayMs = options?.rateLimitDelayMs ?? baseDelayMs;
  const method = init?.method ?? "GET";
  const canRetryAmbiguousFailure = ["GET", "HEAD", "DELETE", "OPTIONS", "PUT"].includes(method.toUpperCase());

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    init?.signal?.throwIfAborted();
    const url = buildZulipApiUrl(client.baseUrl, path);
    const headers = prepareZulipRequestHeaders(init, client.authHeader);

    let response: { res: Response; payload?: T; detail?: string; code?: string };
    let responseReceived = false;
    let requestSignal: AbortSignal | null | undefined;
    try {
      response = await withZulipRequestDeadline(path, init, async requestInit => {
        requestSignal = requestInit.signal;
        const res = await client.fetchImpl(url, { ...requestInit, headers });
        responseReceived = true;
        return res.ok ? { res, payload: (await res.json()) as T }
          : { res, ...await readZulipErrorDetails(res) };
      });
    } catch (err) {
      if (init?.signal?.aborted) throw err;
      const errorText = err instanceof Error ? err.message : String(err);
      if (responseReceived || (!canRetryAmbiguousFailure && (requestSignal?.aborted || !isConnectPhaseError(err))) || attempt >= maxRetries) {
        client.log?.failure?.({ path, method, attempt, maxRetries, error: errorText });
        throw err;
      }
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const jitter = Math.random() * 0.2 * backoff;
      const waitMs = backoff + jitter;
      client.log?.retry?.({ path, method, attempt, maxRetries, waitMs, error: errorText });
      await delay(waitMs, init?.signal);
      continue;
    }

    const { res, detail, code } = response;
    if (res.ok) {
      return response.payload as T;
    }

    const status = res.status;
    const retryAfterMs = resolveRetryAfterMs(res);
    const error = new Error(
      `Zulip API ${status} ${res.statusText}: ${detail || "unknown error"}`,
    ) as Error & { status?: number; retryAfterMs?: number };
    classifyApiError(error, code);
    error.status = status;
    error.retryAfterMs = retryAfterMs;

    if (!retryStatuses.has(status) || attempt >= maxRetries) {
      client.log?.failure?.({
        path,
        method,
        attempt,
        maxRetries,
        status,
        statusText: res.statusText,
        retryAfterMs,
        detail,
      });
      throw error;
    }

    const base = status === 429 ? rateLimitDelayMs : baseDelayMs;
    const backoff = Math.min(maxDelayMs, base * 2 ** attempt);
    const jitter = Math.random() * 0.2 * backoff; // up to 20% jitter
    const waitMs =
      retryAfterMs && retryAfterMs > 0 ? Math.min(maxDelayMs, retryAfterMs) : backoff + jitter;
    client.log?.retry?.({
      path,
      method,
      attempt,
      maxRetries,
      status,
      statusText: res.statusText,
      retryAfterMs,
      waitMs,
      detail,
    });
    await delay(waitMs, init?.signal);
  }

  throw new Error("Zulip API request failed after retries");
}

function isConnectPhaseError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Undici fetch wraps connector errors in TypeError.cause; generic fetch failures are ambiguous.
  const transportError = error instanceof TypeError && error.cause instanceof Error ? error.cause : error;
  // Happy-eyeballs (autoSelectFamily) reports one AggregateError whose nested errors carry the
  // per-address connect failures. It is connect-phase only if every attempt failed before connecting.
  const nested = (transportError as Error & { errors?: unknown }).errors;
  if (Array.isArray(nested) && nested.length > 0) return nested.every(isConnectFailure);
  return isConnectFailure(transportError);
}

function isConnectFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, syscall } = error as Error & { code?: string; syscall?: string };
  return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(code ?? "") ||
    (code === "ETIMEDOUT" && syscall === "connect");
}

export async function fetchZulipMe(client: ZulipClient): Promise<ZulipUser> {
  const payload = await client.request<
    ZulipApiResponse & {
      user_id?: number;
      email?: string;
      full_name?: string;
      is_admin?: boolean;
    }
  >("/users/me");
  assertSuccess(payload, "Zulip /users/me failed");
  return {
    id: String(payload.user_id ?? ""),
    email: payload.email ?? null,
    full_name: payload.full_name ?? null,
    is_admin: payload.is_admin ?? null,
  };
}

export async function fetchZulipUser(client: ZulipClient, userId: string, options?: { signal?: AbortSignal }): Promise<ZulipUser> {
  const payload = await client.request<
    ZulipApiResponse & { user?: { user_id: number; email?: string; full_name?: string; is_bot?: boolean; is_active?: boolean; bot_owner_id?: number | null } }
  >(`/users/${validateZulipResourceId(userId, "userId")}`, options);
  if (payload.result !== "success" && /(?:no such|not found|invalid user|does not exist|deactivated|deleted)/iu.test(payload.msg ?? "")) {
    throw Object.assign(new Error(payload.msg), { status: 404 });
  }
  assertSuccess(payload, "Zulip /users/{id} failed");
  const user = payload.user;
  return {
    id: String(user?.user_id ?? userId),
    email: user?.email ?? null,
    full_name: user?.full_name ?? null,
    ...(user?.is_bot === undefined ? {} : { is_bot: user.is_bot }),
    ...(user?.is_active === undefined ? {} : { is_active: user.is_active }),
    ...(user?.bot_owner_id === undefined ? {} : { bot_owner_id: user.bot_owner_id }),
  };
}

export async function resolveZulipPrivateRecipient(client: ZulipClient, recipient: string): Promise<string> {
  const group = parseZulipGroupRecipient(recipient);
  if (!group) return recipient;
  const self = await fetchZulipMe(client);
  validateZulipResourceId(self.id, "bot userId");
  const participants = group.filter(id => String(id) !== self.id);
  if (participants.length === 0) throw new Error("Zulip group DM has no recipients other than this bot");
  if (participants.length === 1) {
    const user = await fetchZulipUser(client, String(participants[0]));
    const target = parseZulipTarget(`user:${user.email?.trim() ?? ""}`);
    if (target.kind !== "user" || target.email.startsWith("group:")) {
      throw new Error("Zulip group DM collapse requires a valid user email");
    }
    return target.email;
  }
  return `group:${participants.join(",")}`;
}

export async function fetchZulipUsers(client: ZulipClient): Promise<ZulipUser[]> {
  const payload = await client.request<ZulipApiResponse & {
    members?: Array<{ user_id: number; email?: string; full_name?: string; is_active?: boolean }>;
  }>("/users");
  assertSuccess(payload, "Zulip /users failed");
  return (payload.members ?? []).map(user => ({
    id: String(user.user_id), email: user.email ?? null,
    full_name: user.full_name ?? null, is_active: user.is_active,
  }));
}

export async function fetchZulipMemberInfo(
  client: ZulipClient,
  userId?: string | null,
): Promise<ZulipUser> {
  if (userId == null || userId === "me") {
    return await fetchZulipMe(client);
  }
  return await fetchZulipUser(client, userId);
}

export async function fetchZulipStream(
  client: ZulipClient,
  streamId: string,
): Promise<ZulipStream> {
  const payload = await client.request<
    ZulipApiResponse & {
      stream?: {
        stream_id: number;
        name?: string;
        description?: string;
        invite_only?: boolean;
        is_web_public?: boolean;
        history_public_to_subscribers?: boolean;
        subscriber_count?: number;
        subscribers?: Array<number | string>;
      };
    }
  >(`/streams/${validateZulipResourceId(streamId, "streamId")}`);
  assertSuccess(payload, "Zulip /streams/{id} failed");
  const stream = payload.stream;
  return {
    id: String(stream?.stream_id ?? streamId),
    name: stream?.name ?? null,
    description: stream?.description ?? null,
    invite_only: stream?.invite_only,
    is_web_public: stream?.is_web_public,
    history_public_to_subscribers: stream?.history_public_to_subscribers,
    subscriber_count: stream?.subscriber_count,
    subscribers: stream?.subscribers,
  };
}

export type ZulipQueueRegistration = {
    eventTypes?: string[];
    streams?: string[];
    idleTimeoutSeconds?: number;
};

export function zulipQueueRegistrationBody(params: ZulipQueueRegistration): URLSearchParams {
  const body = new URLSearchParams();
  const eventTypes = [...(params.eventTypes ?? ["message"])].sort();
  body.set("event_types", JSON.stringify(eventTypes));
  body.set("fetch_event_types", JSON.stringify([...new Set([...eventTypes, "realm"])].sort()));
  // Zulip requires notification_settings_null when capabilities are provided;
  // false preserves its default notification format while enabling empty topics.
  body.set("client_capabilities", JSON.stringify({ notification_settings_null: false, empty_topic_name: true }));
  body.set("event_queue_longpoll_timeout_seconds", "90");
  // A stream narrow excludes direct messages. Receive DMs plus subscribed/private and
  // public stream messages, then enforce configured stream and topic policy client-side.
  body.set("all_public_streams", "true");
  body.set("idle_queue_timeout", String(params.idleTimeoutSeconds ?? 43200));
  return body;
}

export function fingerprintZulipQueueRegistration(params: ZulipQueueRegistration): string {
  const body = zulipQueueRegistrationBody(params);
  // Initial-state fields do not change which events an existing queue receives.
  body.delete("fetch_event_types");
  return createHash("sha256").update(body.toString()).digest("hex");
}

export async function registerZulipQueue(client: ZulipClient, params: ZulipQueueRegistration, accountId = "default"
): Promise<{ queueId: string; lastEventId: number; idleTimeoutSeconds?: number }> {
  const body = zulipQueueRegistrationBody(params);

  const payload = await client.request<
    ZulipApiResponse & { queue_id?: string; last_event_id?: number; idle_queue_timeout_secs?: number; realm_message_content_edit_limit_seconds?: unknown }
  >("/register", { method: "POST", body: body.toString() });
  assertSuccess(payload, "Zulip /register failed");
  if (!payload.queue_id) {
    throw new Error("Zulip /register missing queue_id");
  }
  setZulipEditLimit(accountId, client.baseUrl, zulipEditLimit(payload.realm_message_content_edit_limit_seconds));
  return {
    queueId: payload.queue_id,
    lastEventId: payload.last_event_id ?? -1,
    ...(payload.idle_queue_timeout_secs === undefined ? {} : { idleTimeoutSeconds: payload.idle_queue_timeout_secs }),
  };
}

export async function getZulipEvents(
  client: ZulipClient,
  params: {
    queueId: string;
    lastEventId: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    dontBlock?: boolean;
  },
): Promise<
  ZulipApiResponse & { events?: ZulipEvent[] }
> {
  const qs = new URLSearchParams({
    queue_id: params.queueId,
    last_event_id: String(params.lastEventId),
    dont_block: params.dontBlock ? "true" : "false",
  });
  const controller = new AbortController();
  const externalSignal = params.signal;
  const onAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason);
  } else {
    externalSignal?.addEventListener("abort", onAbort, { once: true });
  }
  const timeoutMs = params.timeoutMs ?? 90000;
  const timeout = setTimeout(() => controller.abort(), timeoutMs + 15000);
  try {
    return await client.request<
      ZulipApiResponse & { events?: ZulipEvent[] }
    >(`/events?${qs.toString()}`, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", onAbort);
  }
}

export async function getZulipEventsWithRetry(
  client: ZulipClient,
  params: {
    queueId: string;
    lastEventId: number;
    timeoutMs?: number;
    retryBaseDelayMs?: number;
    signal?: AbortSignal;
    dontBlock?: boolean;
    onHealthChanged?: (healthy: boolean) => void;
  },
): Promise<
  ZulipApiResponse & { events?: ZulipEvent[] }
> {
  const qs = new URLSearchParams({
    queue_id: params.queueId,
    last_event_id: String(params.lastEventId),
    dont_block: params.dontBlock ? "true" : "false",
  });
  const controller = new AbortController();
  const externalSignal = params.signal;
  const onAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason);
  } else {
    externalSignal?.addEventListener("abort", onAbort, { once: true });
  }
  const timeoutMs = params.timeoutMs ?? 90000;
  const timeout = setTimeout(() => controller.abort(), timeoutMs + 15000);
  try {
    params.onHealthChanged?.(true);
    const pollingClient: ZulipClient = { ...client, log: {
      retry: event => { params.onHealthChanged?.(false); client.log?.retry?.(event); },
      failure: event => { params.onHealthChanged?.(false); client.log?.failure?.(event); },
    } };
    const response = await zulipRequestWithRetry<
      ZulipApiResponse & { events?: ZulipEvent[] }
    >(
      pollingClient,
      `/events?${qs.toString()}`,
      { signal: controller.signal },
      { baseDelayMs: params.retryBaseDelayMs },
    );
    params.onHealthChanged?.(response.result === "success" && !controller.signal.aborted);
    return response;
  } catch (error) {
    params.onHealthChanged?.(false);
    throw error;
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", onAbort);
  }
}

export async function deleteZulipQueue(client: ZulipClient, queueId: string): Promise<void> {
  if (!queueId) {
    return;
  }
  try {
    const payload = await client.request<ZulipApiResponse>(`/events?queue_id=${queueId}`, {
      method: "DELETE",
    });
    assertSuccess(payload, "Zulip delete event queue failed");
  } catch {
    // ignore cleanup errors
  }
}

export async function sendZulipStreamMessage(
  client: ZulipClient,
  params: {
    stream: string;
    topic: string;
    content: string;
    widgetContent?: unknown;
    maxRetries?: number;
    credentialNotice?: boolean;
  },
): Promise<{ id?: number }> {
  const body = new URLSearchParams({
    type: "stream",
    to: params.stream,
    topic: params.topic,
    content: params.content,
  });
  if (params.topic === "") {
    body.set("allow_empty_topic_name", "true");
  }
  if (params.widgetContent) {
    body.set("widget_content", JSON.stringify(params.widgetContent));
  }
  const payload = await zulipRequestWithRetry<ZulipApiResponse & { id?: number }>(
    client,
    "/messages",
    {
      method: "POST",
      body: body.toString(),
      credentialNotice: params.credentialNotice,
    },
    { maxRetries: params.maxRetries },
  );
  assertSuccess(payload, "Zulip stream send failed");
  return { id: payload.id };
}

export async function sendZulipPrivateMessage(
  client: ZulipClient,
  params: {
    to: string | string[];
    content: string;
    widgetContent?: unknown;
    maxRetries?: number;
    credentialNotice?: boolean;
  },
): Promise<{ id?: number }> {
  let recipients: string[] | number[];
  if (Array.isArray(params.to)) {
    recipients = params.to;
  } else {
    const recipient = await resolveZulipPrivateRecipient(client, params.to);
    recipients = parseZulipGroupRecipient(recipient) ?? [recipient];
  }
  const body = new URLSearchParams({
    type: "private",
    to: JSON.stringify(recipients),
    content: params.content,
  });
  if (params.widgetContent) {
    body.set("widget_content", JSON.stringify(params.widgetContent));
  }
  const payload = await zulipRequestWithRetry<ZulipApiResponse & { id?: number }>(
    client,
    "/messages",
    {
      method: "POST",
      body: body.toString(),
      credentialNotice: params.credentialNotice,
    },
    { maxRetries: params.maxRetries },
  );
  assertSuccess(payload, "Zulip private send failed");
  return { id: payload.id };
}

export async function uploadZulipFile(
  client: ZulipClient,
  filePath: string,
): Promise<{ url: string }> {
  const filename = filePath.split("/").pop() || "upload.bin";
  const buffer = await (await import("node:fs/promises")).readFile(filePath);
  const form = new FormData();
  form.append("file", new Blob([buffer]), filename);
  const payload = await zulipRequestWithRetry<ZulipApiResponse & { uri?: string }>(
    client,
    "/user_uploads",
    {
      method: "POST",
      body: form,
    },
  );
  assertSuccess(payload, "Zulip file upload failed");
  if (!payload.uri) {
    throw new Error("Zulip file upload missing uri");
  }
  const url = payload.uri.startsWith("/") ? `${client.baseUrl}${payload.uri}` : payload.uri;
  return { url };
}

export async function sendZulipTyping(
  client: ZulipClient,
  params: {
    op: "start" | "stop";
  } & (
    | { type: "stream"; streamId: number | string; topic: string }
    | { type: "direct"; to: number[] }
  ),
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const body = new URLSearchParams();
  body.set("op", params.op);
  body.set("type", params.type);
  if (params.type === "stream") {
    body.set("stream_id", String(params.streamId));
    body.set("topic", params.topic);
  } else {
    body.set("to", JSON.stringify(params.to));
  }
  const payload = await client.request<ZulipApiResponse>("/typing", {
    method: "POST",
    body: body.toString(),
    signal: options.signal,
  });
  assertSuccess(payload, "Zulip typing failed");
}

export async function fetchZulipSubscriptions(
  client: ZulipClient,
  params: { includeAllPublic?: boolean; includeSubscribers?: boolean } = {},
): Promise<ZulipSubscription[]> {
  const qs = new URLSearchParams();
  if (params.includeAllPublic) {
    qs.set("include_all_public_streams", "true");
  }
  if (params.includeSubscribers) {
    qs.set("include_subscribers", "true");
  }
  const suffix = qs.toString();
  const payload = await client.request<ZulipApiResponse & { subscriptions?: ZulipSubscription[] }>(
    `/users/me/subscriptions${suffix ? `?${suffix}` : ""}`,
  );
  assertSuccess(payload, "Zulip /users/me/subscriptions failed");
  return payload.subscriptions ?? [];
}

export async function fetchZulipStreams(client: ZulipClient): Promise<ZulipStream[]> {
  const payload = await client.request<
    ZulipApiResponse & {
      streams?: Array<{
        stream_id: number;
        name?: string;
        description?: string;
        invite_only?: boolean;
        is_web_public?: boolean;
        history_public_to_subscribers?: boolean;
        subscriber_count?: number;
        subscribers?: Array<number | string>;
      }>;
    }
  >("/streams");
  assertSuccess(payload, "Zulip /streams failed");
  return (payload.streams ?? []).map((stream) => ({
    id: String(stream.stream_id),
    name: stream.name ?? null,
    description: stream.description ?? null,
    invite_only: stream.invite_only,
    is_web_public: stream.is_web_public,
    history_public_to_subscribers: stream.history_public_to_subscribers,
    subscriber_count: stream.subscriber_count,
    subscribers: stream.subscribers,
  }));
}

export async function resolveZulipStreamId(
  client: ZulipClient,
  streamIdOrName: string,
): Promise<string> {
  // The SDK normalizes channelId params to "stream:NAME" format (via normalizeZulipMessagingTarget)
  // before passing to the plugin. Strip the prefix so we can match against actual stream names.
  const raw = streamIdOrName
    .trim()
    .replace(/^stream:/i, "")
    .trim();
  const trimmed = raw;
  // If it's already a numeric ID, return it
  if (/^\d+$/.test(trimmed)) {
    return trimmed;
  }
  // Otherwise, look up the stream by name
  const subscriptions = await fetchZulipSubscriptions(client, { includeAllPublic: true });
  const found = subscriptions.find((sub) => sub.name?.toLowerCase() === trimmed.toLowerCase());
  if (found?.stream_id) {
    return String(found.stream_id);
  }
  // Fall back to fetching all streams
  const streams = await fetchZulipStreams(client);
  const foundStream = streams.find(
    (stream) => stream.name?.toLowerCase() === trimmed.toLowerCase(),
  );
  if (foundStream) {
    return foundStream.id;
  }
  throw new Error(`Zulip stream not found: ${streamIdOrName}`);
}

export async function createZulipStream(
  client: ZulipClient,
  params: {
    name: string;
    description?: string;
    principals?: Array<string | number>;
    announce?: boolean;
    inviteOnly?: boolean;
    isWebPublic?: boolean;
    isDefaultStream?: boolean;
    historyPublicToSubscribers?: boolean;
  },
): Promise<void> {
  const subscriptions: Array<{ name: string; description?: string }> = [
    {
      name: params.name,
      ...(params.description ? { description: params.description } : {}),
    },
  ];
  const body = new URLSearchParams({
    subscriptions: JSON.stringify(subscriptions),
  });
  if (params.principals && params.principals.length > 0) {
    body.set("principals", JSON.stringify(params.principals));
  }
  if (params.announce !== undefined) {
    body.set("announce", String(params.announce));
  }
  if (params.inviteOnly !== undefined) {
    body.set("invite_only", String(params.inviteOnly));
  }
  if (params.isWebPublic !== undefined) {
    body.set("is_web_public", String(params.isWebPublic));
  }
  if (params.isDefaultStream !== undefined) {
    body.set("is_default_stream", String(params.isDefaultStream));
  }
  if (params.historyPublicToSubscribers !== undefined) {
    body.set("history_public_to_subscribers", String(params.historyPublicToSubscribers));
  }
  const payload = await client.request<ZulipApiResponse>("/users/me/subscriptions", {
    method: "POST",
    body: body.toString(),
  });
  assertSuccess(payload, "Zulip stream create failed");
}

export async function updateZulipStream(
  client: ZulipClient,
  params: {
    streamId: string;
    description?: string;
    newName?: string;
    isPrivate?: boolean;
    isWebPublic?: boolean;
    historyPublicToSubscribers?: boolean;
    isDefaultStream?: boolean;
  },
): Promise<void> {
  const body = new URLSearchParams();
  if (params.description !== undefined) {
    body.set("description", params.description);
  }
  if (params.newName !== undefined) {
    body.set("new_name", params.newName);
  }
  if (params.isPrivate !== undefined) {
    body.set("is_private", String(params.isPrivate));
  }
  if (params.isWebPublic !== undefined) {
    body.set("is_web_public", String(params.isWebPublic));
  }
  if (params.historyPublicToSubscribers !== undefined) {
    body.set("history_public_to_subscribers", String(params.historyPublicToSubscribers));
  }
  if (params.isDefaultStream !== undefined) {
    body.set("is_default_stream", String(params.isDefaultStream));
  }
  const payload = await client.request<ZulipApiResponse>(`/streams/${validateZulipResourceId(params.streamId, "streamId")}` as const, {
    method: "PATCH",
    body: body.toString(),
  });
  assertSuccess(payload, "Zulip stream update failed");
}

export async function deleteZulipStream(client: ZulipClient, streamId: string): Promise<void> {
  const payload = await client.request<ZulipApiResponse>(`/streams/${validateZulipResourceId(streamId, "streamId")}` as const, {
    method: "DELETE",
  });
  assertSuccess(payload, "Zulip stream delete failed");
}

export async function addZulipReaction(
  client: ZulipClient,
  params: {
    messageId: string;
    emojiName: string;
    emojiCode?: string;
    reactionType?: string;
  },
): Promise<void> {
  const body = new URLSearchParams({
    emoji_name: params.emojiName,
  });
  if (params.emojiCode) {
    body.set("emoji_code", params.emojiCode);
  }
  if (params.reactionType) {
    body.set("reaction_type", params.reactionType);
  }
  const payload = await zulipRequestWithRetry<ZulipApiResponse>(
    client,
    `/messages/${validateZulipResourceId(params.messageId, "messageId")}/reactions`,
    { method: "POST", body: body.toString() },
  );
  if (isHarmlessReactionError(payload, "add")) {
    return;
  }
  assertSuccess(payload, "Zulip add reaction failed");
}

export async function removeZulipReaction(
  client: ZulipClient,
  params: {
    messageId: string;
    emojiName?: string;
    emojiCode?: string;
    reactionType?: string;
  },
): Promise<void> {
  const qs = new URLSearchParams();
  if (params.emojiName) {
    qs.set("emoji_name", params.emojiName);
  }
  if (params.emojiCode) {
    qs.set("emoji_code", params.emojiCode);
  }
  if (params.reactionType) {
    qs.set("reaction_type", params.reactionType);
  }
  const suffix = qs.toString();
  const payload = await zulipRequestWithRetry<ZulipApiResponse>(
    client,
    `/messages/${validateZulipResourceId(params.messageId, "messageId")}/reactions${suffix ? `?${suffix}` : ""}`,
    { method: "DELETE" },
  );
  if (isHarmlessReactionError(payload, "remove")) {
    return;
  }
  assertSuccess(payload, "Zulip remove reaction failed");
}

export async function editZulipMessage(
  client: ZulipClient,
  params: {
    messageId: string;
    content: string;
    credentialNotice?: boolean;
  },
): Promise<void> {
  const body = new URLSearchParams({
    content: params.content,
  });
  const payload = await client.request<ZulipApiResponse>(`/messages/${validateZulipResourceId(params.messageId, "messageId")}`, {
    method: "PATCH",
    body: body.toString(),
    credentialNotice: params.credentialNotice,
  });
  assertSuccess(payload, "Zulip edit message failed");
}

export async function deleteZulipMessage(
  client: ZulipClient,
  params: {
    messageId: string;
  },
): Promise<void> {
  const payload = await client.request<ZulipApiResponse>(`/messages/${validateZulipResourceId(params.messageId, "messageId")}`, {
    method: "DELETE",
  });
  assertSuccess(payload, "Zulip delete message failed");
}

export async function updateZulipMessageFlags(
  client: ZulipClient,
  params: {
    messageIds: Array<string | number>;
    flag: "read" | "starred";
    op: "add" | "remove";
  },
): Promise<void> {
  const messageIds = params.messageIds.map((messageId) => {
    return Number(validateZulipResourceId(messageId, "messageId"));
  });
  if (messageIds.length === 0) {
    throw new Error("At least one messageId is required");
  }
  const body = new URLSearchParams({
    messages: JSON.stringify(messageIds),
    flag: params.flag,
    op: params.op,
  });
  const payload = await client.request<ZulipApiResponse>("/messages/flags", {
    method: "POST",
    body: body.toString(),
  });
  assertSuccess(payload, "Zulip update message flags failed");
}

export function createZulipReadBatcher(client: ZulipClient): {
  markRead: (messageId: string | number) => Promise<void>;
} {
  let pending = new Map<string, Array<{ resolve: () => void; reject: (error: unknown) => void }>>();
  let flushScheduled = false;

  const scheduleFlush = () => {
    if (flushScheduled) {
      return;
    }
    flushScheduled = true;
    queueMicrotask(async () => {
      flushScheduled = false;
      const batch = pending;
      pending = new Map();
      try {
        await updateZulipMessageFlags(client, {
          messageIds: Array.from(batch.keys()),
          flag: "read",
          op: "add",
        });
        for (const waiters of batch.values()) {
          for (const waiter of waiters) {
            waiter.resolve();
          }
        }
      } catch (error) {
        for (const waiters of batch.values()) {
          for (const waiter of waiters) {
            waiter.reject(error);
          }
        }
      }
      if (pending.size > 0) {
        scheduleFlush();
      }
    });
  };

  return {
    markRead(messageId) {
      const key = String(messageId);
      return new Promise<void>((resolve, reject) => {
        const waiters = pending.get(key) ?? [];
        waiters.push({ resolve, reject });
        pending.set(key, waiters);
        scheduleFlush();
      });
    },
  };
}

export async function fetchZulipMessages(
  client: ZulipClient,
  params: {
    stream: string | number;
    topic?: string;
    limit?: number;
  },
): Promise<ZulipMessage[]> {
  const limit = Math.min(Math.max(1, params.limit ?? 50), 1000);
  const narrow = [{ operator: "stream", operand: params.stream } as Record<string, unknown>];
  if (params.topic !== undefined) {
    narrow.push({ operator: "topic", operand: params.topic });
  }
  const qs = new URLSearchParams({
    anchor: "newest",
    num_before: String(limit),
    num_after: "0",
    narrow: JSON.stringify(narrow),
    allow_empty_topic_name: "true",
  });
  const payload = await client.request<ZulipApiResponse & { messages?: ZulipMessage[] }>(
    `/messages?${qs.toString()}`,
  );
  assertSuccess(payload, "Zulip /messages failed");
  return payload.messages ?? [];
}

export async function searchZulipMessages(
  client: ZulipClient,
  params: {
    query: string;
    stream?: string;
    topic?: string;
    limit?: number;
  },
): Promise<ZulipMessage[]> {
  const limit = Math.min(Math.max(1, params.limit ?? 50), 1000);
  const narrow: Array<Record<string, unknown>> = [{ operator: "search", operand: params.query }];
  if (params.stream) {
    narrow.push({ operator: "stream", operand: params.stream });
  }
  if (params.topic !== undefined) {
    narrow.push({ operator: "topic", operand: params.topic });
  }
  const qs = new URLSearchParams({
    anchor: "newest",
    num_before: String(limit),
    num_after: "0",
    narrow: JSON.stringify(narrow),
    allow_empty_topic_name: "true",
  });
  const payload = await client.request<ZulipApiResponse & { messages?: ZulipMessage[] }>(
    `/messages?${qs.toString()}`,
  );
  assertSuccess(payload, "Zulip search failed");
  return payload.messages ?? [];
}
