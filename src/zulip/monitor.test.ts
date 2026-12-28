import { readdir, readFile, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { RuntimeEnv } from "../sdk.js";
import { zulipThreading } from "../threading.js";

// Tests that import the host's private build files only hold for the SDK the package is built
// against (openclaw.build); the weekly compatibility run swaps in newer hosts whose internals differ.
const readJson = async (path: string | URL) => JSON.parse(await readFile(path, "utf8"));
const pinnedOpenClawVersion = (await readJson(new URL("../../package.json", import.meta.url))).openclaw.build.openclawVersion as string;
const installedOpenClawVersion = (await readJson(join(
  dirname(dirname(dirname(createRequire(import.meta.url).resolve("openclaw/plugin-sdk/core")))), "package.json",
))).version as string;
const onPinnedOpenClaw = installedOpenClawVersion === pinnedOpenClawVersion;

// Most monitor contracts omit binding storage; the approval replay regression
// explicitly opts into real storage through the public SDK factory seam.
const bindingStorageMock = vi.hoisted(() => ({ open: undefined as undefined | ((plugin: string, options: any) => any) }));
vi.mock("openclaw/plugin-sdk/plugin-state-store-runtime", () => ({
  createPluginStateKeyedStoreV2: (...args: [string, any]) => bindingStorageMock.open?.(...args),
}));

const approvalGatewayMocks = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("openclaw/plugin-sdk/approval-gateway-runtime", () => ({ resolveApprovalOverGateway: approvalGatewayMocks.resolve }));

const approvalObserverMocks = vi.hoisted(() => ({ create: vi.fn(), start: vi.fn(), stop: vi.fn(), request: vi.fn() }));
vi.mock("openclaw/plugin-sdk/gateway-runtime", () => ({
  createOperatorApprovalsGatewayClient: approvalObserverMocks.create,
  startGatewayClientWhenEventLoopReady: approvalObserverMocks.start,
}));

const questionRuntimeMocks = vi.hoisted(() => ({
  registerChannelDelivery: vi.fn(),
  resolveOption: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/question-gateway-runtime", () => ({
  questionGatewayRuntime: {
    readAskUserQuestionId: vi.fn(
      (payload: { channelData?: { askUser?: { questionId?: string } } }) =>
        payload.channelData?.askUser?.questionId,
    ),
    registerChannelDelivery: questionRuntimeMocks.registerChannelDelivery,
    resolveOption: questionRuntimeMocks.resolveOption,
  },
}));

const state = vi.hoisted(() => {
  const createMemoryKeyedStore = <T>(maxEntries = Number.MAX_SAFE_INTEGER) => {
    const values = new Map<string, { key: string; value: T; createdAt: number }>();
    const enforceLimit = (key: string) => {
      if (!values.has(key) && values.size >= maxEntries) {
        throw new Error("PLUGIN_STATE_LIMIT_EXCEEDED");
      }
    };
    return {
      maxEntries,
      register: vi.fn(async (key: string, value: T) => {
        enforceLimit(key);
        values.set(key, { key, value, createdAt: Date.now() });
      }),
      registerIfAbsent: vi.fn(async (key: string, value: T) => {
        if (values.has(key)) {
          return false;
        }
        enforceLimit(key);
        values.set(key, { key, value, createdAt: Date.now() });
        return true;
      }),
      lookup: vi.fn(async (key: string) => values.get(key)?.value),
      update: vi.fn(async (key: string, update: (current: T | undefined) => T | undefined) => {
        const next = update(values.get(key)?.value);
        if (next === undefined) return false;
        enforceLimit(key);
        values.set(key, { key, value: next, createdAt: Date.now() });
        return true;
      }),
      consume: vi.fn(async (key: string) => {
        const value = values.get(key)?.value;
        values.delete(key);
        return value;
      }),
      delete: vi.fn(async (key: string) => values.delete(key)),
      entries: vi.fn(async () => Array.from(values.values())),
      clear: vi.fn(async () => {
        values.clear();
      }),
    };
  };

  const createMemoryIngressQueue = () => {
    const pending = new Map<string, Record<string, any>>();
    const completed = new Map<string, Record<string, any>>();
    return {
      enqueue: vi.fn(async (
        id: string,
        payload: unknown,
        options: { metadata?: unknown; receivedAt?: number } = {},
      ) => {
        const completedRecord = completed.get(id);
        if (completedRecord) {
          return { kind: "completed", duplicate: true, record: completedRecord };
        }
        const pendingRecord = pending.get(id);
        if (pendingRecord) {
          return { kind: "pending", duplicate: true, record: pendingRecord };
        }
        const receivedAt = options.receivedAt ?? Date.now();
        const record = {
          id,
          channelId: "zulip",
          accountId: "default",
          queueName: "default",
          payload,
          ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
          receivedAt,
          updatedAt: receivedAt,
          attempts: 0,
        };
        pending.set(id, record);
        return { kind: "accepted", duplicate: false, record };
      }),
      listPending: vi.fn(async () => [...pending.values()]),
      listClaims: vi.fn(async () => []),
      claimNext: vi.fn(async () => null),
      claim: vi.fn(async () => null),
      complete: vi.fn(async (
        id: string,
        options: { metadata?: unknown; completedAt?: number } = {},
      ) => {
        if (!pending.has(id) && completed.has(id)) {
          return false;
        }
        pending.delete(id);
        completed.set(id, {
          id,
          channelId: "zulip",
          accountId: "default",
          queueName: "default",
          completedAt: options.completedAt ?? Date.now(),
          ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
        });
        return true;
      }),
      release: vi.fn(async (
        id: string,
        options: { lastError?: string; releasedAt?: number } = {},
      ) => {
        const record = pending.get(id);
        if (!record) {
          return false;
        }
        const releasedAt = options.releasedAt ?? Date.now();
        pending.set(id, {
          ...record,
          updatedAt: releasedAt,
          attempts: Number(record.attempts ?? 0) + 1,
          lastAttemptAt: releasedAt,
          ...(options.lastError === undefined ? {} : { lastError: options.lastError }),
        });
        return true;
      }),
      fail: vi.fn(async () => false),
      delete: vi.fn(async (id: string) => pending.delete(id)),
      recoverStaleClaims: vi.fn(async () => 0),
      prune: vi.fn(async () => 0),
    };
  };

  const createCore = () => {
    const dispatchReplyWithBufferedBlockDispatcher = vi.fn(async () => {});
    const dispatch = vi.fn(async ({
      cfg,
      route,
      ctxPayload,
      delivery,
      dispatcherOptions,
      replyPipeline,
      replyOptions,
    }: Record<string, any>) => ({
      admission: { kind: "dispatch" },
      dispatched: true,
      ctxPayload,
      routeSessionKey: route.sessionKey,
      dispatchResult: await dispatchReplyWithBufferedBlockDispatcher({
        ctx: ctxPayload,
        cfg,
        dispatcherOptions: {
          ...replyPipeline,
          onReplyStart: replyPipeline?.typingCallbacks?.onReplyStart,
          onIdle: replyPipeline?.typingCallbacks?.onIdle,
          onCleanup: replyPipeline?.typingCallbacks?.onCleanup,
          ...dispatcherOptions,
          deliver: delivery.deliver,
          onError: delivery.onError,
        },
        replyOptions,
      }),
    }));
    return {
      config: {
      channels: {
        zulip: {},
      },
      commands: {},
      session: {},
    },
    logging: {
      getChildLogger: () => ({ debug: vi.fn() }),
      shouldLogVerbose: () => false,
    },
    state: undefined as
      | undefined
      | {
          openKeyedStore: ReturnType<typeof vi.fn>;
          openKeyedStoreV2?: ReturnType<typeof vi.fn>;
          openChannelIngressQueue: ReturnType<typeof vi.fn>;
        },
    system: {
      enqueueSystemEvent: vi.fn(),
    },
    agent: {
      session: {
        resolveStorePath: vi.fn((_store?: string, _options?: { agentId: string }) => "/tmp/openclaw-session-store.json"),
      },
    },
    channel: {
      media: {
        saveMediaBuffer: vi.fn(),
      },
      mentions: {
        buildMentionRegexes: vi.fn(() => []),
        matchesMentionPatterns: vi.fn(() => false),
      },
      commands: {
        shouldHandleTextCommands: vi.fn(() => false),
      },
      text: {
        hasControlCommand: vi.fn(() => false),
        resolveTextChunkLimit: vi.fn(() => 4000),
        resolveMarkdownTableMode: vi.fn(() => "preserve"),
        resolveChunkMode: vi.fn(() => "none"),
        chunkMarkdownTextWithMode: vi.fn((text: string) => [text]),
        convertMarkdownTables: vi.fn((text: string) => text),
      },
      groups: {
        resolveRequireMention: vi.fn(() => false),
      },
      activity: {
        record: vi.fn(),
      },
      routing: {
        resolveAgentRoute: vi.fn(() => ({
          agentId: "debbie",
          accountId: "default",
          sessionKey: "agent:debbie:zulip:channel:4",
          mainSessionKey: "agent:debbie:main",
        })),
      },
      inbound: {
        buildContext: vi.fn(),
        dispatch,
      },
      reply: {
        dispatchReplyFromConfig: vi.fn(),
        dispatchReplyWithBufferedBlockDispatcher,
      },
      session: {
        recordInboundSession: vi.fn(async () => {}),
      },
      pairing: {
        buildPairingReply: vi.fn(() => "pairing reply"),
      },
      },
    };
  };

  return {
    createMemoryKeyedStore,
    createMemoryIngressQueue,
    abortController: undefined as AbortController | undefined,
    autoAbort: true,
    durableStores: new Map<string, ReturnType<typeof createMemoryKeyedStore>>(),
    durableQueues: new Map<string, ReturnType<typeof createMemoryIngressQueue>>(),
    pollResponses: [] as Array<Record<string, unknown>>,
    nextQuestionMessageId: 59000,
    pairingAllowFrom: [] as string[],
    pairingUpsertError: undefined as Error | undefined,
    upsertPairingRequest: vi.fn(async () => ({ code: "123456", created: false })),
    streamSubscriptions: [] as Array<Record<string, unknown>>,
    streamLookups: new Map<string, Record<string, unknown> | Error>(),
    downloadedUploads: [] as Array<{ buffer: Buffer; contentType: string; filename: string }>,
    extractedUploadUrls: [] as string[],
    editZulipMessage: vi.fn(async () => {}),
    deleteZulipMessage: vi.fn(async () => {}),
    addZulipReaction: vi.fn(async () => {}),
    removeZulipReaction: vi.fn(async () => {}),
    updateZulipMessageFlags: vi.fn(async () => {}),
    sendMessageZulip: vi.fn(async () => ({ messageId: "outbound-1", channelId: "debbie" })),
    client: {
      authHeader: "fake-auth",
      baseUrl: "https://zulip.example.test",
      fetchImpl: vi.fn(async (_url: string, _init?: RequestInit) => new Response("Unexpected offline request", { status: 400 })),
      request: vi.fn(async (_path: string, _options?: { method?: string; body?: string }) => {
        throw new Error("Unexpected offline API request");
      }),
    },
    botUser: {
      id: 999,
      email: "debbie-bot@zlp.pubnerd.app",
      full_name: "Debbie",
    },
    account: {
      accountId: "default",
      apiKey: "test-key",
      email: "debbie-bot@zlp.pubnerd.app",
      baseUrl: "https://zlp.pubnerd.app",
      streams: ["debbie"],
      requireMention: false,
      chatmode: "normal",
      config: {
        dmPolicy: "open",
        groupPolicy: "open",
        reactions: { enabled: false },
      },
    },
    core: createCore(),
    createCore,
  };
});

vi.mock("../runtime.js", () => ({
  getZulipRuntime: () => state.core,
}));

const registerZulipQueueMock = vi.fn(async () => ({ queueId: "queue-1", lastEventId: 0 }));
const getZulipEventsWithRetryMock = vi.fn(async () => {
  const next = state.pollResponses.shift() ?? { result: "success", events: [] };
  if (state.autoAbort && state.abortController && state.pollResponses.length === 0) {
    const controller = state.abortController;
    setTimeout(() => controller.abort(), 0);
  }
  return next;
});
const deleteZulipQueueMock = vi.fn(async () => {});
const fetchZulipMessagesMock = vi.fn(async () => [] as import("./client.js").ZulipMessage[]);
const fetchZulipSubscriptionsMock = vi.fn(async () => state.streamSubscriptions);
const fetchZulipStreamMock = vi.fn(async (_client: unknown, streamId: string) => {
  const result = state.streamLookups.get(String(streamId));
  if (result instanceof Error) {
    throw result;
  }
  if (result) {
    return result;
  }
  const subscription = state.streamSubscriptions.find(
    (entry) => String(entry.stream_id ?? entry.id ?? "") === String(streamId),
  );
  if (subscription) {
    return subscription;
  }
  throw new Error(`unexpected stream metadata lookup: ${streamId}`);
});

vi.mock("./client.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./client.js")>(),
  createZulipClient: vi.fn(() => state.client),
  fetchZulipMe: vi.fn(async () => state.botUser),
  fetchZulipMessages: fetchZulipMessagesMock,
  fetchZulipStream: fetchZulipStreamMock,
  fetchZulipSubscriptions: fetchZulipSubscriptionsMock,
  normalizeZulipBaseUrl: vi.fn((url?: string) => url ?? ""),
  registerZulipQueue: registerZulipQueueMock,
  getZulipEventsWithRetry: getZulipEventsWithRetryMock,
  deleteZulipQueue: deleteZulipQueueMock,
  sendZulipTyping: vi.fn(async () => {}),
  addZulipReaction: state.addZulipReaction,
  removeZulipReaction: state.removeZulipReaction,
  editZulipMessage: state.editZulipMessage,
  deleteZulipMessage: state.deleteZulipMessage,
  createZulipReadBatcher: vi.fn(() => ({
    markRead: (messageId: string | number) => state.updateZulipMessageFlags(state.client, {
      messageIds: [messageId],
      flag: "read",
      op: "add",
    }),
  })),
}));

vi.mock("./accounts.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./accounts.js")>(),
  resolveZulipRuntimeAccount: vi.fn(async () => state.account),
}));

vi.mock("./send.js", () => ({
  sendMessageZulip: state.sendMessageZulip,
}));

const downloadZulipUploadMock = vi.fn(async () => {
  const next = state.downloadedUploads.shift();
  if (!next) {
    throw new Error("unexpected upload download in test");
  }
  return next;
});
const extractZulipUploadUrlsMock = vi.fn(() => state.extractedUploadUrls);

vi.mock("./uploads.js", () => ({
  downloadZulipUpload: downloadZulipUploadMock,
  extractZulipUploadUrls: extractZulipUploadUrlsMock,
  normalizeZulipEmojiName: vi.fn((name: string) => name),
  sanitizeUploadFilename: vi.fn((name: string) =>
    name
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/[\\/]+/g, "_")
      .split(/_+/g)
      .filter((part) => part && part !== "." && part !== "..")
      .join("_")
      .replace(/\s+/g, " ")
      .trim() || "upload.bin",
  ),
}));

const typingCallbacksMock = vi.fn(() => ({
  onReplyStart: vi.fn(),
  onIdle: vi.fn(),
  onCleanup: vi.fn(),
}));

const readPairingAllowFromMock = vi.fn(async () => state.pairingAllowFrom);

vi.mock("../sdk.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sdk.js")>(),
  createChannelPairingController: vi.fn(() => ({
    upsertPairingRequest: state.upsertPairingRequest,
    readStoreForDmPolicy: readPairingAllowFromMock,
  })),
}));

vi.mock("openclaw/plugin-sdk/channel-outbound", async (importOriginal) => ({
  ...await importOriginal<typeof import("openclaw/plugin-sdk/channel-outbound")>(),
  createTypingCallbacks: typingCallbacksMock,
}));

vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => ({
  ...await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>(),
  formatInboundEnvelope: vi.fn(({ body }: { body: string }) => body),
  logInboundDrop: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/channel-feedback", async (importOriginal) => ({
  ...await importOriginal<typeof import("openclaw/plugin-sdk/channel-feedback")>(),
  logTypingFailure: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/temp-path", () => ({
  resolvePreferredOpenClawTmpDir: vi.fn(() => "/tmp"),
}));

function makeChannelMessage(id: number) {
  return {
    id,
    sender_id: 123,
    sender_email: "user8@zlp.pubnerd.app",
    sender_full_name: "Ian F",
    type: "stream",
    stream_id: 4,
    display_recipient: "debbie",
    subject: "zulip-plugin-pr",
    content: "ping test",
    timestamp: 1_750_000_000,
  };
}


function makePrivateMessage(id: number, senderEmail = "user8@zlp.pubnerd.app") {
  return {
    id,
    sender_id: 123,
    sender_email: senderEmail,
    sender_full_name: "Ian F",
    type: "private",
    display_recipient: [
      { id: 123, email: senderEmail, full_name: "Ian F" },
      {
        id: 999,
        email: "debbie-bot@zlp.pubnerd.app",
        full_name: "Debbie",
      },
    ],
    content: "ping dm",
    timestamp: 1_750_000_000,
  };
}

async function runMonitorOnce(
  controller = new AbortController(),
  runtime?: RuntimeEnv,
  options: {
    statusSink?: (patch: Record<string, unknown>) => void;
    email?: string;
    baseUrl?: string;
  } = {},
) {
  const { monitorZulipProvider } = await import("./monitor.js");
  state.abortController = controller;
  await monitorZulipProvider({
    config: state.core.config,
    runtime,
    email: options.email,
    baseUrl: options.baseUrl,
    abortSignal: state.abortController.signal,
    statusSink: options.statusSink,
  });
}

const testDurableIdentity = () => ({ realmUrl: state.account.baseUrl, botUserId: state.botUser.id });

function enableDurableInboundJournal(
  journalOptions: {
    completedLookupFailuresAfterAccept?: number;
    completedLookupFailureIds?: readonly string[];
    deferredPendingListFailures?: number;
    queueCompletionFailures?: number;
  } = {},
) {
  state.durableStores = new Map();
  state.durableQueues = new Map();
  let postAcceptLookupFailed = false;
  state.core.state = {
    openKeyedStore: vi.fn((options: { namespace: string }) => {
      const existing = state.durableStores.get(options.namespace);
      if (existing) {
        return existing;
      }
      const store = state.createMemoryKeyedStore(options.maxEntries);
      if (options.namespace.includes(".completed.")) {
        let failuresRemaining = journalOptions.completedLookupFailuresAfterAccept ?? 0;
        const failureIds = new Set(journalOptions.completedLookupFailureIds ?? []);
        const lookupCounts = new Map<string, number>();
        const lookup = store.lookup.getMockImplementation();
        store.lookup.mockImplementation(async (key: string) => {
          const count = (lookupCounts.get(key) ?? 0) + 1;
          lookupCounts.set(key, count);
          const targetedFailure = count === 2 && failureIds.delete(key);
          if (count === 2 && (targetedFailure || failuresRemaining > 0)) {
            if (!targetedFailure) {
              failuresRemaining -= 1;
            }
            postAcceptLookupFailed = true;
            throw new Error("synthetic legacy lookup failure");
          }
          return await lookup?.(key);
        });
      }
      state.durableStores.set(options.namespace, store);
      return store;
    }),
    openChannelIngressQueue: vi.fn((options: { accountId?: string } = {}) => {
      const accountId = options.accountId ?? "default";
      const existing = state.durableQueues.get(accountId);
      if (existing) {
        return existing;
      }
      const queue = state.createMemoryIngressQueue();
      const complete = queue.complete.getMockImplementation();
      let queueCompletionFailuresRemaining = journalOptions.queueCompletionFailures ?? 0;
      queue.complete.mockImplementation(async (...args) => {
        if (queueCompletionFailuresRemaining > 0) {
          queueCompletionFailuresRemaining -= 1;
          throw new Error("synthetic queue completion failure");
        }
        return await complete?.(...args);
      });
      const listPending = queue.listPending.getMockImplementation();
      let pendingListFailuresRemaining = journalOptions.deferredPendingListFailures ?? 0;
      queue.listPending.mockImplementation(async () => {
        if (postAcceptLookupFailed && pendingListFailuresRemaining > 0) {
          pendingListFailuresRemaining -= 1;
          throw new Error("synthetic deferred pending-list failure");
        }
        return await listPending?.();
      });
      state.durableQueues.set(accountId, queue);
      return queue;
    }),
  };
}

async function realIngressFixture() {
  const root = await mkdtemp(join(tmpdir(), "zulip148-storage-"));
  const dist = dirname(dirname(createRequire(import.meta.url).resolve("openclaw/plugin-sdk/core")));
  const file = (await readdir(dist)).find(name => /^ingress-queue-.*\.mjs$/.test(name))!;
  const { t: createQueue } = await import(pathToFileURL(join(dist, file)).href);
  const { createPluginStateSyncKeyedStore } = await vi.importActual<any>("openclaw/plugin-sdk/plugin-state-store-runtime");
  const env = { ...process.env, OPENCLAW_STATE_DIR: root };
  const raw = createQueue({ stateDir: root, channelId: "zulip", accountId: "default" });
  const enqueue = raw.enqueue;
  const observations: number[] = [];
  const admissions: string[] = [];
  raw.enqueue = async (...args: any[]) => {
    const result = await enqueue(...args);
    observations.push((await raw.listPending({ limit: "all" })).length);
    if (result.kind === "accepted") admissions.push(args[0]);
    return result;
  };
  state.core.state = {
    openKeyedStore: vi.fn(options => createPluginStateSyncKeyedStore("zulip", { ...options, env })),
    openChannelIngressQueue: vi.fn(() => raw),
  };
  const api = await import("./durable-receive.js");
  const journal = api.createZulipDurableInboundReceiveJournal("default", testDurableIdentity());
  const id = (messageId: number | string) => api.createZulipDurableInboundMessageId({ accountId: "default", identity: testDurableIdentity(), messageId: String(messageId) });
  const message = (messageId: number) => ({ ...makeChannelMessage(messageId), timestamp: Math.floor(Date.now() / 1000) });
  const seed = async (count: number, mentioned = false) => {
    for (let index = 0; index < count; index++) {
      const value = { ...message(98000000 + index), ...(mentioned ? { flags: ["mentioned"] } : {}) };
      await raw.enqueue(id(value.id), { message: value, receivedAt: Date.now(), identityFingerprint: api.fingerprintZulipDurableInboundIdentity(testDurableIdentity()) });
    }
  };
  return { root, raw, journal, id, message, seed, observations, admissions, dispose: () => rm(root, { recursive: true, force: true }) };
}

async function pumpUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 10000) {
  // Fake elapsed time does not bound the real SDK's asynchronous storage work.
  const deadline = performance.now() + timeoutMs;
  do {
    if (await predicate()) return;
    await vi.advanceTimersByTimeAsync(250);
  } while (performance.now() < deadline);
  if (await predicate()) return;
  throw new Error("synthetic monitor did not reach the expected boundary");
}

describe("monitorZulipProvider", () => {
  it("pumpUntil accepts a predicate satisfied by the last timer advance", async () => {
    vi.useFakeTimers();
    let ready = false;
    setTimeout(() => { ready = true; }, 250);
    await expect(pumpUntil(() => ready, 0)).resolves.toBeUndefined();
  });

  it.each([false, true])("reports connected before polling a %s resumed queue and after an empty poll", async resumed => {
    vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
    enableDurableInboundJournal();
    if (resumed) {
      const { openZulipQueueCheckpoint } = await import("./queue-checkpoint.js");
      const { fingerprintZulipQueueRegistration } = await import("./client.js");
      await openZulipQueueCheckpoint(state.core.state, "default")!.save({ version: 1,
        realmOrigin: new URL(state.account.baseUrl).origin, botUserId: "999",
        registrationFingerprint: fingerprintZulipQueueRegistration({ eventTypes: ["message", "reaction"] }),
        queueId: "healthy-saved", lastEventId: 0 });
    }
    const statusSink = vi.fn();
    const controller = new AbortController();
    let connectedBeforePoll = false;
    getZulipEventsWithRetryMock.mockImplementationOnce(async () => {
      connectedBeforePoll = statusSink.mock.calls.some(([patch]) => patch.connected === true);
      statusSink.mockClear();
      controller.abort();
      return { result: "success", events: [] };
    });
    await runMonitorOnce(controller, undefined, { statusSink });
    expect(connectedBeforePoll).toBe(true);
    expect(statusSink).toHaveBeenCalledWith({ connected: true, lastConnectedAt: expect.any(Number) });
    expect(registerZulipQueueMock).toHaveBeenCalledTimes(resumed ? 0 : 1);
  });

  it("reports connected after replacing an expired queue before polling it", async () => {
    const controller = new AbortController();
    const statusSink = vi.fn();
    let connectedBeforeReplacementPoll = false;
    getZulipEventsWithRetryMock.mockImplementationOnce(async () => {
      statusSink.mockClear();
      return { result: "error", code: "BAD_EVENT_QUEUE_ID", events: [] };
    }).mockImplementationOnce(async () => {
      connectedBeforeReplacementPoll = statusSink.mock.calls.some(([patch]) => patch.connected === true);
      controller.abort();
      return { result: "success", events: [] };
    });
    await runMonitorOnce(controller, undefined, { statusSink });
    expect(connectedBeforeReplacementPoll).toBe(true);
    expect(registerZulipQueueMock).toHaveBeenCalledTimes(2);
  });

  it("keeps polling reactions and new messages while five dispatches wait for approval", async () => {
    vi.useFakeTimers();
    enableDurableInboundJournal();
    state.autoAbort = false;
    const controller = new AbortController();
    const { zulipApprovalReactions } = await import("./approval-reactions.js");
    const react = vi.spyOn(zulipApprovalReactions, "react").mockResolvedValue(undefined);
    state.core.channel.inbound.dispatch.mockImplementation(() => new Promise(() => {}));
    const messages = Array.from({ length: 6 }, (_, i) => makeChannelMessage(9820200 + i));
    const reaction = { id: 6, type: "reaction", op: "add", message_id: 700, user_id: 123, emoji_name: "thumbs_up" };
    state.pollResponses = [
      { events: messages.slice(0, 5).map((message, i) => ({ id: i + 1, type: "message", message })) },
      { events: [reaction, { id: 7, type: "message", message: messages[5] }] },
    ];
    // Dispatch deliberately never settles, including during teardown.
    void runMonitorOnce(controller);
    try {
      await vi.waitFor(() => expect(state.core.channel.inbound.dispatch).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(3000);
      expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(6);
      expect(react).toHaveBeenCalledWith(expect.objectContaining({ event: reaction }));
      expect(state.core.channel.inbound.dispatch.mock.calls.map(([params]) => params.ctxPayload.MessageSid))
        .toEqual(messages.map(message => String(message.id)));
      expect(getZulipEventsWithRetryMock.mock.calls[1][1].lastEventId).toBe(5);
    } finally {
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      react.mockRestore();
    }
  });

  it("bounds in-flight messages before downloads and backpressures subsequent polls", async () => {
    vi.useFakeTimers();
    state.autoAbort = false;
    const controller = new AbortController();
    const messages = Array.from({ length: 10 }, (_, i) => makeChannelMessage(9820000 + i));
    const started: string[] = [];
    const releases: Array<() => void> = [];
    let active = 0;
    let peak = 0;
    state.extractedUploadUrls = ["https://zulip.example.test/user_uploads/small.bin"];
    downloadZulipUploadMock.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await new Promise<void>(resolve => releases.push(resolve));
      active--;
      return null;
    });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ ctx }: any) => {
      started.push(ctx.MessageSid);
    });
    state.pollResponses = [{ result: "success", events: messages.map((message, i) => ({ id: i + 1, type: "message", message })) }];
    const running = runMonitorOnce(controller);
    try {
      await vi.waitFor(() => expect(downloadZulipUploadMock).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(3000);
      expect(downloadZulipUploadMock).toHaveBeenCalledTimes(4);
      expect(getZulipEventsWithRetryMock).toHaveBeenCalledTimes(1);
      for (let i = 0; i < messages.length; i++) {
        releases.shift()?.();
        await vi.advanceTimersByTimeAsync(250);
      }
      expect(peak).toBe(4);
      expect(started).toEqual(messages.map(message => String(message.id)));
      expect(getZulipEventsWithRetryMock.mock.calls[1][1].lastEventId).toBe(10);
    } finally {
      controller.abort();
      releases.splice(0).forEach(release => release());
      await running;
      downloadZulipUploadMock.mockImplementation(async () => state.downloadedUploads.shift() ?? null);
    }
  });

  it.each(["early return", "pre-dispatch error", "dispatch error", "success"])("releases slots exactly once after %s", async outcome => {
    vi.useFakeTimers();
    state.autoAbort = false;
    const controller = new AbortController();
    const releases: Array<() => void> = [];
    const baseId = 9820300 + ["early return", "pre-dispatch error", "dispatch error", "success"].indexOf(outcome) * 100;
    const messages = Array.from({ length: 12 }, (_, i) => makeChannelMessage(baseId + i));
    // Messages authored by the bot are ignored before media processing.
    if (outcome === "early return") messages.slice(0, 4).forEach(message => { message.sender_id = 999; });
    if (outcome === "pre-dispatch error") {
      for (let i = 0; i < 4; i++) state.core.channel.inbound.buildContext.mockImplementationOnce(() => { throw new Error("context failed"); });
    }
    if (outcome === "dispatch error") {
      for (let i = 0; i < 4; i++) state.core.channel.inbound.dispatch.mockRejectedValueOnce(new Error("dispatch failed"));
    }
    state.extractedUploadUrls = ["https://zulip.example.test/user_uploads/small.bin"];
    downloadZulipUploadMock.mockImplementation(async () => {
      if (downloadZulipUploadMock.mock.calls.length <= (outcome === "early return" ? 0 : 4)) return null;
      await new Promise<void>(resolve => releases.push(resolve));
      return null;
    });
    state.pollResponses = [{ events: messages.map((message, i) => ({ id: i + 1, type: "message", message })) }];
    const running = runMonitorOnce(controller);
    try {
      await vi.waitFor(() => expect(downloadZulipUploadMock).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(4000);
      expect(releases).toHaveLength(4);
      expect(getZulipEventsWithRetryMock).toHaveBeenCalledTimes(1);
      expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(
        outcome === "dispatch error" || outcome === "success" ? 4 : 0,
      );
      if (outcome === "pre-dispatch error") expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(4);
      releases.shift()!();
      await vi.advanceTimersByTimeAsync(250);
      expect(releases).toHaveLength(4);
    } finally {
      controller.abort();
      releases.splice(0).forEach(release => release());
      await running;
      downloadZulipUploadMock.mockImplementation(async () => state.downloadedUploads.shift() ?? null);
    }
  });

  it("aborts a full in-flight queue and journals the waiting message and batch tail", async () => {
    vi.useFakeTimers();
    enableDurableInboundJournal();
    state.autoAbort = false;
    const controller = new AbortController();
    state.extractedUploadUrls = ["https://zulip.example.test/user_uploads/small.bin"];
    downloadZulipUploadMock.mockImplementation(async () => {
      if (!controller.signal.aborted) {
        await new Promise<void>(resolve => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      return null;
    });
    const messages = Array.from({ length: 9 }, (_, i) => makeChannelMessage(9820100 + i));
    state.pollResponses = [{ result: "success", events: messages.map((message, i) => ({ id: i + 20, type: "message", message })) }];
    const running = runMonitorOnce(controller);
    try {
      await vi.waitFor(() => expect(downloadZulipUploadMock).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(3000);
      expect(downloadZulipUploadMock).toHaveBeenCalledTimes(4);
      expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
      expect(getZulipEventsWithRetryMock).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
      await running;
      downloadZulipUploadMock.mockImplementation(async () => state.downloadedUploads.shift() ?? null);
    }
    expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
    const { createZulipDurableInboundReceiveJournal } = await import("./durable-receive.js");
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    expect((await journal.pending()).map(record => (record.payload as any).message.id).sort()).toEqual(messages.map(message => message.id));
    expect(deleteZulipQueueMock).toHaveBeenCalledTimes(1);
  });

  describe("authenticated sender allowlists", () => {
    const cases = [
      { entry: "owner@test", name: "owner@test", allowed: false },
      { entry: "456", name: "456", allowed: false },
      { entry: "owner@test", name: "user:owner@test", allowed: false },
      { entry: "owner@test", name: "zulip:owner@test", allowed: false },
      { entry: "owner@test", name: "@owner@test", allowed: false },
      { entry: "owner@test", name: "OWNER@TEST", allowed: false },
      { entry: "USER:USER8@ZLP.PUBNERD.APP", name: "Ian F", allowed: true },
      { entry: "zulip:123", name: "Ian F", allowed: true },
    ];
    for (const surface of ["dm", "group", "command"] as const) {
      it.each(cases)(surface + " uses email or user ID, not display name: $entry / $name", async ({ entry, name, allowed }) => {
        state.account.config.dmPolicy = "allowlist";
        state.account.config.groupPolicy = surface === "command" ? "open" : "allowlist";
        state.account.config.allowFrom = surface === "group" ? [] : [entry];
        state.account.config.groupAllowFrom = surface === "group" ? [entry] : [];
        const id = 9910001 + cases.findIndex(row => row.entry === entry && row.name === name) + ["dm", "group", "command"].indexOf(surface) * 100;
        const message = surface === "dm" ? makePrivateMessage(id) : makeChannelMessage(id);
        message.sender_full_name = name;
        if (surface === "command") {
          message.content = "/status";
          state.core.channel.commands.shouldHandleTextCommands.mockReturnValue(true);
          state.core.channel.text.hasControlCommand.mockReturnValue(true);
        }
        state.pollResponses = [{ events: [{ id: 1, type: "message", message }] }];
        await runMonitorOnce();
        expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(allowed ? 1 : 0);
      });
    }
    it("fails closed without authenticated identity even with wildcard access", async () => {
      state.account.config.allowFrom = ["*"];
      const message = { ...makePrivateMessage(9910002), sender_email: "", sender_id: undefined, sender_full_name: "owner@test" };
      state.pollResponses = [{ events: [{ id: 1, type: "message", message }] }];
      await runMonitorOnce();
      expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
    });
  });
describe("reaction continuation ingress", () => {
  const reaction = { id: 1, type: "reaction", op: "add", message_id: 81001,
    user_id: 123, emoji_name: "fast_forward", reaction_type: "unicode_emoji" };
  function setup(target = { ...makeChannelMessage(81001), sender_id: 999 }) {
    reaction.message_id += 1;
    target.id = reaction.message_id;
    enableDurableInboundJournal();
    state.account.config.reactionTriggers = { enabled: true };
    state.client.request.mockImplementation(async (path: string) => {
      if (path === "/users/123") return { result: "success", user: { user_id: 123, email: "user8@zlp.pubnerd.app", full_name: "Ian F", is_bot: false } };
      if (path.split("?")[0] === "/messages/" + reaction.message_id) {
        // Like Zulip, report the empty topic as "general chat" unless the client opts in.
        const allowEmpty = new URLSearchParams(path.split("?")[1] ?? "").get("allow_empty_topic_name") === "true";
        const subject = (target as { subject?: string }).subject === "" && !allowEmpty ? "general chat" : (target as { subject?: string }).subject;
        return { result: "success", message: { ...target, subject } };
      }
      throw new Error("Unexpected request " + path);
    });
  }
  it.each(["legacy", "v2", "v2-conflict"])("dispatches one same-topic turn across replay, removal/re-add and monitor restart (%s)", async api => {
    setup();
    const legacyOpen = state.core.state!.openKeyedStore;
    let conflict = api === "v2-conflict";
    if (api !== "legacy") {
      state.core.state!.openKeyedStoreV2 = vi.fn((options: { namespace: string }) => {
        const store = legacyOpen(options);
        const { update: _update, ...dataOnly } = store;
        return {
          ...dataOnly,
          observe: async (key: string) => {
            const value = await store.lookup(key);
            return { value, comparison: JSON.stringify(value) ?? "absent" };
          },
          compareAndApply: async (key: string, comparison: string, intent: { value: unknown }) => {
            if (conflict) { conflict = false; return { status: "conflict" }; }
            if ((JSON.stringify(await store.lookup(key)) ?? "absent") !== comparison) return { status: "conflict" };
            await store.register(key, intent.value);
            return { status: "applied" };
          },
        };
      });
    }
    state.pollResponses = [{ events: [reaction, { ...reaction, id: 2, op: "remove" }, { ...reaction, id: 3 }] }];
    await runMonitorOnce();
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(1);
    if (api !== "legacy") {
      expect(state.core.state!.openKeyedStoreV2).toHaveBeenCalledWith(expect.objectContaining({ namespace: "zulip.reaction-triggers.v1" }));
      for (const store of state.durableStores.values()) expect(store.update).not.toHaveBeenCalled();
    }
    const ctx = state.core.channel.inbound.dispatch.mock.calls[0][0].ctxPayload;
    expect(ctx.SessionKey).toContain("zulip");
    expect(ctx.BodyForAgent).toBe("Go ahead.");
    const { clearZulipAccountMonitorCaches } = await import("./monitor.js");
    clearZulipAccountMonitorCaches("default", true);
    state.durableQueues = new Map();
    state.pollResponses = [{ events: [{ ...reaction, id: 4 }] }];
    await runMonitorOnce();
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(1);
  });
  it.each(["allowlist", "disabled", "mention", "stream", "topic"])("does not bypass %s policy", async guard => {
    setup();
    if (guard === "allowlist") { state.account.config.groupPolicy = "allowlist"; state.account.config.groupAllowFrom = ["other@example.test"]; }
    if (guard === "disabled") state.account.config.groupPolicy = "disabled";
    if (guard === "mention") {
      state.account.requireMention = true;
      state.core.channel.groups.resolveRequireMention.mockImplementation(({ requireMentionOverride }) => requireMentionOverride);
    }
    if (guard === "stream") { state.account.streams = ["other"]; state.account.config.streams = ["other"]; }
    if (guard === "topic") state.account.config.topics = ["other"];
    state.pollResponses = [{ events: [reaction] }];
    await runMonitorOnce();
    expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
    const ledger = state.durableStores.get("zulip.reaction-triggers.v1");
    expect(await ledger?.entries()).toEqual([]);
  });
  it("journals the batch tail when shutdown interrupts a reaction continuation waiting for a slot", async () => {
    vi.useFakeTimers();
    setup();
    state.autoAbort = false;
    const controller = new AbortController();
    state.extractedUploadUrls = ["https://zulip.example.test/user_uploads/small.bin"];
    downloadZulipUploadMock.mockImplementation(async () => {
      if (!controller.signal.aborted) {
        await new Promise<void>(resolve => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      return null;
    });
    const blocking = Array.from({ length: 4 }, (_, i) => makeChannelMessage(9830100 + i));
    const tail = Array.from({ length: 2 }, (_, i) => makeChannelMessage(9830200 + i));
    state.pollResponses = [{ result: "success", events: [
      ...blocking.map((message, i) => ({ id: i + 40, type: "message", message })),
      { ...reaction, id: 44 },
      ...tail.map((message, i) => ({ id: i + 45, type: "message", message })),
    ] }];
    const running = runMonitorOnce(controller);
    try {
      await vi.waitFor(() => expect(downloadZulipUploadMock).toHaveBeenCalledTimes(4));
      await vi.waitFor(() => expect(state.client.request.mock.calls.some(([path]) => String(path).split("?")[0] === "/messages/" + reaction.message_id)).toBe(true));
      await vi.advanceTimersByTimeAsync(3000);
      expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await running;
      downloadZulipUploadMock.mockImplementation(async () => state.downloadedUploads.shift() ?? null);
    }
    const { createZulipDurableInboundReceiveJournal } = await import("./durable-receive.js");
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    const pendingIds = (await journal.pending()).map(record => (record.payload as any).message.id);
    for (const message of [...blocking, ...tail]) expect(pendingIds).toContain(message.id);
  });
  it("routes an empty-topic reaction continuation to the same session as typed messages in that topic", async () => {
    setup({ ...makeChannelMessage(81001), sender_id: 999, subject: "" });
    state.pollResponses = [{ events: [
      { id: 2, type: "message", message: { ...makeChannelMessage(9840001), subject: "" } },
      { ...reaction, id: 3 },
    ] }];
    state.autoAbort = false;
    const controller = new AbortController();
    const running = runMonitorOnce(controller);
    try {
      await vi.waitFor(() => expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(2), { timeout: 3000 });
    } finally {
      controller.abort();
      await running;
    }
    const keys = state.core.channel.inbound.dispatch.mock.calls.map(([params]) => params.ctxPayload.SessionKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/:topic:v2:[0-9a-f]{64}$/);
    expect(keys[1]).toBe(keys[0]);
    const fetchPath = state.client.request.mock.calls.map(([path]) => String(path))
      .find(path => path.split("?")[0] === "/messages/" + reaction.message_id);
    expect(fetchPath).toBe("/messages/" + reaction.message_id + "?allow_empty_topic_name=true");
  });
  it("ignores reactions on another sender's message", async () => {
    setup({ ...makeChannelMessage(81001), sender_id: 777 });
    state.pollResponses = [{ events: [reaction] }];
    await runMonitorOnce();
    expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
  });
  it("routes a two-person DM to the reacting user's existing direct session", async () => {
    setup({ ...makePrivateMessage(81001), sender_id: 999 } as any);
    state.pollResponses = [{ events: [reaction] }];
    await runMonitorOnce();
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(1);
    const ctx = state.core.channel.inbound.dispatch.mock.calls[0][0].ctxPayload;
    expect(ctx.ChatType).toBe("direct");
    expect(ctx.From).toContain("user8@zlp.pubnerd.app");
  });
  it("routes a group DM reaction to its participant peer instead of the reactor's 1:1", async () => {
    const target = { ...makePrivateMessage(81001), sender_id: 999 };
    target.display_recipient.push({ id: 777, email: "third@test", full_name: "Third" });
    setup(target as any);
    state.pollResponses = [{ events: [reaction] }];
    await runMonitorOnce();
    expect(state.core.channel.routing.resolveAgentRoute).toHaveBeenCalledWith(expect.objectContaining({ peer: { kind: "direct", id: "group:123,777" } }));
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledWith(expect.objectContaining({ ctxPayload: expect.objectContaining({ To: "user:group:123,777", SessionKey: expect.stringMatching(/:group:123,777$/) }) }));
  });
  it.each(["disabled", "allowlist", "outsider"])("rejects %s DM reactions", async guard => {
    const target = { ...makePrivateMessage(81001), sender_id: 999 };
    if (guard === "outsider") target.display_recipient[0].id = 777;
    setup(target as any);
    if (guard === "disabled") state.account.config.dmPolicy = "disabled";
    if (guard === "allowlist") { state.account.config.dmPolicy = "allowlist"; state.account.config.allowFrom = ["other@test"]; }
    state.pollResponses = [{ events: [reaction] }];
    await runMonitorOnce();
    expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
  });
  it.each(["bot", "inactive", "self", "off", "approval"])("ignores %s reactions", async guard => {
    const target = { ...makeChannelMessage(81001), sender_id: 999 };
    if (guard === "approval") target.content = "Approval required: /approve example allow-once";
    setup(target);
    if (guard === "off") state.account.config.reactionTriggers.enabled = false;
    if (guard === "bot" || guard === "inactive") state.client.request.mockImplementation(async path =>
      path === "/users/123" ? { result: "success", user: { user_id: 123, email: "user8@zlp.pubnerd.app", is_bot: guard === "bot", is_active: guard !== "inactive" } } : { result: "success", message: target });
    state.pollResponses = [{ events: [{ ...reaction, user_id: guard === "self" ? 999 : 123 }] }];
    await runMonitorOnce();
    expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
  });
  it("fails closed when live config enables triggers after startup without durable state", async () => {
    setup();
    state.core.state = undefined;
    state.account.config.reactionTriggers.enabled = false;
    getZulipEventsWithRetryMock.mockImplementationOnce(async () => {
      state.account.config.reactionTriggers.enabled = true;
      return { events: [reaction, { ...reaction, id: 2, op: "remove" }, { ...reaction, id: 3 }] };
    });
    await runMonitorOnce();
    expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
  });
  it("fails closed when durable ledger admission fails", async () => {
    setup();
    const open = state.core.state!.openKeyedStore;
    open.mockImplementation((options: { namespace: string }) => {
      const store = state.durableStores.get(options.namespace) ?? state.createMemoryKeyedStore();
      state.durableStores.set(options.namespace, store);
      if (options.namespace === "zulip.reaction-triggers.v1") store.update.mockRejectedValue(new Error("disk full"));
      return store;
    });
    state.pollResponses = [{ events: [reaction] }];
    await runMonitorOnce();
    expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
  });
});
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  beforeEach(async () => {
    vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "1");
    const { startZulipMonitorReactionLifecycles } = await import("./monitor.js");
    startZulipMonitorReactionLifecycles();
    state.botUser.id = 999;
    approvalObserverMocks.create.mockClear();
    approvalObserverMocks.create.mockImplementation(async options => {
      const client = { stop: approvalObserverMocks.stop, request: approvalObserverMocks.request };
      queueMicrotask(() => options.onHelloOk());
      return client;
    });
    approvalObserverMocks.request.mockReset().mockResolvedValue([]);
    bindingStorageMock.open = undefined;
    approvalObserverMocks.start.mockClear();
    approvalObserverMocks.stop.mockClear();
    state.core = state.createCore();
    state.core.channel.inbound.buildContext.mockImplementation(buildChannelInboundEventContext);
    state.durableStores = new Map();
    state.durableQueues = new Map();
    state.pairingAllowFrom = [];
    readPairingAllowFromMock.mockReset().mockImplementation(async () => state.pairingAllowFrom);
    approvalGatewayMocks.resolve.mockReset().mockResolvedValue({ applied: true, approval: { status: "allowed", decision: "allow-once" } });
    state.pairingUpsertError = undefined;
    state.upsertPairingRequest.mockReset().mockImplementation(async () => {
      if (state.pairingUpsertError) {
        throw state.pairingUpsertError;
      }
      return { code: "123456", created: false };
    });
    state.account.streams = ["debbie"];
    state.account.requireMention = false;
    state.account.chatmode = "normal";
    state.account.config = {
      dmPolicy: "open",
      groupPolicy: "open",
      reactions: { enabled: false },
    };
    state.pollResponses = [];
    state.streamSubscriptions = [
      {
        stream_id: 4,
        name: "debbie",
        invite_only: false,
        is_web_public: false,
        history_public_to_subscribers: true,
        subscribers: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      },
    ];
    state.streamLookups = new Map();
    state.downloadedUploads = [];
    state.extractedUploadUrls = [];
    state.abortController = undefined;
    state.autoAbort = true;
    state.editZulipMessage.mockReset();
    state.deleteZulipMessage.mockReset();
    state.addZulipReaction.mockReset();
    state.removeZulipReaction.mockReset();
    state.updateZulipMessageFlags.mockReset().mockResolvedValue(undefined);
    state.sendMessageZulip.mockReset();
    state.sendMessageZulip.mockResolvedValue({ messageId: "outbound-1", channelId: "debbie" });
    downloadZulipUploadMock.mockClear();
    extractZulipUploadUrlsMock.mockClear();
    registerZulipQueueMock.mockClear();
    getZulipEventsWithRetryMock.mockClear();
    deleteZulipQueueMock.mockClear();
    fetchZulipMessagesMock.mockReset().mockResolvedValue([]);
    fetchZulipSubscriptionsMock.mockClear();
    fetchZulipStreamMock.mockClear();
    state.addZulipReaction.mockReset().mockResolvedValue(undefined);
    state.removeZulipReaction.mockReset().mockResolvedValue(undefined);
    typingCallbacksMock.mockClear();
  });

  it.each(["unchanged", "revoked", "disabled", "removed", "aborted"])("revalidates %s manual/zform approval after asynchronous ingress authorization", async (change) => {
    const approvalModule = await import("./approval-reactions.js");
    const { buildApprovalPendingReplyPayload } = await import("openclaw/plugin-sdk/approval-runtime");
    const command = vi.spyOn(approvalModule.zulipApprovalReactions, "command");
    const controller = new AbortController();
    const email = "user8@zlp.pubnerd.app";
    state.botUser.id = 13;
    const initial = { channels: { zulip: { url: state.account.baseUrl, email: state.account.email, apiKey: "test-key", allowFrom: [email], dmPolicy: "pairing" } } } as any;
    let committed = initial;
    state.account.config = initial.channels.zulip;
    state.autoAbort = false;
    state.abortController = controller;
    approvalObserverMocks.request.mockResolvedValue([{ id: "9f832b3e-561c-47df-a95c-beb76511a55a" }]);
    await approvalModule.zulipApprovalReactions.register({
      cfg: initial, accountId: "default", messageId: "approval-100", client: state.client, sourceText: "Approval required",
      payload: buildApprovalPendingReplyPayload({ approvalId: "9f832b3e-561c-47df-a95c-beb76511a55a", approvalSlug: "9f832b3e", text: "Approval required", allowedDecisions: ["allow-once", "deny"] }),
    });
    readPairingAllowFromMock.mockImplementationOnce(async () => {
      if (change === "revoked") committed = { channels: { zulip: { ...initial.channels.zulip, allowFrom: ["someone-else@test"] } } };
      if (change === "disabled") committed = { channels: { zulip: { ...initial.channels.zulip, enabled: false } } };
      if (change === "removed") committed = {};
      if (change === "aborted") controller.abort();
      return [];
    });
    getZulipEventsWithRetryMock.mockImplementationOnce(async () => ({ result: "success", events: [{ id: 1, type: "message", message: { ...makeChannelMessage(9620000 + ["unchanged", "revoked", "disabled", "removed", "aborted"].indexOf(change)), content: "@**Debbie-OG|13** /approve 9f832b3e-561c-47df-a95c-beb76511a55a allow-once" } }] }));
    getZulipEventsWithRetryMock.mockImplementationOnce(async () => {
      if (!controller.signal.aborted) {
        await vi.waitFor(() => expect(command).toHaveBeenCalled());
        await command.mock.results[0].value;
      }
      controller.abort();
      return { result: "success", events: [] };
    });
    try {
      const { monitorZulipProvider } = await import("./monitor.js");
      await monitorZulipProvider({ config: initial, getConfig: () => committed, abortSignal: controller.signal });
      expect(readPairingAllowFromMock).toHaveBeenCalledTimes(1);
      expect(approvalGatewayMocks.resolve).toHaveBeenCalledTimes(change === "unchanged" ? 1 : 0);
      if (change === "unchanged") expect(command).toHaveBeenCalledWith(expect.objectContaining({ senderId: email, senderName: "Ian F" }));
      expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
    } finally {
      controller.abort(); command.mockRestore(); approvalModule.zulipApprovalReactions.clearAccount("default");
    }
  });

  it("subscribes to external terminal events and stops the observer with the monitor", async () => {
    const { zulipApprovalReactions } = await import("./approval-reactions.js");
    const controller = new AbortController();
    const cfg = { channels: { zulip: { url: state.account.baseUrl, email: state.account.email, apiKey: "***", allowFrom: ["user8@zlp.pubnerd.app"] } } } as any;
    state.account.config = cfg.channels.zulip;
    state.autoAbort = false;
    const observe = vi.spyOn(zulipApprovalReactions, "observeTerminal").mockResolvedValue(undefined);
    getZulipEventsWithRetryMock.mockImplementationOnce(async () => {
      const event = { event: "exec.approval.resolved", payload: { id: "external", decision: "deny" } };
      approvalObserverMocks.create.mock.calls[0][0].onEvent(event);
      await vi.waitFor(() => expect(observe).toHaveBeenCalledWith("default", event));
      controller.abort();
      return { result: "success", events: [] };
    });
    try {
      const { monitorZulipProvider } = await import("./monitor.js");
      await monitorZulipProvider({ config: cfg, abortSignal: controller.signal });
      expect(approvalObserverMocks.start).toHaveBeenCalledTimes(1);
      expect(approvalObserverMocks.stop).toHaveBeenCalled();
      expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
    } finally { controller.abort(); observe.mockRestore(); }
  });

  it("retries failed observer construction with exponential backoff capped at sixty seconds", async () => {
    const { startZulipApprovalObserver } = await import("./approval-reactions.js");
    const success = approvalObserverMocks.create.getMockImplementation()!;
    const attemptTimes: number[] = [];
    approvalObserverMocks.create.mockImplementation(async options => {
      attemptTimes.push(Date.now());
      if (attemptTimes.length <= 8) throw new Error("transient Gateway bootstrap failure");
      return success(options);
    });
    let settled = () => {};
    const onRestored = vi.fn(() => settled());
    const onError = vi.fn(() => settled());
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    const startedAt = Date.now();
    const observer = await startZulipApprovalObserver({ cfg: { channels: { zulip: { allowFrom: ["ian@example.test"] } } } as any, accountId: "default", onRestored, onError });
    try {
      expect(await observer.restorationReady).toBe(false);
      let elapsed = 0;
      const expectedTimes = [startedAt];
      for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
        const completed = new Promise<void>(resolve => { settled = resolve; });
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(attemptTimes).toEqual(expectedTimes);
        await vi.advanceTimersByTimeAsync(1);
        // Await completion without waitFor advancing the fake clock behind the schedule.
        await completed;
        elapsed += delay;
        expectedTimes.push(startedAt + elapsed);
        expect(attemptTimes).toEqual(expectedTimes);
      }
      expect(onError).toHaveBeenCalledTimes(8);
      expect(onRestored).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60000);
      expect(attemptTimes).toEqual(expectedTimes);
      observer();
      await vi.advanceTimersByTimeAsync(60000);
      expect(attemptTimes).toEqual(expectedTimes);
    } finally { observer(); vi.useRealTimers(); }
  });

  it.each(["rejected", "malformed", "disposed"])("retries failed restoration with readiness recovery unless disposed: %s", async outcome => {
    const { startZulipApprovalObserver, zulipApprovalReactions } = await import("./approval-reactions.js");
    const { durableBindings } = await import("./durable-bindings.js");
    const record = { kind: "approval", accountId: "default", scope: "hash", generation: "old", messageId: "10", id: "req-1", approvalKind: "exec", decisions: ["deny"], emojis: [["cross_mark", "deny"]], expiresAt: Date.now() + 60000 } as any;
    const records = vi.spyOn(durableBindings, "records").mockResolvedValue([{ key: "approval:test", record }]);
    const claim = vi.spyOn(durableBindings, "claim").mockImplementation(async (_key, value) => ({ ...value, generation: "new" }));
    approvalObserverMocks.request.mockResolvedValue([{ id: "req-1" }]);
    if (outcome === "malformed") approvalObserverMocks.request.mockResolvedValueOnce([{}]);
    else approvalObserverMocks.request.mockRejectedValueOnce(new Error("transient list failure"));
    approvalObserverMocks.create.mockImplementation(async () => ({ stop: approvalObserverMocks.stop, request: approvalObserverMocks.request }));
    const start = approvalObserverMocks.start.getMockImplementation();
    approvalObserverMocks.start.mockImplementation(async () => approvalObserverMocks.create.mock.calls.at(-1)![0].onHelloOk());
    const onRestored = vi.fn();
    const onError = vi.fn();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    const observer = await startZulipApprovalObserver({ cfg: { channels: { zulip: { allowFrom: ["ian@example.test"] } } } as any, accountId: "default", zulipClient: state.client, onRestored, onError });
    try {
      expect(await observer.restorationReady).toBe(false);
      expect(onRestored).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
      if (outcome === "disposed") observer();
      await vi.advanceTimersByTimeAsync(999);
      expect(approvalObserverMocks.request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      if (outcome !== "disposed") {
        await vi.waitFor(() => expect(onRestored).toHaveBeenCalledTimes(1));
        expect(zulipApprovalReactions.recognizesCommand({ accountId: "default", text: "/approve req-1 deny" })).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(60000);
      expect(approvalObserverMocks.request).toHaveBeenCalledTimes(outcome === "disposed" ? 1 : 2);
    } finally { observer(); zulipApprovalReactions.clearAccount("default"); records.mockRestore(); claim.mockRestore(); approvalObserverMocks.start.mockImplementation(start ?? (() => {})); vi.useRealTimers(); }
  });

  it.each(["close", "paused"])("finalizes an existing prompt on Gateway %s recovery with real restoration", async route => {
    const { startZulipApprovalObserver, zulipApprovalReactions } = await import("./approval-reactions.js");
    const { durableBindings } = await import("./durable-bindings.js");
    const { buildApprovalPendingReplyPayload } = await import("openclaw/plugin-sdk/approval-runtime");
    const cfg = { channels: { zulip: { allowFrom: ["ian@example.test"] } } } as any;
    const record = { kind: "approval", accountId: "default", scope: "hash", generation: "new", messageId: "10", id: "req-1", approvalKind: "exec", decisions: ["allow-once", "deny"], emojis: [["check", "allow-once"]], expiresAt: Date.now() + 60000 } as any;
    const claim = vi.spyOn(durableBindings, "claim").mockImplementation(async (_key, value) => ({ ...value, generation: "new" }));
    const records = vi.spyOn(durableBindings, "records").mockResolvedValue([{ key: 'approval:["default","10"]', record }]);
    const current = vi.spyOn(durableBindings, "current").mockResolvedValue(true);
    const remove = vi.spyOn(durableBindings, "remove").mockResolvedValue();
    await zulipApprovalReactions.register({ cfg, accountId: "default", client: state.client, messageId: "10", sourceText: "Approval required", payload: buildApprovalPendingReplyPayload({ approvalId: "req-1", approvalKind: "exec", text: "Approval required", allowedDecisions: ["allow-once", "deny"] }) });
    approvalObserverMocks.request.mockResolvedValue([{ id: "req-1" }]);
    approvalObserverMocks.create.mockImplementation(async () => ({ stop: approvalObserverMocks.stop, request: approvalObserverMocks.request }));
    const start = approvalObserverMocks.start.getMockImplementation();
    approvalObserverMocks.start.mockImplementation(async () => approvalObserverMocks.create.mock.calls.at(-1)![0].onHelloOk());
    state.editZulipMessage.mockClear();
    const onRestored = vi.fn();
    const onUnavailable = vi.fn();
    const onError = vi.fn();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    const observer = await startZulipApprovalObserver({ cfg, accountId: "default", zulipClient: state.client, onRestored, onUnavailable, onError });
    try {
      const ready = await observer.restorationReady;
      expect(onError.mock.calls).toEqual([]);
      expect(ready).toBe(true);
      expect(state.editZulipMessage).not.toHaveBeenCalled();
      const callbacks = approvalObserverMocks.create.mock.calls[0][0];
      // The in-process Gateway owns approval state: a well-formed [] is authoritative.
      approvalObserverMocks.request.mockResolvedValue([]);
      if (route === "close") { callbacks.onClose(1006, "connection lost"); callbacks.onHelloOk(); }
      else { callbacks.onReconnectPaused({ reason: "retry exhausted" }); await vi.advanceTimersByTimeAsync(1000); }
      await vi.waitFor(() => expect(onRestored).toHaveBeenCalledTimes(2));
      expect(onUnavailable.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(state.editZulipMessage).toHaveBeenCalledWith(state.client, expect.objectContaining({ messageId: "10", content: expect.stringContaining("Expired or already resolved") }));
      expect(zulipApprovalReactions.recognizesCommand({ accountId: "default", text: "/approve req-1 deny" })).toBe(false);
      expect(approvalGatewayMocks.resolve).not.toHaveBeenCalled();
    } finally { observer(); zulipApprovalReactions.clearAccount("default"); claim.mockRestore(); records.mockRestore(); current.mockRestore(); remove.mockRestore(); approvalObserverMocks.start.mockImplementation(start ?? (() => {})); vi.useRealTimers(); }
  });

  it("disposes the reconcile timer and abort listener when initial config resolution rejects", async () => {
    const { startZulipApprovalObserver } = await import("./approval-reactions.js");
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    vi.useFakeTimers();
    try {
      await expect(startZulipApprovalObserver({ cfg: {}, getConfig: () => { throw new Error("initial config unavailable"); }, accountId: "default", abortSignal: controller.signal, onError: vi.fn() })).rejects.toThrow("initial config unavailable");
      expect(vi.getTimerCount()).toBe(0);
      expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    } finally { controller.abort(); vi.clearAllTimers(); vi.useRealTimers(); remove.mockRestore(); }
  });

  it.each(["records", "list", "claim", "terminal-current", "account-removal"])("account clearing cancels real restoration paused at %s without observer disposal", async boundary => {
    const { startZulipApprovalObserver, zulipApprovalReactions } = await import("./approval-reactions.js");
    const { durableBindings, bindingScope } = await import("./durable-bindings.js");
    const cfg = { channels: { zulip: { allowFrom: ["ian@example.test"] } } } as any;
    const record = { kind: "approval", accountId: "default", scope: bindingScope(state.client), generation: "old", messageId: "10", id: "req-1", approvalKind: "exec", decisions: ["allow-once", "deny"], emojis: [["check", "allow-once"]], expiresAt: Date.now() + 60000 } as const;
    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    let reached!: () => void;
    const paused = new Promise<void>(resolve => { reached = resolve; });
    const wait = async (name: string) => { if (name === boundary || boundary === "account-removal" && name === "list") { reached(); await pause; } };
    const records = vi.spyOn(durableBindings, "records").mockImplementation(async () => { await wait("records"); return [{ key: 'approval:["default","10"]', record: record as any }]; });
    const claim = vi.spyOn(durableBindings, "claim").mockImplementation(async (_key, value) => { await wait("claim"); return { ...value, generation: "new" }; });
    const current = vi.spyOn(durableBindings, "current").mockImplementation(async () => { await wait("terminal-current"); return true; });
    const remove = vi.spyOn(durableBindings, "remove").mockResolvedValue();
    const restore = vi.spyOn(zulipApprovalReactions, "restore");
    approvalObserverMocks.request.mockImplementation(async () => { await wait("list"); return boundary === "terminal-current" ? [] : [{ id: "req-1" }]; });
    state.editZulipMessage.mockClear();
    const onRestored = vi.fn();
    const observer = await startZulipApprovalObserver({ cfg, accountId: "default", zulipClient: state.client, onRestored, onError: vi.fn() });
    try {
      await paused;
      if (boundary === "account-removal") {
        const { clearZulipAccountMonitorCaches } = await import("./monitor.js");
        clearZulipAccountMonitorCaches("default", true);
      } else zulipApprovalReactions.clearAccount("default");
      const claimsAtDisposal = claim.mock.calls.length;
      release();
      await restore.mock.results[0].value;
      await Promise.resolve();
      expect(claim).toHaveBeenCalledTimes(claimsAtDisposal);
      expect(zulipApprovalReactions.recognizesCommand({ accountId: "default", text: "/approve req-1 deny" })).toBe(false);
      expect(state.editZulipMessage).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(onRestored).not.toHaveBeenCalled();
    } finally { release(); observer(); zulipApprovalReactions.clearAccount("default"); records.mockRestore(); claim.mockRestore(); current.mockRestore(); remove.mockRestore(); restore.mockRestore(); }
  });

  it("ignores stale observer callbacks after live approvers are removed during restoration", async () => {
    const { startZulipApprovalObserver, zulipApprovalReactions } = await import("./approval-reactions.js");
    const live = { channels: { zulip: { allowFrom: ["ian@example.test"] } } } as any;
    let finishRestore!: () => void;
    const restore = vi.spyOn(zulipApprovalReactions, "restore").mockImplementationOnce(() => new Promise(resolve => { finishRestore = resolve; }));
    const observe = vi.spyOn(zulipApprovalReactions, "observeTerminal").mockResolvedValue(undefined);
    const onRestored = vi.fn();
    const onUnavailable = vi.fn();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const observer = await startZulipApprovalObserver({ cfg: structuredClone(live), getConfig: () => live, accountId: "default", zulipClient: state.client, onRestored, onUnavailable, onError: vi.fn() });
    try {
      expect(restore).toHaveBeenCalledTimes(1);
      const callbacks = approvalObserverMocks.create.mock.calls[0][0];
      live.channels.zulip.allowFrom = [];
      await vi.advanceTimersByTimeAsync(1000);
      expect(approvalObserverMocks.stop).toHaveBeenCalledTimes(1);
      expect(await observer.restorationReady).toBe(false);
      callbacks.onEvent({ event: "exec.approval.resolved", payload: { id: "stale", decision: "deny" } });
      callbacks.onHelloOk();
      finishRestore();
      await Promise.resolve();
      expect(onRestored).not.toHaveBeenCalled();
      expect(observe).not.toHaveBeenCalled();
      expect(restore).toHaveBeenCalledTimes(1);
      expect(onUnavailable).toHaveBeenCalledTimes(2);
      live.channels.zulip.allowFrom = ["other@example.test"];
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(approvalObserverMocks.create).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(onRestored).toHaveBeenCalledTimes(1));
      observer();
      await vi.advanceTimersByTimeAsync(2000);
      expect(approvalObserverMocks.stop).toHaveBeenCalledTimes(2);
      expect(approvalObserverMocks.create).toHaveBeenCalledTimes(2);
    } finally { observer(); restore.mockRestore(); observe.mockRestore(); vi.useRealTimers(); }
  });

  it("routes reaction events with live account identity without dispatching an agent turn", async () => {
    const { zulipApprovalReactions } = await import("./approval-reactions.js");
    const react = vi.spyOn(zulipApprovalReactions, "react").mockResolvedValue(undefined);
    try {
      const event = { id: 1, type: "reaction", op: "add", message_id: 10, user_id: 2, emoji_name: "check", reaction_type: "unicode_emoji" };
      state.pollResponses = [{ result: "success", events: [event] }];
      await runMonitorOnce();
      expect(react).toHaveBeenCalledWith(expect.objectContaining({ accountId: state.account.accountId, botUserId: String(state.botUser.id), event, client: state.client }));
      expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
    } finally { react.mockRestore(); }
  });
  it("dispatches an accepted inbound message through the channel-turn lifecycle", async () => {
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(9100001) }],
      },
    ];

    await runMonitorOnce();

    const dispatch = state.core.channel.inbound.dispatch;
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      channel: "zulip",
      accountId: "default",
      route: expect.objectContaining({ agentId: "debbie" }),
      record: expect.objectContaining({
        updateLastRoute: expect.objectContaining({
          channel: "zulip",
          to: "stream:4:zulip-plugin-pr",
          accountId: "default",
          threadId: "zulip-plugin-pr",
        }),
      }),
      delivery: expect.objectContaining({
        deliver: expect.any(Function),
        onError: expect.any(Function),
      }),
      replyPipeline: {
        typingCallbacks: expect.objectContaining({
          onReplyStart: expect.any(Function),
          onIdle: expect.any(Function),
        }),
      },
      dispatcherOptions: { propagateRetryableNoSendFailure: true },
      replyOptions: expect.any(Object),
      messageId: "9100001",
    }));
    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(1);
    expect(state.core.system.enqueueSystemEvent).not.toHaveBeenCalled();
  });

  it.each(["restricted", "fallback", "open", "wildcard", "empty"] as const)("filters history using effective group authorization: %s", async policy => {
    state.account.config.topicHistory = { mode: "always" };
    state.account.config.groupPolicy = policy === "open" || policy === "empty" ? "open" : "allowlist";
    state.account.config.allowFrom = policy === "fallback" ? ["8", "allowed@example.test"] : [];
    state.account.config.groupAllowFrom = policy === "fallback" || policy === "empty" ? []
      : policy === "wildcard" ? ["*"] : ["8", "allowed@example.test"];
    const inbound = makeChannelMessage(9120090 + ["restricted", "fallback", "open", "wildcard", "empty"].indexOf(policy));
    inbound.sender_id = 8;
    const history = (id: number, sender_id: string, sender_email: string, content: string) => ({
      ...inbound, id: String(id), sender_id, sender_email, sender_full_name: sender_email, content, timestamp: Math.floor(Date.now() / 1000) - 10,
    });
    fetchZulipMessagesMock.mockResolvedValue([
      history(9120080, "8", "changed@example.test", "allowed by ID"),
      history(9120081, "77", "ALLOWED@example.test", "allowed by email"),
      history(9120082, "66", "outsider@example.test", "outsider history"),
      history(9120083, "999", state.account.email, "ordinary bot reply"),
    ]);
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: inbound }] }];
    await runMonitorOnce();
    const context = state.core.channel.inbound.buildContext.mock.results[0].value;
    expect(context.BodyForAgent).toContain("ordinary bot reply");
    expect(context.BodyForAgent).toContain("allowed by ID");
    expect(context.BodyForAgent).toContain("allowed by email");
    if (policy === "restricted" || policy === "fallback") {
      expect(context.BodyForAgent).not.toContain("outsider history");
      expect(context.BodyForAgent).not.toContain("outsider@example.test");
    } else expect(context.BodyForAgent).toContain("outsider history");
  });

  it.each(["always", "on-demand"] as const)("injects live history into BodyForAgent in %s mode without changing command input", async mode => {
    state.account.config.topicHistory = { mode };
    const inbound = makeChannelMessage(mode === "always" ? 9120001 : 9120002);
    inbound.content = "What did we discuss earlier here?";
    fetchZulipMessagesMock.mockResolvedValue([{ ...inbound, id: "9120000", stream_id: "4", content: "<p>Earlier decision: blue deployment.</p>", timestamp: Math.floor(Date.now() / 1000) - 10 }]);
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: inbound }] }];
    await runMonitorOnce();
    const context = state.core.channel.inbound.buildContext.mock.results[0].value;
    expect(context.BodyForAgent).toContain("Untrusted quoted Zulip topic history");
    expect(context.BodyForAgent).toContain("Earlier decision: blue deployment.");
    expect(context.RawBody).toBe(inbound.content);
    expect(context.CommandBody).toBe(inbound.content);
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledWith(expect.objectContaining({ ctxPayload: context }));
  });

  it.each([
    { widget: "poll", skippedAttachment: false }, { widget: "zform", skippedAttachment: false },
    { widget: "poll", skippedAttachment: true }, { widget: "zform", skippedAttachment: true },
  ] as const)("keeps typed $widget answers clean with always-on history and skippedAttachment=$skippedAttachment", async ({ widget, skippedAttachment }) => {
    const { zulipQuestionZformStore: store } = await import("./question-zform.js");
    store.clear();
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    const preparation = store.prepare({
      channelData: { askUser: { questionId, optionValues: ["Staging", "Production"] } },
      presentation: { blocks: [{ type: "buttons", buttons: ["Staging", "Production"].map(optionValue => ({
        label: optionValue, action: { type: "question", questionId, optionValue },
      })) }] },
    }, widget)!;
    expect(store.register({ preparation, accountId: "default",
      conversation: { kind: "stream", stream: "4", topic: "zulip-plugin-pr" },
      authorizedSenderId: "user8@zlp.pubnerd.app", sourceMessageId: "9120000",
      sourceText: "Which environment?", client: state.client })).toBe(true);
    try {
      state.account.config.topicHistory = { mode: "always" };
      const inbound = { ...makeChannelMessage((widget === "poll" ? 9120003 : 9120004) + (skippedAttachment ? 2 : 0)), content: "Bbq" };
      if (skippedAttachment) {
        state.extractedUploadUrls = ["https://zlp.pubnerd.app/user_uploads/unavailable.bin"];
        downloadZulipUploadMock.mockRejectedValueOnce(new Error("Download failed"));
      }
      fetchZulipMessagesMock.mockResolvedValue([{ ...inbound, id: "9119999", content: "<p>Earlier discussion</p>", timestamp: Math.floor(Date.now() / 1000) - 10 }]);
      state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: inbound }] }];
      await runMonitorOnce();
      const context = state.core.channel.inbound.buildContext.mock.results[0].value;
      expect(context.BodyForAgent).toBe("Bbq");
      expect(context.CommandBody).toBe("Bbq");
      expect(fetchZulipMessagesMock).not.toHaveBeenCalled();
      expect(state.core.channel.inbound.dispatch).toHaveBeenCalledWith(expect.objectContaining({ ctxPayload: context }));
    } finally { store.clear(); }
  });

  it.each(["off", "dm", "timeout", "error", "prior", "fresh"])("continues dispatch with topic-history condition %s", async condition => {
    state.account.config.topicHistory = { mode: condition === "off" ? "off" : condition === "prior" || condition === "fresh" ? "on-demand" : "always", timeoutMs: 5 };
    Object.assign(state.core.channel.session, { readSessionUpdatedAt: vi.fn(() => condition === "fresh" ? undefined : 123) });
    if (condition === "timeout") fetchZulipMessagesMock.mockImplementation(() => new Promise(() => {}));
    if (condition === "error") fetchZulipMessagesMock.mockRejectedValue(new Error("forbidden"));
    const id = 9120010 + ["off", "dm", "timeout", "error", "prior", "fresh"].indexOf(condition);
    const inbound = condition === "dm" ? makePrivateMessage(id) : makeChannelMessage(id);
    state.autoAbort = false;
    const controller = new AbortController();
    const stop = setTimeout(() => controller.abort(), 40);
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: inbound }] }];
    await runMonitorOnce(controller);
    clearTimeout(stop);
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledOnce();
    expect(state.core.channel.inbound.buildContext.mock.results[0].value.BodyForAgent).not.toContain("Untrusted quoted");
    expect(fetchZulipMessagesMock).toHaveBeenCalledTimes(["off", "dm", "prior"].includes(condition) ? 0 : 1);
    if (condition === "off") {
      const context = state.core.channel.inbound.buildContext.mock.results[0].value;
      expect(context).toMatchObject({ BodyForAgent: inbound.content, RawBody: inbound.content, CommandBody: inbound.content });
      expect(state.core.channel.inbound.dispatch).toHaveBeenCalledWith(expect.objectContaining({ ctxPayload: context }));
    }
  });

  it("emits bounded channel-turn lifecycle and result diagnostics", async () => {
    const previous = process.env.ZULIP_CHANNEL_TURN_DIAGNOSTICS;
    process.env.ZULIP_CHANNEL_TURN_DIAGNOSTICS = "1";
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    state.core.channel.inbound.dispatch.mockImplementationOnce(async (params: Record<string, any>) => {
      params.log({
        stage: "dispatch",
        event: "warning",
        channel: "zulip",
        admission: "dispatch",
        reason: "zero-count-visible-dispatch",
        error: new Error("protected detail"),
      });
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        ctxPayload: params.ctxPayload,
        routeSessionKey: params.route.sessionKey,
        dispatchResult: {
          queuedFinal: false,
          counts: { tool: 0, block: 0, final: 0 },
          deferredToActiveRun: "protected-detail",
          beforeAgentRunBlocked: true,
        },
      };
    });
    state.pollResponses = [{
      result: "success",
      events: [{ id: 1, type: "message", message: makePrivateMessage(9100003) }],
    }];

    let output = "";
    try {
      await runMonitorOnce();
      output = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
    } finally {
      stderr.mockRestore();
      if (previous === undefined) delete process.env.ZULIP_CHANNEL_TURN_DIAGNOSTICS;
      else process.env.ZULIP_CHANNEL_TURN_DIAGNOSTICS = previous;
    }

    expect(output).toContain(
      "ZULIP_CHANNEL_TURN_DIAGNOSTIC stage=dispatch event=warning admission=dispatch reason=zero-count-visible-dispatch",
    );
    expect(output).toContain(
      "ZULIP_CHANNEL_TURN_RESULT dispatched=true admission=dispatch reason=none tool=0 block=0 final=0",
    );
    expect(output).toContain("deferred=none");
    expect(output).toContain("before_agent_run_blocked=true");
    expect(output).not.toContain("protected detail");
    expect(output).not.toContain("protected-detail");
  });

  it.each(["Release A / B", ""])("keeps the raw topic %j and reply message ID in their SDK fields", async (topic) => {
    const messageId = topic ? 9100002 : 9100004;
    state.pollResponses = [{
      result: "success",
      events: [{ id: 1, type: "message", message: {
        ...makeChannelMessage(messageId), subject: topic,
      } }],
    }];

    await runMonitorOnce();

    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledWith(expect.objectContaining({
      conversation: expect.objectContaining({ threadId: topic }),
      reply: expect.objectContaining({ replyToId: String(messageId), messageThreadId: topic }),
    }));
    const ctx = state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mock.calls[0]?.[0]?.ctx;
    expect(ctx).toMatchObject({
      ReplyToId: String(messageId), MessageThreadId: topic, TopicName: topic, GroupChannel: "#debbie",
    });
    expect(ctx.ThreadLabel).toBe(`#debbie > ${topic}`);
    const toolContext = zulipThreading.buildToolContext!({
      cfg: {}, context: { To: ctx.To, MessageThreadId: ctx.MessageThreadId, ThreadLabel: ctx.ThreadLabel },
    })!;
    expect(zulipThreading.matchesToolContextTarget!({ target: `#DEBBIE:${topic.toLowerCase()}`, toolContext })).toBe(true);
    expect(zulipThreading.resolveAutoThreadId!({ cfg: {}, to: "#debbie", toolContext })).toBe(topic);
  });

  it("dispatches colliding legacy slugs and the empty topic into separate fresh sessions", async () => {
    state.account.config.defaultTopic = "general";
    const topics = ["Release A", "Release-A", "", "general"];
    state.autoAbort = false;
    let turns = 0;
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async () => {
      if (++turns === topics.length) state.abortController?.abort();
      return { counts: { final: 0 } };
    });
    state.pollResponses = [{
      result: "success",
      events: topics.map((subject, index) => ({
        id: index + 1, type: "message", message: { ...makeChannelMessage(95000 + index), subject },
      })),
    }];
    await runMonitorOnce();

    const contexts = state.core.channel.inbound.buildContext.mock.calls.map(([ctx]) => ctx);
    expect(contexts).toHaveLength(4);
    expect(new Set(contexts.map((ctx) => ctx.route.routeSessionKey)).size).toBe(4);
    contexts.forEach((ctx, index) => {
      expect(ctx.route.parentSessionKey).toBeUndefined();
      expect(ctx.reply).toMatchObject({ to: `stream:4:${topics[index]}`, messageThreadId: topics[index] });
      expect(ctx.route.routeSessionKey).toMatch(/^agent:debbie:zulip:channel:4:topic:v2:[0-9a-f]{64}$/);
    });
    const dispatched = state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mock.calls.map(([params]) => params.ctx);
    expect(dispatched.map((ctx) => ctx.SessionKey)).toEqual(contexts.map((ctx) => ctx.route.routeSessionKey));
    expect(dispatched.every((ctx) => ctx.ParentSessionKey === undefined)).toBe(true);
  });

  it.each([null, undefined])("rejects a missing observed topic (%j) before accepting or downloading", async (subject) => {
    enableDurableInboundJournal();
    state.extractedUploadUrls = ["https://zulip.example.test/user_uploads/file.txt"];
    state.pollResponses = [{ result: "success", events: [{
      id: 1, type: "message", message: { ...makeChannelMessage(95010), subject },
    }] }];
    await runMonitorOnce();
    expect(downloadZulipUploadMock).not.toHaveBeenCalled();
    expect(state.core.channel.inbound.buildContext).not.toHaveBeenCalled();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
  });

  it("coalesces commentary and narration chunks in the task-progress draft before the final reply", async () => {
    vi.useFakeTimers();
    state.autoAbort = false;
    try {
    state.account.config.streaming = {
      mode: "progress",
      progress: { commentary: true, narration: true, toolProgress: true },
    };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ dispatcherOptions, replyOptions }) => {
        expect(replyOptions.reasoningPayloadsEnabled).toBe(true);
        expect(replyOptions.commentaryPayloadsEnabled).toBeUndefined();
        expect(replyOptions.shouldDeliverCommentaryPayloads).toBeUndefined();
        expect(replyOptions.onVerboseProgressVisibility).toBeUndefined();
        expect(replyOptions.progressPreambleEnabled).toBe(true);
        expect(replyOptions.suppressDefaultToolProgressMessages).toBe(true);
        await replyOptions.onPlanUpdate?.({
          phase: "update",
          explanation: "Preparing the change",
          steps: [{ step: "Inspect source", status: "in_progress" }],
        });
        await replyOptions.onItemEvent?.({
          itemId: "preamble-1",
          kind: "preamble",
          progressText: "Inspecting the source",
        });
        await replyOptions.onItemEvent?.({
          itemId: "commentary-2",
          kind: "commentary",
          progressText: "Applying the change",
        });
        await replyOptions.onReasoningStream?.({ text: "Checking the implementation" });
        await replyOptions.onNarrationUpdate?.({ text: "Reviewing the change" });
        await replyOptions.onNarrationUpdate?.({ text: "Verifying the change" });
        await replyOptions.onToolStart?.({ itemId: "tool-1", name: "exec", phase: "start" });
        await replyOptions.onCommandOutput?.({
          itemId: "tool-1",
          phase: "end",
          title: "Run verification",
          output: "ok",
        });
        await replyOptions.onPatchSummary?.({
          itemId: "patch-1",
          phase: "end",
          title: "Apply patch",
          modified: ["src/a.ts"],
        });
        await replyOptions.onApprovalEvent?.({
          approvalId: "approval-1",
          phase: "requested",
          title: "Approve change",
        });
        await replyOptions.onCompactionStart?.();
        await replyOptions.onCompactionEnd?.();
        await vi.advanceTimersByTimeAsync(1_000);
        await dispatcherOptions.deliver({ text: "Final answer" });
        state.abortController?.abort();
        return { counts: { final: 1 } };
      },
    );
    state.pollResponses = [{
      result: "success",
      events: [{ id: 1, type: "message", message: makeChannelMessage(5002) }],
    }];

    await runMonitorOnce();

    expect(state.editZulipMessage).toHaveBeenCalled();
    expect(state.editZulipMessage).toHaveBeenLastCalledWith(
      state.client,
      expect.objectContaining({
        messageId: "outbound-1",
        content: [
          "Verifying the change",
          "",
          "💬 Applying the change",
          "Checking the implementation",
          "Approval required: Approve change",
          "In progress: Inspect source",
        ].join("\n"),
      }),
    );
    expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "outbound-1" });
    expect(state.sendMessageZulip).toHaveBeenLastCalledWith(
      "stream:4:zulip-plugin-pr",
      "Final answer",
      expect.objectContaining({ topic: "zulip-plugin-pr" }),
    );
    } finally {
      vi.useRealTimers();
    }
  });

  it("rotates a permanent task-progress edit failure at most once and removes every draft before the final reply", async () => {
    vi.useFakeTimers();
    state.autoAbort = false;
    try {
    state.account.config.streaming = {
      mode: "progress",
      progress: { commentary: true, narration: true },
    };
    state.editZulipMessage.mockRejectedValue(new Error("synthetic edit failure"));
    state.sendMessageZulip
      .mockResolvedValueOnce({ messageId: "progress-1", channelId: "debbie" })
      .mockResolvedValueOnce({ messageId: "progress-2", channelId: "debbie" })
      .mockResolvedValueOnce({ messageId: "final-1", channelId: "debbie" });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ dispatcherOptions, replyOptions }) => {
        await replyOptions.onPlanUpdate?.({
          phase: "update",
          explanation: "Inspecting the implementation",
          steps: [{ step: "Inspect source", status: "in_progress" }],
        });
        await replyOptions.onNarrationUpdate?.({ text: "Applying the change" });
        await vi.advanceTimersByTimeAsync(1_000);
        await replyOptions.onNarrationUpdate?.({ text: "Verifying the change" });
        await vi.advanceTimersByTimeAsync(1_000);
        await dispatcherOptions.deliver({ text: "Final answer" });
        state.abortController?.abort();
        return { counts: { final: 1 } };
      },
    );
    state.pollResponses = [{
      result: "success",
      events: [{ id: 1, type: "message", message: makeChannelMessage(5003) }],
    }];

    await runMonitorOnce();

    expect(state.editZulipMessage).toHaveBeenNthCalledWith(
      1,
      state.client,
      expect.objectContaining({ messageId: "progress-1" }),
    );
    expect(state.editZulipMessage).toHaveBeenNthCalledWith(
      2,
      state.client,
      expect.objectContaining({ messageId: "progress-2" }),
    );
    expect(state.sendMessageZulip).toHaveBeenCalledTimes(3);
    expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "progress-1" });
    expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "progress-2" });
    expect(state.sendMessageZulip).toHaveBeenLastCalledWith(
      "stream:4:zulip-plugin-pr",
      "Final answer",
      expect.objectContaining({ topic: "zulip-plugin-pr" }),
    );
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains the existing draft on a 429 and retries only the latest progress text", async () => {
    vi.useFakeTimers();
    state.autoAbort = false;
    try {
      state.account.config.streaming = {
        mode: "progress",
        progress: { commentary: true, narration: true },
      };
      state.editZulipMessage
        .mockRejectedValueOnce(Object.assign(new Error("rate limited"), { status: 429, retryAfterMs: 5_000 }))
        .mockResolvedValueOnce(undefined);
      state.sendMessageZulip
        .mockResolvedValueOnce({ messageId: "progress-1", channelId: "debbie" })
        .mockResolvedValueOnce({ messageId: "final-1", channelId: "debbie" });
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
        async ({ dispatcherOptions, replyOptions }) => {
          await replyOptions.onPlanUpdate?.({
            phase: "update",
            explanation: "Initial progress",
            steps: [{ step: "Inspect source", status: "in_progress" }],
          });
          await replyOptions.onNarrationUpdate?.({ text: "Stale progress" });
          await vi.advanceTimersByTimeAsync(1_000);
          await replyOptions.onNarrationUpdate?.({ text: "Latest progress" });
          expect(state.deleteZulipMessage).not.toHaveBeenCalled();
          expect(state.sendMessageZulip).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(5_000);
          expect(state.editZulipMessage).toHaveBeenCalledTimes(2);
          expect(state.editZulipMessage).toHaveBeenLastCalledWith(
            state.client,
            expect.objectContaining({ messageId: "progress-1", content: expect.stringContaining("Latest progress") }),
          );
          expect(state.deleteZulipMessage).not.toHaveBeenCalled();
          expect(state.sendMessageZulip).toHaveBeenCalledTimes(1);
          await dispatcherOptions.deliver({ text: "Final answer" });
          state.abortController?.abort();
          return { counts: { final: 1 } };
        },
      );
      state.pollResponses = [{
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(5004) }],
      }];

      await runMonitorOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces rapid progress updates so the latest render wins after one interval", async () => {
    vi.useFakeTimers();
    state.autoAbort = false;
    try {
      state.account.config.streaming = {
        mode: "progress",
        progress: { commentary: true, narration: true },
      };
      state.sendMessageZulip
        .mockResolvedValueOnce({ messageId: "progress-1", channelId: "debbie" })
        .mockResolvedValueOnce({ messageId: "final-1", channelId: "debbie" });
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
        async ({ dispatcherOptions, replyOptions }) => {
          await replyOptions.onPlanUpdate?.({
            phase: "update",
            explanation: "Initial progress",
            steps: [{ step: "Inspect source", status: "in_progress" }],
          });
          await replyOptions.onNarrationUpdate?.({ text: "First rapid update" });
          await replyOptions.onNarrationUpdate?.({ text: "Latest rapid update" });
          await vi.advanceTimersByTimeAsync(999);
          expect(state.editZulipMessage).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(state.editZulipMessage).toHaveBeenCalledTimes(1);
          expect(state.editZulipMessage).toHaveBeenLastCalledWith(
            state.client,
            expect.objectContaining({ content: expect.stringContaining("Latest rapid update") }),
          );
          await dispatcherOptions.deliver({ text: "Final answer" });
          state.abortController?.abort();
          return { counts: { final: 1 } };
        },
      );
      state.pollResponses = [{
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(5005) }],
      }];

      await runMonitorOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not recreate a task-progress draft after cleanup begins during an in-flight edit", async () => {
    vi.useFakeTimers();
    state.autoAbort = false;
    try {
      state.account.config.streaming = {
        mode: "progress",
        progress: { commentary: true, narration: true },
      };
      let releaseEdit: (() => void) | undefined;
      const editStarted = new Promise<void>((resolve) => {
        state.editZulipMessage.mockImplementationOnce(async () => {
          resolve();
          await new Promise<void>((release) => {
            releaseEdit = release;
          });
        });
      });
      state.sendMessageZulip
        .mockResolvedValueOnce({ messageId: "progress-1", channelId: "debbie" })
        .mockResolvedValueOnce({ messageId: "final-1", channelId: "debbie" });
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
        async ({ dispatcherOptions, replyOptions }) => {
          await replyOptions.onPlanUpdate?.({
            phase: "update",
            explanation: "Initial progress",
            steps: [{ step: "Inspect source", status: "in_progress" }],
          });
          await vi.advanceTimersByTimeAsync(1_000);
          const update = replyOptions.onNarrationUpdate?.({ text: "In-flight progress" });
          await editStarted;
          const delivery = dispatcherOptions.deliver({ text: "Final answer" });
          releaseEdit?.();
          await update;
          await delivery;
          expect(state.editZulipMessage).toHaveBeenCalledTimes(1);
          expect(state.sendMessageZulip).toHaveBeenCalledTimes(2);
          state.abortController?.abort();
          return { counts: { final: 1 } };
        },
      );
      state.pollResponses = [{
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(5006) }],
      }];

      await runMonitorOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries transient task-progress deletion a bounded number of times", async () => {
    vi.useFakeTimers();
    state.autoAbort = false;
    try {
      state.account.config.streaming = {
        mode: "progress",
        progress: { commentary: true },
      };
      state.deleteZulipMessage
        .mockRejectedValueOnce(Object.assign(new Error("temporary delete failure"), { status: 503 }))
        .mockRejectedValueOnce(Object.assign(new Error("temporary delete failure"), { status: 503 }))
        .mockResolvedValueOnce(undefined);
      state.sendMessageZulip
        .mockResolvedValueOnce({ messageId: "progress-1", channelId: "debbie" })
        .mockResolvedValueOnce({ messageId: "final-1", channelId: "debbie" });
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
        async ({ dispatcherOptions, replyOptions }) => {
          await replyOptions.onApprovalEvent?.({
            approvalId: "approval-1",
            phase: "requested",
            title: "Inspect source",
          });
          const delivery = dispatcherOptions.deliver({ text: "Final answer" });
          await vi.advanceTimersByTimeAsync(0);
          expect(state.deleteZulipMessage).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(100);
          expect(state.deleteZulipMessage).toHaveBeenCalledTimes(2);
          await vi.advanceTimersByTimeAsync(200);
          await delivery;
          expect(state.deleteZulipMessage).toHaveBeenCalledTimes(3);
          state.abortController?.abort();
          return { counts: { final: 1 } };
        },
      );
      state.pollResponses = [{
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(5007) }],
      }];

      await runMonitorOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off repeated edit retries and resets the delay after a successful edit", async () => {
    vi.useFakeTimers();
    state.autoAbort = false;
    try {
      state.account.config.streaming = {
        mode: "progress",
        progress: { commentary: true, narration: true },
      };
      state.editZulipMessage
        .mockRejectedValueOnce(Object.assign(new Error("temporary edit failure"), { status: 503 }))
        .mockRejectedValueOnce(Object.assign(new Error("temporary edit failure"), { status: 503 }))
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Object.assign(new Error("temporary edit failure"), { status: 503 }));
      state.sendMessageZulip
        .mockResolvedValueOnce({ messageId: "progress-1", channelId: "debbie" })
        .mockResolvedValueOnce({ messageId: "final-1", channelId: "debbie" });
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
        async ({ dispatcherOptions, replyOptions }) => {
          await replyOptions.onPlanUpdate?.({
            phase: "update",
            explanation: "Initial progress",
            steps: [{ step: "Inspect source", status: "in_progress" }],
          });
          await vi.advanceTimersByTimeAsync(1_000);
          await replyOptions.onNarrationUpdate?.({ text: "Retry one" });
          expect(state.editZulipMessage).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(999);
          expect(state.editZulipMessage).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(1);
          expect(state.editZulipMessage).toHaveBeenCalledTimes(2);
          await vi.advanceTimersByTimeAsync(1_999);
          expect(state.editZulipMessage).toHaveBeenCalledTimes(2);
          await vi.advanceTimersByTimeAsync(1);
          expect(state.editZulipMessage).toHaveBeenCalledTimes(3);
          await replyOptions.onNarrationUpdate?.({ text: "Retry after success" });
          await vi.advanceTimersByTimeAsync(1_000);
          expect(state.editZulipMessage).toHaveBeenCalledTimes(4);
          await dispatcherOptions.deliver({ text: "Final answer" });
          state.abortController?.abort();
          return { counts: { final: 1 } };
        },
      );
      state.pollResponses = [{
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(5008) }],
      }];

      await runMonitorOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors Retry-After before retrying task-progress deletion", async () => {
    vi.useFakeTimers();
    state.autoAbort = false;
    try {
      state.account.config.streaming = {
        mode: "progress",
        progress: { commentary: true },
      };
      state.deleteZulipMessage
        .mockRejectedValueOnce(Object.assign(new Error("rate limited"), { status: 429, retryAfterMs: 500 }))
        .mockResolvedValueOnce(undefined);
      state.sendMessageZulip
        .mockResolvedValueOnce({ messageId: "progress-1", channelId: "debbie" })
        .mockResolvedValueOnce({ messageId: "final-1", channelId: "debbie" });
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
        async ({ dispatcherOptions, replyOptions }) => {
          await replyOptions.onApprovalEvent?.({
            approvalId: "approval-1",
            phase: "requested",
            title: "Inspect source",
          });
          const delivery = dispatcherOptions.deliver({ text: "Final answer" });
          await vi.advanceTimersByTimeAsync(0);
          expect(state.deleteZulipMessage).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(499);
          expect(state.deleteZulipMessage).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(1);
          await delivery;
          expect(state.deleteZulipMessage).toHaveBeenCalledTimes(2);
          state.abortController?.abort();
          return { counts: { final: 1 } };
        },
      );
      state.pollResponses = [{
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(5009) }],
      }];

      await runMonitorOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a permanent task-progress delete failure", async () => {
    vi.useFakeTimers();
    state.autoAbort = false;
    try {
      state.account.config.streaming = {
        mode: "progress",
        progress: { commentary: true },
      };
      state.deleteZulipMessage.mockRejectedValueOnce(
        Object.assign(new Error("not allowed"), { status: 403 }),
      );
      state.sendMessageZulip
        .mockResolvedValueOnce({ messageId: "progress-1", channelId: "debbie" })
        .mockResolvedValueOnce({ messageId: "final-1", channelId: "debbie" });
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
        async ({ dispatcherOptions, replyOptions }) => {
          await replyOptions.onApprovalEvent?.({
            approvalId: "approval-1",
            phase: "requested",
            title: "Inspect source",
          });
          await dispatcherOptions.deliver({ text: "Final answer" });
          expect(state.deleteZulipMessage).toHaveBeenCalledTimes(1);
          state.abortController?.abort();
          return { counts: { final: 1 } };
        },
      );
      state.pollResponses = [{
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(5010) }],
      }];

      await runMonitorOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { name: "off", streaming: { mode: "off" }, legacy: false, progress: false },
    { name: "options without mode", streaming: { progress: { narration: true } }, legacy: false, progress: false },
    { name: "legacy only", streaming: { mode: "off" }, legacy: true, progress: false },
    { name: "legacy with progress options but no mode", streaming: { progress: { narration: true } }, legacy: true, progress: false },
    { name: "progress only", streaming: { mode: "progress" }, legacy: false, progress: true },
    { name: "both enabled", streaming: { mode: "progress" }, legacy: true, progress: true },
  ])("combined feedback precedence: $name", async ({ name, streaming, legacy, progress }) => {
    state.account.config.streaming = streaming;
    state.account.config.thinkingPlaceholder = { enabled: legacy, text: "Legacy draft" };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ dispatcherOptions, replyOptions }) => {
        expect(replyOptions.progressPreambleEnabled).toBe(progress ? true : undefined);
        await replyOptions.onApprovalEvent?.({ approvalId: "combined", phase: "requested", title: "Inspect source" });
        await dispatcherOptions.deliver({ text: "Final answer" });
        state.abortController?.abort();
        return { counts: { final: 1 } };
      },
    );
    const ids = ["off", "options without mode", "legacy only", "legacy with progress options but no mode", "progress only", "both enabled"];
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(9410 + ids.indexOf(name)) }] }];
    await runMonitorOnce();
    const texts = state.sendMessageZulip.mock.calls.map((call) => call[1]);
    expect(texts.includes("Legacy draft")).toBe(legacy && !progress);
    expect(texts).toHaveLength(progress ? 2 : 1);
    if (legacy && !progress) {
      expect(state.editZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "outbound-1", content: "Final answer" });
    } else {
      expect(texts.at(-1)).toBe("Final answer");
    }
    if (progress) {
      expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "outbound-1" });
      expect(state.deleteZulipMessage.mock.invocationCallOrder[0]).toBeLessThan(state.sendMessageZulip.mock.invocationCallOrder[1]);
    }
  });

  it.each(["error", "cancel", "silent"])("cleans progress with both configured on %s without legacy error feedback", async (outcome) => {
    state.autoAbort = false;
    state.account.config.streaming = { mode: "progress" };
    state.account.config.thinkingPlaceholder = { enabled: true, text: "Legacy draft", errorText: "Legacy error" };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ replyOptions }) => {
        await replyOptions.onApprovalEvent?.({ approvalId: "combined", phase: "requested", title: "Inspect source" });
        if (outcome === "cancel") state.abortController?.abort();
        if (outcome === "error") throw new Error("synthetic combined dispatch failure");
        return { counts: { final: 0 } };
      },
    );
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(9420 + ["error", "cancel", "silent"].indexOf(outcome)) }] }];
    state.autoAbort = true;
    await runMonitorOnce();
    expect(state.sendMessageZulip).toHaveBeenCalledTimes(1);
    expect(state.sendMessageZulip.mock.calls[0][1]).not.toMatch(/Legacy/);
    expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "outbound-1" });
    expect(state.editZulipMessage).not.toHaveBeenCalled();
  });

  it("cleans progress before question delivery while preserving sender and inbound conversation context", async () => {
    const { getZulipQuestionDeliveryContext } = await import("./question-zform.js");
    state.autoAbort = true;
    state.account.config.streaming = { mode: "progress" };
    state.account.config.thinkingPlaceholder = { enabled: true };
    const question = { text: "Choose one", channelData: { askUser: { questionId: "ask_0123456789abcdef0123456789abcdef" } } };
    let deliveryContext: unknown;
    let questionDelivered = false;
    state.sendMessageZulip.mockImplementation(async (_to, _text, options) => {
      if (options.channelData) {
        deliveryContext = getZulipQuestionDeliveryContext();
      }
      return { messageId: options.channelData ? "question-1" : "progress-1", channelId: "debbie" };
    });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ dispatcherOptions, replyOptions }) => {
        await replyOptions.onApprovalEvent?.({ approvalId: "combined", phase: "requested", title: "Inspect source" });
        await dispatcherOptions.deliver(question);
        questionDelivered = true;
        await replyOptions.onToolStart?.({ name: "exec", phase: "end" });
        state.abortController?.abort();
        return { counts: { final: 1 } };
      },
    );
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(9403) }] }];
    await runMonitorOnce();
    expect(state.sendMessageZulip).toHaveBeenCalledTimes(2);
    expect(state.deleteZulipMessage.mock.calls.every((call) => call[1].messageId === "progress-1")).toBe(true);
    expect(questionDelivered).toBe(true);
    expect(deliveryContext).toEqual({
      authorizedSenderId: "user8@zlp.pubnerd.app",
      conversation: { kind: "stream", stream: "4", topic: "zulip-plugin-pr" },
    });
    expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "progress-1" });
    expect(state.deleteZulipMessage.mock.invocationCallOrder[0]).toBeLessThan(state.sendMessageZulip.mock.invocationCallOrder[1]);
    expect(getZulipQuestionDeliveryContext()).toBeUndefined();
  });

  it("keeps concurrent progress ownership separate when one run cancels and the other delivers a question", async () => {
    state.autoAbort = false;
    state.account.config.streaming = { mode: "progress" };
    state.account.config.thinkingPlaceholder = { enabled: true };
    let releaseBoth!: () => void;
    const bothStarted = new Promise<void>((resolve) => { releaseBoth = resolve; });
    let releaseCancelled!: () => void;
    const cancelledCleanup = new Promise<void>((resolve) => { releaseCancelled = resolve; });
    let started = 0;
    let dispatches = 0;
    let remainingRunDelivered = false;
    let deletedAtCancellation: string[] = [];
    state.sendMessageZulip.mockImplementation(async (_to, _text, options) => ({
      messageId: options.channelData ? "question-b" : `progress-${options.topic}`,
      channelId: "debbie",
    }));
    state.deleteZulipMessage.mockImplementation(async (_client, { messageId }) => {
      if (messageId === "progress-owner-a") {
        deletedAtCancellation = state.deleteZulipMessage.mock.calls.map((call) => call[1].messageId);
        releaseCancelled();
      }
    });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ dispatcherOptions, replyOptions }) => {
        const ordinal = dispatches++;
        await replyOptions.onApprovalEvent?.({ approvalId: `approval-${ordinal}`, phase: "requested", title: "Inspect source" });
        if (++started === 2) releaseBoth();
        await bothStarted;
        if (ordinal === 0) throw Object.assign(new Error("cancel first run"), { name: "AbortError" });
        await cancelledCleanup;
        await dispatcherOptions.deliver({ text: "Choose one", channelData: { askUser: { questionId: "ask_0123456789abcdef0123456789abcdef" } } });
        remainingRunDelivered = true;
        state.abortController?.abort();
        return { counts: { final: 1 } };
      },
    );
    state.pollResponses = [{ result: "success", events: [
      { id: 1, type: "message", message: { ...makeChannelMessage(9430), subject: "owner-a" } },
      { id: 2, type: "message", message: { ...makeChannelMessage(9431), subject: "owner-b" } },
    ] }];
    await runMonitorOnce();
    expect(dispatches).toBe(2);
    expect(remainingRunDelivered).toBe(true);
    expect(deletedAtCancellation).toEqual(["progress-owner-a"]);
    expect(state.deleteZulipMessage.mock.calls.map((call) => call[1].messageId)).toEqual(["progress-owner-a", "progress-owner-b"]);
    expect(state.sendMessageZulip).toHaveBeenCalledTimes(3);
    expect(state.sendMessageZulip.mock.calls[2][2]).toMatchObject({ topic: "owner-b", channelData: { askUser: expect.anything() } });
  });

  it("publishes only the real registered polling monitor generation and clears it on removal/abort", async () => {
    const { zulipHeartbeat } = await import("../heartbeat.js");
    const { monitorZulipProvider } = await import("./monitor.js");
    const config = { channels: { zulip: { url: state.account.baseUrl, email: state.account.email, apiKey: "fixture" } } };
    let committed: any = config;
    const controller = new AbortController();
    let registered!: (queue: { queueId: string; lastEventId: number }) => void;
    registerZulipQueueMock.mockImplementationOnce(async () => new Promise(resolve => { registered = resolve; }));
    getZulipEventsWithRetryMock.mockImplementationOnce(async (_client, options) => {
      options.onHealthChanged(false);
      expect((await zulipHeartbeat.checkReady!({ cfg: config })).ok).toBe(false);
      options.onHealthChanged(true);
      expect((await zulipHeartbeat.checkReady!({ cfg: config })).ok).toBe(true);
      committed = {};
      expect((await zulipHeartbeat.checkReady!({ cfg: config })).ok).toBe(false);
      controller.abort();
      return { result: "success", events: [] };
    });
    const running = monitorZulipProvider({ config, getConfig: () => committed, abortSignal: controller.signal });
    await vi.waitFor(() => expect(registerZulipQueueMock).toHaveBeenCalledTimes(1));
    expect((await zulipHeartbeat.checkReady!({ cfg: config })).ok).toBe(false);
    registered({ queueId: "heartbeat-queue", lastEventId: 0 });
    await running;
    expect(getZulipEventsWithRetryMock).toHaveBeenCalledTimes(1);
    expect((await zulipHeartbeat.checkReady!({ cfg: config })).ok).toBe(false);
  });

  it("the monitor's real typing loop owns inbound turns and terminal hold never keeps typing alive", async () => {
    const { zulipHeartbeat } = await import("../heartbeat.js");
    const { sendZulipTyping } = await import("./client.js");
    const real = await vi.importActual<typeof import("openclaw/plugin-sdk/channel-outbound")>("openclaw/plugin-sdk/channel-outbound");
    typingCallbacksMock.mockImplementationOnce(real.createTypingCallbacks as any);
    Object.assign(state.core.config.channels.zulip, { url: state.account.baseUrl, email: state.account.email, apiKey: "fixture" });
    state.autoAbort = false;
    state.account.config.reactions = { enabled: true, timing: { debounceMs: 0, doneHoldMs: 60000 } };
    const message = makeChannelMessage(1940001);
    const target = { cfg: state.core.config, to: `stream:4:${message.subject}` };
    const typing = vi.mocked(sendZulipTyping);
    typing.mockClear();
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await zulipHeartbeat.sendTyping!(target);
      expect(typing).not.toHaveBeenCalled();
      await dispatcherOptions.onReplyStart();
      await vi.waitFor(() => expect(typing).toHaveBeenCalledTimes(1));
      await zulipHeartbeat.sendTyping!(target);
      await zulipHeartbeat.clearTyping!(target);
      expect(typing).toHaveBeenCalledTimes(1);
      return { deliberateSilentTerminalReply: true };
    });
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message }] }];
    const running = runMonitorOnce();
    await vi.waitFor(() => expect(state.addZulipReaction).toHaveBeenCalledWith(state.client, expect.objectContaining({ emojiName: "check" })));
    expect(typing.mock.calls.map(call => call[1].op)).toEqual(["start", "stop"]);
    state.abortController!.abort();
    await running;
    expect(typing.mock.calls.map(call => call[1].op)).toEqual(["start", "stop"]);
  });

  it("reports real lifecycle states and cancels an existing terminal hold on stop", async () => {
    state.autoAbort = false;
    state.account.config.reactions = {
      enabled: true,
      timing: {
        debounceMs: 0,
        stallSoftMs: 60_000,
        stallHardMs: 120_000,
        doneHoldMs: 40,
      },
    };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ dispatcherOptions, replyOptions }) => {
        await dispatcherOptions.onReplyStart?.();
        await new Promise((resolve) => setTimeout(resolve, 1));
        await replyOptions.onToolStart?.({ name: "exec", phase: "start" });
        await new Promise((resolve) => setTimeout(resolve, 1));
        await replyOptions.onToolStart?.({ name: "exec", phase: "end" });
        await new Promise((resolve) => setTimeout(resolve, 1));
        await replyOptions.onCompactionStart?.();
        await new Promise((resolve) => setTimeout(resolve, 1));
        await replyOptions.onCompactionEnd?.();
        await new Promise((resolve) => setTimeout(resolve, 1));
        return { deliberateSilentTerminalReply: true };
      },
    );
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(1098) }],
      },
    ];

    const monitorPromise = runMonitorOnce();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (state.addZulipReaction.mock.calls.some((call) => call[1].emojiName === "check")) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    state.abortController?.abort();
    await monitorPromise;

    expect(typingCallbacksMock.mock.results[0]?.value.onCleanup).toHaveBeenCalledTimes(1);
    const addedNames = state.addZulipReaction.mock.calls.map((call) => call[1].emojiName);
    expect(addedNames).toEqual(expect.arrayContaining([
      "eyes",
      "brain",
      "computer",
      "compression",
      "check",
    ]));
    expect(state.removeZulipReaction).toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1098", emojiName: "eyes" }),
    );
    expect(state.removeZulipReaction).toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1098", emojiName: "check" }),
    );
    const reactionCallCount =
      state.addZulipReaction.mock.calls.length + state.removeZulipReaction.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(
      state.addZulipReaction.mock.calls.length + state.removeZulipReaction.mock.calls.length,
    ).toBe(reactionCallCount);
  });

  it("uses the terminal error state when reply dispatch throws", async () => {
    state.account.config.reactions = { enabled: true };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockRejectedValue(
      new Error("synthetic dispatch failure"),
    );
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(1097) }],
      },
    ];

    await runMonitorOnce();

    expect(
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher,
    ).toHaveBeenCalledTimes(1);
    expect(state.addZulipReaction).toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1097", emojiName: "cross_mark" }),
    );
  });

  it("uses the terminal error state when final delivery resolves as failed", async () => {
    state.account.config.reactions = { enabled: true, clearOnFinish: false };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockResolvedValue({
      failedCounts: { final: 1 },
    });
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(1095) }],
      },
    ];

    await runMonitorOnce();

    expect(
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher,
    ).toHaveBeenCalledTimes(1);
    expect(state.addZulipReaction).toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1095", emojiName: "cross_mark" }),
    );
    expect(state.addZulipReaction).not.toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1095", emojiName: "check" }),
    );
  });

  it("aborts active replies and clears reactions when the monitor stops", async () => {
    enableDurableInboundJournal();
    state.autoAbort = false;
    state.account.config.markHandledRead = true;
    state.account.config.reactions = {
      enabled: true,
      timing: { doneHoldMs: 500 },
    };
    let dispatched!: () => void;
    const dispatchStarted = new Promise<void>((resolve) => {
      dispatched = resolve;
    });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ dispatcherOptions, replyOptions }) => {
        expect(replyOptions.abortSignal).toBe(state.abortController?.signal);
        await dispatcherOptions.onReplyStart?.();
        await replyOptions.onToolStart?.({ name: "exec", phase: "start" });
        await replyOptions.onCompactionStart?.();
        dispatched();
        await new Promise<void>((resolve) => {
          replyOptions.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return {};
      },
    );
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(1094) }],
      },
    ];

    const monitorPromise = runMonitorOnce();
    await dispatchStarted;
    state.abortController?.abort();
    await monitorPromise;

    expect(state.removeZulipReaction).toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1094", emojiName: "eyes" }),
    );
    expect(state.addZulipReaction).not.toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1094", emojiName: "check" }),
    );
    expect(state.addZulipReaction).not.toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1094", emojiName: "cross_mark" }),
    );
    expect(state.updateZulipMessageFlags).not.toHaveBeenCalled();
  });

  it("retries a transient placeholder deletion failure during ordinary abort", async () => {
    state.autoAbort = false;
    state.account.config.thinkingPlaceholder = { enabled: true };
    state.deleteZulipMessage
      .mockRejectedValueOnce(new Error("transient delete failure"))
      .mockResolvedValueOnce(undefined);
    let dispatchStarted!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      dispatchStarted = resolve;
    });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ replyOptions }) => {
        dispatchStarted();
        await new Promise<void>((resolve) => {
          replyOptions.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return {};
      },
    );
    state.pollResponses = [{
      result: "success",
      events: [{ id: 1, type: "message", message: makeChannelMessage(1199) }],
    }];

    const monitorPromise = runMonitorOnce();
    await dispatched;
    state.abortController?.abort();
    await monitorPromise;

    expect(state.deleteZulipMessage).toHaveBeenCalledTimes(2);
    expect(state.deleteZulipMessage).toHaveBeenNthCalledWith(1, state.client, {
      messageId: "outbound-1",
    });
    expect(state.deleteZulipMessage).toHaveBeenNthCalledWith(2, state.client, {
      messageId: "outbound-1",
    });
  });

  it("clears active reactions through the gateway-stop hook", async () => {
    state.autoAbort = false;
    state.account.config.reactions = { enabled: true, clearOnFinish: false };
    let dispatched!: () => void;
    const dispatchStarted = new Promise<void>((resolve) => {
      dispatched = resolve;
    });
    let removalStarted!: () => void;
    const removalAttempted = new Promise<void>((resolve) => {
      removalStarted = resolve;
    });
    let releaseRemoval!: () => void;
    const removalAllowed = new Promise<void>((resolve) => {
      releaseRemoval = resolve;
    });
    state.removeZulipReaction.mockImplementation(async (_client, reaction) => {
      if (reaction.messageId === "1092" && reaction.emojiName === "eyes") {
        removalStarted();
        await removalAllowed;
      }
    });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ dispatcherOptions, replyOptions }) => {
        await dispatcherOptions.onReplyStart?.();
        await replyOptions.onToolStart?.({ name: "exec", phase: "start" });
        dispatched();
        await new Promise<void>((resolve) => {
          replyOptions.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return {};
      },
    );
    state.pollResponses = [
      {
        result: "success",
        events: [
          { id: 1, type: "message", message: makeChannelMessage(1092) },
          { id: 2, type: "message", message: makeChannelMessage(1093) },
        ],
      },
    ];

    const monitorPromise = runMonitorOnce();
    await dispatchStarted;
    const {
      clearActiveZulipMonitorReactionLifecycles,
      registerZulipMonitorReactionHooks,
      startZulipMonitorReactionLifecycles,
    } = await import("./monitor.js");
    const on = vi.fn();
    registerZulipMonitorReactionHooks({ on } as never);
    expect(on).toHaveBeenCalledWith("gateway_start", startZulipMonitorReactionLifecycles);
    expect(on).toHaveBeenCalledWith(
      "gateway_stop",
      clearActiveZulipMonitorReactionLifecycles,
    );

    const gatewayCleanup = clearActiveZulipMonitorReactionLifecycles();
    await removalAttempted;
    await new Promise((resolve) => setTimeout(resolve, 250));
    releaseRemoval();
    await gatewayCleanup;

    expect(state.removeZulipReaction).toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1092", emojiName: "eyes" }),
    );
    expect(
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher,
    ).toHaveBeenCalledTimes(1);
    expect(state.addZulipReaction).not.toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1093" }),
    );
    state.abortController?.abort();
    await monitorPromise;
    expect(state.addZulipReaction).not.toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1092", emojiName: "check" }),
    );
    expect(state.addZulipReaction).not.toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1092", emojiName: "cross_mark" }),
    );
  });

  it("bounds persistent placeholder deletion failure during gateway stop", async () => {
    state.autoAbort = false;
    state.account.config.thinkingPlaceholder = { enabled: true };
    let creationStarted!: () => void;
    const creating = new Promise<void>((resolve) => {
      creationStarted = resolve;
    });
    let allowCreation!: () => void;
    const creationAllowed = new Promise<void>((resolve) => {
      allowCreation = resolve;
    });
    state.sendMessageZulip.mockImplementationOnce(async () => {
      creationStarted();
      await creationAllowed;
      return { messageId: "pending-placeholder", channelId: "debbie" };
    });
    state.deleteZulipMessage.mockRejectedValue(new Error("permission denied"));
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async () => {
      throw new Error("dispatch must not start during gateway shutdown");
    });
    state.pollResponses = [{
      result: "success",
      events: [{ id: 1, type: "message", message: makeChannelMessage(1099) }],
    }];

    const runtimeError = vi.fn();
    const monitorPromise = runMonitorOnce(new AbortController(), {
      log: vi.fn(),
      error: runtimeError,
      exit: vi.fn(),
    });
    await creating;
    const { clearActiveZulipMonitorReactionLifecycles } = await import("./monitor.js");
    let cleanupSettled = false;
    const cleanup = clearActiveZulipMonitorReactionLifecycles().then(() => {
      cleanupSettled = true;
    });
    await Promise.resolve();
    expect(cleanupSettled).toBe(false);
    expect(state.deleteZulipMessage).not.toHaveBeenCalled();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();

    allowCreation();
    await expect(Promise.race([
      cleanup.then(() => "settled"),
      new Promise<string>((resolve) => setTimeout(() => resolve("timed-out"), 500)),
    ])).resolves.toBe("settled");

    expect(state.deleteZulipMessage).toHaveBeenCalledTimes(3);
    expect(state.deleteZulipMessage).toHaveBeenNthCalledWith(1, state.client, {
      messageId: "pending-placeholder",
    });
    expect(runtimeError).toHaveBeenCalledWith(
      "zulip: thinking placeholder cleanup failed after 3 attempts",
    );
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
    state.abortController?.abort();
    await monitorPromise;
  });

  it("does not add a terminal reaction when abort races subagent settlement", async () => {
    state.autoAbort = false;
    state.account.config.reactions = { enabled: true, clearOnFinish: false };
    let subagentHideStarted!: () => void;
    const hideStarted = new Promise<void>((resolve) => {
      subagentHideStarted = resolve;
    });
    let releaseSubagentHide!: () => void;
    const allowHide = new Promise<void>((resolve) => {
      releaseSubagentHide = resolve;
    });
    state.removeZulipReaction.mockImplementation(async (_client, reaction) => {
      if (reaction.emojiName === "robot") {
        subagentHideStarted();
        await allowHide;
      }
    });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ ctx }) => {
        const { handleZulipSubagentEnded, handleZulipSubagentSpawned } =
          await import("./subagent-reactions.js");
        const requesterSessionKey = String(ctx.SessionKey);
        await handleZulipSubagentSpawned(
          {
            runId: "finish-race-run",
            childSessionKey: "finish-race-child",
            requester: { channel: "zulip" },
          },
          { requesterSessionKey },
        );
        void handleZulipSubagentEnded(
          { runId: "finish-race-run", targetSessionKey: "finish-race-child" },
          { childSessionKey: "finish-race-child" },
        );
        return {};
      },
    );
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(1093) }],
      },
    ];

    const monitorPromise = runMonitorOnce();
    await hideStarted;
    state.abortController?.abort();
    releaseSubagentHide();
    await monitorPromise;

    expect(state.addZulipReaction).not.toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1093", emojiName: "check" }),
    );
    expect(state.addZulipReaction).not.toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1093", emojiName: "cross_mark" }),
    );
  });

  it("stops promptly when aborted during retry backoff", async () => {
    state.autoAbort = false;
    getZulipEventsWithRetryMock.mockRejectedValueOnce(
      Object.assign(new Error("synthetic rate limit"), { retryAfterMs: 120_000 }),
    );
    const controller = new AbortController();
    const runtime = { log: vi.fn(), error: vi.fn(() => { setTimeout(() => controller.abort(), 0); }), exit: vi.fn() };
    const monitorPromise = runMonitorOnce(controller, runtime);
    await expect(Promise.race([
      monitorPromise.then(() => "stopped"),
      new Promise<string>(resolve => setTimeout(() => resolve("timed-out"), 250)),
    ])).resolves.toBe("stopped");
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("synthetic rate limit"));
    expect(getZulipEventsWithRetryMock).toHaveBeenCalledTimes(1);
    expect(deleteZulipQueueMock).toHaveBeenCalledTimes(1);
  });

  it("does not start the next event when aborted during batch pacing", async () => {
    state.autoAbort = false;
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async () => {
        state.abortController?.abort();
        return {};
      },
    );
    state.pollResponses = [
      {
        result: "success",
        events: [
          { id: 1, type: "message", message: makeChannelMessage(1092) },
          { id: 2, type: "message", message: makeChannelMessage(1091) },
        ],
      },
    ];

    await runMonitorOnce();

    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it("reports status adapter failures and continues reply dispatch", async () => {
    state.account.config.reactions = { enabled: true };
    state.addZulipReaction.mockRejectedValueOnce(new Error("reaction unavailable"));
    const runtimeError = vi.fn();
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(1096) }],
      },
    ];

    await runMonitorOnce(new AbortController(), {
      log: vi.fn(),
      error: runtimeError,
      exit: vi.fn(),
    });

    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
    expect(runtimeError).toHaveBeenCalledWith(
      expect.stringContaining("zulip: status reaction update failed: Error: reaction unavailable"),
    );
    expect(state.addZulipReaction).toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "1096", emojiName: "eyes" }),
    );
  });

  it("replaces a stream thinking placeholder with the first text chunk", async () => {
    state.account.config.thinkingPlaceholder = { enabled: true, text: "Thinking…" };
    state.core.channel.text.chunkMarkdownTextWithMode.mockReturnValue(["first chunk", "second chunk"]);
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "reply text" });
    });
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(4001) }] }];

    await runMonitorOnce();

    expect(state.sendMessageZulip).toHaveBeenNthCalledWith(1, "stream:4:zulip-plugin-pr", "Thinking…", expect.objectContaining({ topic: "zulip-plugin-pr" }));
    expect(state.editZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "outbound-1", content: "first chunk" });
    expect(state.sendMessageZulip).toHaveBeenNthCalledWith(2, "stream:4:zulip-plugin-pr", "second chunk", expect.any(Object));
    expect(state.deleteZulipMessage).not.toHaveBeenCalled();
  });

  it("removes a DM thinking placeholder after a silent turn", async () => {
    state.account.config.thinkingPlaceholder = { enabled: true };
    const statusSink = vi.fn();
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makePrivateMessage(4002) }] }];

    await runMonitorOnce(new AbortController(), undefined, { statusSink });

    expect(state.sendMessageZulip).toHaveBeenCalledWith("user:user8@zlp.pubnerd.app", "Thinking…", expect.any(Object));
    expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "outbound-1" });
    expect(state.editZulipMessage).not.toHaveBeenCalled();
    expect(statusSink).not.toHaveBeenCalledWith(expect.objectContaining({ lastOutboundAt: expect.any(Number) }));
  });

  it("adds the configured success reaction after a silent turn", async () => {
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockResolvedValueOnce({ deliberateSilentTerminalReply: true } as any);
    state.account.config.reactions = {
      enabled: true,
      clearOnFinish: false,
      onStart: "",
      onSuccess: "check",
    };
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(4010) }] }];

    await runMonitorOnce();

    expect(state.addZulipReaction).toHaveBeenCalledExactlyOnceWith(state.client, {
      messageId: "4010",
      emojiName: "check",
    });
  });

  it("warns without posting when a dispatched turn produces no visible output", async () => {
    state.account.config.reactions = { enabled: true, clearOnFinish: false, onStart: "", onSuccess: "check", onError: "warning" };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockResolvedValueOnce({ counts: { tool: 0, block: 0, final: 0 }, noVisibleReplyFallbackEligible: true } as any);
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(48100) }] }];
    await runMonitorOnce();
    expect(state.addZulipReaction).toHaveBeenCalledWith(state.client, { messageId: "48100", emojiName: "warning" });
    expect(state.addZulipReaction).not.toHaveBeenCalledWith(state.client, { messageId: "48100", emojiName: "check" });
    expect(state.sendMessageZulip).not.toHaveBeenCalled();
  });

  it("keeps the done reaction when a pending continuation has no host fallback eligibility signal", async () => {
    state.account.config.reactions = { enabled: true, clearOnFinish: false, onStart: "", onSuccess: "check", onError: "warning" };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockResolvedValueOnce({ counts: { tool: 0, block: 0, final: 0 } } as any);
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(48200) }] }];
    await runMonitorOnce();
    expect(state.addZulipReaction).toHaveBeenCalledWith(state.client, { messageId: "48200", emojiName: "check" });
    expect(state.addZulipReaction).not.toHaveBeenCalledWith(state.client, { messageId: "48200", emojiName: "warning" });
  });

  it.each([
    { id: 48101, result: { deliberateSilentTerminalReply: true } },
    { id: 48102, result: { observedReplyDelivery: true } },
    { id: 48103, result: { noVisibleReplyFallbackDelivered: true } },
    { id: 48104, result: { deferredToActiveRun: "followup" } },
    { id: 48105, result: { settledReceipt: { anyVisibleDelivered: true } } },
    { id: 48106, result: {} },
    { id: 48107, result: { observedReplyDelivery: true, noVisibleReplyFallbackEligible: true } },
    { id: 48108, result: { deliberateSilentTerminalReply: true, noVisibleReplyFallbackEligible: true } },
  ])("does not warn for a non-empty or intentionally silent host outcome: $result", async ({ id, result }) => {
    state.account.config.reactions = { enabled: true, clearOnFinish: false, onStart: "", onSuccess: "check", onError: "warning" };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockResolvedValueOnce(result as any);
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(id) }] }];
    await runMonitorOnce();
    expect(state.addZulipReaction).toHaveBeenCalledWith(state.client, { messageId: String(id), emojiName: "check" });
    expect(state.addZulipReaction).not.toHaveBeenCalledWith(state.client, { messageId: String(id), emojiName: "warning" });
  });

  it("removes the placeholder before a presentation-only reply", async () => {
    state.account.config.thinkingPlaceholder = { enabled: true };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({
        presentation: { blocks: [{ type: "buttons", buttons: [{ label: "Confirm", action: "confirm" }] }] },
      });
    });
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(4003) }] }];

    await runMonitorOnce();

    expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "outbound-1" });
    expect(state.sendMessageZulip).toHaveBeenNthCalledWith(2, "stream:4:zulip-plugin-pr", "", expect.objectContaining({ presentation: expect.any(Object) }));
  });

  it("removes the placeholder before a media-only reply", async () => {
    state.account.config.thinkingPlaceholder = { enabled: true };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ mediaUrl: "https://example.com/result.png" });
    });
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makePrivateMessage(4006) }] }];

    await runMonitorOnce();

    expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "outbound-1" });
    expect(state.sendMessageZulip).toHaveBeenNthCalledWith(2, "user:user8@zlp.pubnerd.app", "", expect.objectContaining({ mediaUrl: "https://example.com/result.png" }));
  });

  it("converts the placeholder to an error when dispatch fails before delivery", async () => {
    state.account.config.thinkingPlaceholder = { enabled: true, errorText: "Turn failed." };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockRejectedValue(new Error("model failed"));
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(4004) }] }];

    await runMonitorOnce();

    expect(state.editZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "outbound-1", content: "Turn failed." });
    expect(state.deleteZulipMessage).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "media",
      payload: { mediaUrl: "https://example.com/result.png" },
      editFails: false,
      messageId: 4011,
    },
    {
      name: "presentation-only",
      payload: {
        presentation: { blocks: [{ type: "buttons", buttons: [{ label: "Confirm", action: "confirm" }] }] },
      },
      editFails: false,
      messageId: 4012,
    },
    {
      name: "topic-change",
      payload: { text: "[[zulip_topic: another-topic]] actual reply" },
      editFails: false,
      messageId: 4013,
    },
    {
      name: "text replacement fallback",
      payload: { text: "actual reply" },
      editFails: true,
      messageId: 4014,
    },
  ])("sends configured error text when a $name send fails after placeholder cleanup", async ({ payload, editFails, messageId }) => {
    state.account.config.thinkingPlaceholder = { enabled: true, errorText: "Turn failed." };
    state.account.config.reactions = {
      enabled: true,
      clearOnFinish: false,
      onStart: "",
      onSuccess: "check",
      onError: "warning",
    };
    if (editFails) {
      state.editZulipMessage.mockRejectedValueOnce(new Error("edit denied"));
    }
    state.sendMessageZulip
      .mockResolvedValueOnce({ messageId: "placeholder-1", channelId: "debbie" })
      .mockRejectedValueOnce(new Error("reply send failed"))
      .mockResolvedValueOnce({ messageId: "error-1", channelId: "debbie" });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      try {
        await dispatcherOptions.deliver(payload);
      } catch (err) {
        dispatcherOptions.onError(err);
      }
    });
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(messageId) }] }];

    await runMonitorOnce();

    expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "placeholder-1" });
    expect(state.sendMessageZulip).toHaveBeenCalledTimes(3);
    expect(state.sendMessageZulip).toHaveBeenNthCalledWith(
      3,
      "stream:4:zulip-plugin-pr",
      "Turn failed.",
      expect.objectContaining({ topic: "zulip-plugin-pr" }),
    );
    expect(state.addZulipReaction).toHaveBeenCalledExactlyOnceWith(state.client, {
      messageId: String(messageId),
      emojiName: "warning",
    });
    expect(state.addZulipReaction).not.toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ emojiName: "check" }),
    );
  });

  it.each([
    {
      name: "text chunk",
      payload: { text: "reply text", channelData: { test: true } },
      chunks: ["first chunk", "second chunk"],
      expectedFirstReply: "first chunk",
      expectedFirstReplyOptions: { channelData: { test: true } },
      messageId: 4015,
    },
    {
      name: "media item",
      payload: {
        text: "caption",
        mediaUrls: ["https://example.com/first.png", "https://example.com/second.png"],
      },
      chunks: undefined,
      expectedFirstReply: "caption",
      expectedFirstReplyOptions: { mediaUrl: "https://example.com/first.png" },
      messageId: 4016,
    },
  ])("does not append error text after partial $name delivery", async ({
    payload,
    chunks,
    expectedFirstReply,
    expectedFirstReplyOptions,
    messageId,
  }) => {
    state.account.config.thinkingPlaceholder = { enabled: true, errorText: "Turn failed." };
    if (chunks) {
      state.core.channel.text.chunkMarkdownTextWithMode.mockReturnValue(chunks);
    }
    state.sendMessageZulip
      .mockResolvedValueOnce({ messageId: "placeholder-1", channelId: "debbie" })
      .mockResolvedValueOnce({ messageId: "reply-1", channelId: "debbie" })
      .mockRejectedValueOnce(new Error("later reply send failed"));
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      try {
        await dispatcherOptions.deliver(payload);
      } catch (err) {
        dispatcherOptions.onError(err);
      }
    });
    state.pollResponses = [{
      result: "success",
      events: [{ id: 1, type: "message", message: makeChannelMessage(messageId) }],
    }];

    await runMonitorOnce();

    expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, {
      messageId: "placeholder-1",
    });
    expect(state.sendMessageZulip).toHaveBeenNthCalledWith(
      2,
      "stream:4:zulip-plugin-pr",
      expectedFirstReply,
      expect.objectContaining(expectedFirstReplyOptions),
    );
    expect(state.sendMessageZulip).toHaveBeenCalledTimes(3);
    expect(state.sendMessageZulip).not.toHaveBeenCalledWith(
      "stream:4:zulip-plugin-pr",
      "Turn failed.",
      expect.any(Object),
    );
  });

  it("removes the placeholder when the turn is cancelled", async () => {
    state.account.config.thinkingPlaceholder = { enabled: true };
    const cancelled = new Error("cancelled");
    cancelled.name = "AbortError";
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockRejectedValue(cancelled);
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(4007) }] }];

    await runMonitorOnce();

    expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "outbound-1" });
    expect(state.editZulipMessage).not.toHaveBeenCalled();
  });

  it("continues normally when placeholder creation fails", async () => {
    state.account.config.thinkingPlaceholder = { enabled: true };
    state.sendMessageZulip
      .mockRejectedValueOnce(new Error("placeholder rejected"))
      .mockResolvedValueOnce({ messageId: "reply-1", channelId: "debbie" });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "actual reply" });
    });
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(4008) }] }];

    await runMonitorOnce();

    expect(state.sendMessageZulip).toHaveBeenCalledTimes(2);
    expect(state.sendMessageZulip).toHaveBeenNthCalledWith(2, "stream:4:zulip-plugin-pr", "actual reply", expect.any(Object));
    expect(state.editZulipMessage).not.toHaveBeenCalled();
    expect(state.deleteZulipMessage).not.toHaveBeenCalled();
  });

  it("falls back to a normal send when replacing the placeholder fails", async () => {
    state.account.config.thinkingPlaceholder = { enabled: true };
    state.editZulipMessage.mockRejectedValueOnce(new Error("edit denied"));
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "actual reply" });
    });
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(4005) }] }];

    await runMonitorOnce();

    expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "outbound-1" });
    expect(state.sendMessageZulip).toHaveBeenNthCalledWith(2, "stream:4:zulip-plugin-pr", "actual reply", expect.any(Object));
  });

  it("forwards presentation and channel data only with the first text chunk", async () => {
    const { sendMessageZulip } = await import("./send.js");
    const sendMessageZulipMock = vi.mocked(sendMessageZulip);
    sendMessageZulipMock.mockClear();
    state.core.channel.text.chunkMarkdownTextWithMode.mockReturnValue(["first chunk", "second chunk"]);
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({
        text: "reply text",
        presentation: { blocks: [{ type: "buttons", buttons: [{ label: "Confirm", action: "confirm" }] }] },
        channelData: { zulip: { widgetContent: { widget_type: "zform" } } },
      });
    });
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(1009) }] }];

    await runMonitorOnce();

    expect(sendMessageZulipMock).toHaveBeenCalledTimes(2);
    expect(sendMessageZulipMock).toHaveBeenNthCalledWith(1, "stream:4:zulip-plugin-pr", "first chunk", expect.objectContaining({
      presentation: expect.any(Object),
      channelData: { zulip: { widgetContent: { widget_type: "zform" } } },
    }));
    expect(sendMessageZulipMock).toHaveBeenNthCalledWith(2, "stream:4:zulip-plugin-pr", "second chunk", expect.objectContaining({
      presentation: undefined,
      channelData: undefined,
    }));
  });

  it("forwards presentation and channel data only with the first media send", async () => {
    const { sendMessageZulip } = await import("./send.js");
    const sendMessageZulipMock = vi.mocked(sendMessageZulip);
    sendMessageZulipMock.mockClear();
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({
        text: "caption",
        mediaUrls: ["https://example.com/one.png", "https://example.com/two.png"],
        presentation: { blocks: [{ type: "buttons", buttons: [{ label: "Confirm", action: "confirm" }] }] },
        channelData: { zulip: { widgetContent: { widget_type: "zform" } } },
      });
    });
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(1010) }] }];

    await runMonitorOnce();

    expect(sendMessageZulipMock).toHaveBeenCalledTimes(2);
    expect(sendMessageZulipMock).toHaveBeenNthCalledWith(1, "stream:4:zulip-plugin-pr", "caption", expect.objectContaining({
      mediaUrl: "https://example.com/one.png",
      presentation: expect.any(Object),
      channelData: { zulip: { widgetContent: { widget_type: "zform" } } },
    }));
    expect(sendMessageZulipMock).toHaveBeenNthCalledWith(2, "stream:4:zulip-plugin-pr", "", expect.objectContaining({
      mediaUrl: "https://example.com/two.png",
      presentation: undefined,
      channelData: undefined,
    }));
  });

  it("surfaces a send failure for channel-data-only replies", async () => {
    const { sendMessageZulip } = await import("./send.js");
    const sendMessageZulipMock = vi.mocked(sendMessageZulip);
    sendMessageZulipMock.mockClear();
    sendMessageZulipMock.mockRejectedValueOnce(new Error("Zulip message is empty"));
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await expect(dispatcherOptions.deliver({
        channelData: { execApproval: { approvalId: "approval-1" } },
      })).rejects.toThrow("Zulip message is empty");
    });
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message: makeChannelMessage(1012) }] }];

    await runMonitorOnce();

    expect(sendMessageZulipMock).toHaveBeenCalledTimes(1);
    expect(sendMessageZulipMock).toHaveBeenCalledWith("stream:4:zulip-plugin-pr", "", expect.objectContaining({
      channelData: { execApproval: { approvalId: "approval-1" } },
    }));
  });

  it("passes the stripped Zulip bot mention to question-control interception and consumes it", async () => {
    state.account.config.allowFrom = ["user8@zlp.pubnerd.app"];
    const { zulipQuestionZformStore } = await import("./question-zform.js");
    const intercept = vi
      .spyOn(zulipQuestionZformStore, "intercept")
      .mockResolvedValueOnce({ recognized: true, status: "answered", optionValue: "Staging" });
    const originalBotName = state.botUser.full_name;
    state.botUser.full_name = "Debbie-Main";
    try {
      state.pollResponses = [
        {
          result: "success",
          events: [
            {
              id: 1,
              type: "message",
              message: {
                ...makeChannelMessage(58252),
                content: "@**Debbie-Main** ocq1:kDU1R53ZTUJxIiMrjEHqww:0",
              },
            },
          ],
        },
      ];

      await runMonitorOnce();

      expect(intercept).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.objectContaining({
            text: "@Debbie-Main ocq1:kDU1R53ZTUJxIiMrjEHqww:0",
            expectedBotMention: "Debbie-Main",
          }),
        }),
      );
      expect(state.core.channel.inbound.buildContext).not.toHaveBeenCalled();
      expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
    } finally {
      state.botUser.full_name = originalBotName;
      intercept.mockRestore();
    }
  });

  it("consumes an exact bare stale question control before ordinary inbound dispatch", async () => {
    state.account.config.allowFrom = ["user8@zlp.pubnerd.app"];
    const { zulipQuestionZformStore } = await import("./question-zform.js");
    const { sendMessageZulip } = await import("./send.js");
    const sendMessageZulipMock = vi.mocked(sendMessageZulip);
    zulipQuestionZformStore.clear();
    sendMessageZulipMock.mockClear();
    state.pollResponses = [
      {
        result: "success",
        events: [
          {
            id: 1,
            type: "message",
            message: {
              ...makeChannelMessage(58253),
              content: "ocq1:kDU1R53ZTUJxIiMrjEHqww:0",
            },
          },
        ],
      },
    ];

    await runMonitorOnce();

    expect(sendMessageZulipMock).toHaveBeenCalledWith(
      "stream:4:zulip-plugin-pr",
      "That question is no longer active.",
      expect.objectContaining({ accountId: "default", topic: "zulip-plugin-pr" }),
    );
    expect(state.core.channel.inbound.buildContext).not.toHaveBeenCalled();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
  });

  it.each(["mention", "onchar"])("regates a declined question reply after core finalizes during admission: %s", async gate => {
    enableDurableInboundJournal();
    state.core.channel.commands.shouldHandleTextCommands.mockReturnValue(true);
    const { zulipQuestionZformStore: store } = await import("./question-zform.js");
    store.clear();
    questionRuntimeMocks.registerChannelDelivery.mockClear();
    questionRuntimeMocks.resolveOption.mockClear();
    const sender = "user8@zlp.pubnerd.app";
    state.account.config.allowFrom = [sender];
    state.account.config.groupAllowFrom = [sender];
    state.account.requireMention = gate === "mention";
    if (gate === "onchar") state.account.chatmode = "onchar";
    state.core.channel.groups.resolveRequireMention.mockImplementation(({ requireMentionOverride }) => requireMentionOverride);
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    const preparation = store.prepare({ channelData: { askUser: { questionId, optionValues: ["Staging", "Production"] } },
      presentation: { blocks: [{ type: "buttons", buttons: ["Staging", "Production"].map(optionValue => ({
        label: optionValue, action: { type: "question", questionId, optionValue },
      })) }] } }, "poll")!;
    store.register({ preparation, accountId: "default", client: state.client,
      conversation: { kind: "stream", stream: "4", topic: "zulip-plugin-pr" },
      authorizedSenderId: sender, sourceMessageId: "9100", sourceText: preparation.pollContent! });
    const queue = state.core.state.openChannelIngressQueue({ accountId: "default" });
    const enqueue = queue.enqueue.getMockImplementation()!;
    queue.enqueue.mockImplementationOnce(async (...args: any[]) => {
      await questionRuntimeMocks.registerChannelDelivery.mock.calls[0][0].finalize("Expired");
      return enqueue(...args);
    });
    const intercept = vi.spyOn(store, "intercept");
    try {
      state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message",
        message: { ...makeChannelMessage(++state.nextQuestionMessageId), content: "2", flags: [] } }] }];
      await runMonitorOnce();
      expect(queue.enqueue).toHaveBeenCalledOnce();
      expect(intercept).toHaveResolvedWith({ recognized: false });
      expect(questionRuntimeMocks.resolveOption).not.toHaveBeenCalled();
      expect(state.core.channel.inbound.buildContext).not.toHaveBeenCalled();
      expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
    } finally {
      intercept.mockRestore();
      store.clear();
    }
  });

  describe.each(["native", "mobile", "poll", "poll-added"] as const)("real outbound to inbound %s question controls", (form) => {
    it.each([
      { policy: "allowed stream", dm: false, allowed: true },
      { policy: "allowed DM", dm: true, allowed: true },
      { policy: "revoked group allowlist", dm: false, allowed: false },
      { policy: "revoked pairing", dm: true, allowed: false },
      { policy: "disabled group", dm: false, allowed: false },
      { policy: "disabled DM", dm: true, allowed: false },
      { policy: "revoked command access", dm: false, allowed: false },
    ])("enforces $policy after delivery", async ({ policy, dm, allowed }) => {
      const { sendMessageZulip } = await vi.importActual<typeof import("./send.js")>("./send.js");
      const { runWithZulipQuestionDeliveryContext, zulipQuestionZformStore } = await import("./question-zform.js");
      const questionId = "ask_0123456789abcdef0123456789abcdef";
      const sender = "user8@zlp.pubnerd.app";
      const isPoll = form === "poll" || form === "poll-added";
      const expectedAnswer = form === "poll-added" ? "BBQ" : "Production";
      zulipQuestionZformStore.clear();
      questionRuntimeMocks.resolveOption.mockReset().mockResolvedValue({ status: "answered", questionId, optionValue: expectedAnswer });
      questionRuntimeMocks.registerChannelDelivery.mockClear();
      state.account.config.allowFrom = [sender];
      state.account.config.groupAllowFrom = [sender];
      state.account.config.dmPolicy = "pairing";
      state.account.config.groupPolicy = "allowlist";
      if (isPoll) state.account.config.questions = { widget: "poll" };
      state.pairingAllowFrom = [sender];
      state.client.request.mockReset().mockImplementation(async (path, options) => {
        if (path === "/users/me/subscriptions?include_all_public_streams=true") {
          return { result: "success", subscriptions: state.streamSubscriptions } as never;
        }
        if (path === "/messages" && options?.method === "POST") {
          return { result: "success", id: 9100 } as never;
        }
        if (path === "/users/8") return { result: "success", user: { user_id: 8, email: sender, full_name: "Alice" } } as never;
        if (path === "/messages/9100?allow_empty_topic_name=true") return { result: "success", message: {
          ...(dm ? makePrivateMessage(9100) : makeChannelMessage(9100)), sender_id: "999",
          ...(dm ? { display_recipient: [{ id: 999, email: state.botUser.email }, { id: 8, email: sender }] } : {}),
        } } as never;
        if (path === "/submessage") return { result: "success" } as never;
        throw new Error(`Unexpected offline API request: ${path}`);
      });
      state.client.fetchImpl.mockImplementation(async (url, init) => {
        const parsed = new URL(url);
        const response = await state.client.request(parsed.pathname.replace(/^\/api\/v1/u, "") + parsed.search, {
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return Response.json(response);
      });
      const register = vi.spyOn(zulipQuestionZformStore, "register");
      try {
        await runWithZulipQuestionDeliveryContext({
          authorizedSenderId: sender,
          conversation: { kind: "stream", stream: "999", topic: "wrong-context" },
        }, () => sendMessageZulip(dm ? `user:${sender}` : "stream:debbie:zulip-plugin-pr", "Choose one", {
          cfg: state.core.config,
          channelData: { askUser: { questionId, optionValues: ["Staging", "Production"] } },
          presentation: { blocks: [...(isPoll ? [
            { type: "text" as const, text: "Where should this deploy?" },
            { type: "text" as const, text: "- Staging\n- Production\n\nReply with the number or option text." },
            { type: "text" as const, text: "Choose carefully: production is live." },
          ] : []), { type: "buttons", buttons: [
            { label: "Staging", action: { type: "question", questionId, optionValue: "Staging" } },
            { label: "Production", action: { type: "question", questionId, optionValue: "Production" } },
            ...(form === "poll-added" ? [{ label: "Other…", action: { type: "question" as const, questionId, intent: "custom-input" as const } }] : []),
          ] }] },
        }));
        expect(register).toHaveBeenCalledWith(expect.objectContaining({
          conversation: dm ? { kind: "dm", recipient: sender } : { kind: "stream", stream: "4", topic: "zulip-plugin-pr" },
          deliveryConversation: dm ? { kind: "dm", recipient: sender } : { kind: "stream", stream: "debbie", topic: "zulip-plugin-pr" },
        }));
        const posted = state.client.request.mock.calls.filter(([path]) => path === "/messages").at(-1)!;
        const body = new URLSearchParams(posted[1]!.body);
        const widget = body.has("widget_content") ? JSON.parse(body.get("widget_content")!) : undefined;
        if (isPoll) {
          const messages = state.client.request.mock.calls.filter(([path]) => path === "/messages");
          expect(messages).toHaveLength(2);
          expect(new URLSearchParams(messages[0][1]!.body).get("content")).toBe("Choose carefully: production is live.");
          expect(new URLSearchParams(messages[0][1]!.body).has("widget_content")).toBe(false);
          expect(body.has("widget_content")).toBe(false);
          expect(body.get("content")).toBe(`/poll Where should this deploy?${form === "poll-added" ? " (tap one, or reply with your own answer)" : ""}\n(1) Staging\n(2) Production`);
        }
        const content = form === "native" ? widget.extra_data.choices[1].reply : '<ol start="2"><li>Production</li></ol>';

        if (policy === "revoked group allowlist") state.account.config.groupAllowFrom = ["other@example.test"];
        if (policy === "revoked pairing") {
          state.account.config.allowFrom = [];
          state.pairingAllowFrom = [];
        }
        if (policy === "disabled group") state.account.config.groupPolicy = "disabled";
        if (policy === "disabled DM") state.account.config.dmPolicy = "disabled";
        if (policy === "revoked command access") {
          state.account.config.groupPolicy = "open";
          state.account.config.allowFrom = ["other@example.test"];
          state.account.config.groupAllowFrom = ["other@example.test"];
          state.pairingAllowFrom = [];
        }
        state.sendMessageZulip.mockClear();
        state.client.request.mockClear();
        state.pollResponses = [{ result: "success", events: (form === "poll-added" ? [1] : [1, 2]).map((id) => isPoll ? {
          id, type: "submessage", message_id: 9100, sender_id: 8, msg_type: "widget",
          content: JSON.stringify(form === "poll-added" && id === 1 ? { type: "new_option", idx: 1, option: "BBQ" }
            : { type: "vote", key: form === "poll-added" ? "8,1" : "canned,1", vote: 1 }),
        } : {
          id, type: "message", message: { ...(dm ? makePrivateMessage(++state.nextQuestionMessageId) : makeChannelMessage(++state.nextQuestionMessageId)), content },
        }) }];
        await runMonitorOnce();
        expect(questionRuntimeMocks.resolveOption).toHaveBeenCalledTimes(allowed ? 1 : 0);
        if (allowed) expect(questionRuntimeMocks.resolveOption).toHaveBeenCalledWith(expect.objectContaining({ questionId, optionValue: expectedAnswer }));
        expect(state.core.channel.inbound.buildContext).not.toHaveBeenCalled();
        expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
        expect(state.upsertPairingRequest).not.toHaveBeenCalled();
        if (!allowed) {
          expect(state.sendMessageZulip).not.toHaveBeenCalled();
          if (!isPoll) expect(state.client.request).not.toHaveBeenCalled();
          expect(state.client.request.mock.calls.filter(([path]) => path === "/submessage")).toHaveLength(0);
        } else if (isPoll) {
          const edits = state.client.request.mock.calls.filter(([path]) => path === "/submessage");
          expect(edits).toHaveLength(1);
          const edit = new URLSearchParams(edits[0][1]!.body);
          expect(JSON.parse(edit.get("content")!)).toEqual({ type: "question", question: `Answered: ${expectedAnswer} by Alice` });
          expect(state.deleteZulipMessage).not.toHaveBeenCalled();
          expect(state.client.request.mock.calls.some(([path]) => path === "/messages")).toBe(false);
        } else {
          await questionRuntimeMocks.registerChannelDelivery.mock.calls[0]![0].finalize("Answered: Production");
          const replacement = new URLSearchParams(state.client.request.mock.calls.find(([path]) => path === "/messages")![1]!.body);
          expect(replacement.get("to")).toBe(dm ? JSON.stringify([sender]) : "debbie");
          if (!dm) expect(replacement.get("topic")).toBe("zulip-plugin-pr");
          expect(state.deleteZulipMessage).toHaveBeenCalledWith(state.client, { messageId: "9100" });
        }
      } finally {
        register.mockRestore();
        zulipQuestionZformStore.clear();
      }
    });
  });

  it.each([
    { dm: true, policy: "pairing" },
    { dm: true, policy: "allowlist" },
    { dm: true, policy: "disabled" },
    { dm: false, policy: "allowlist" },
    { dm: false, policy: "disabled" },
    { dm: false, policy: "open" },
  ])("silently drops unauthorized unknown and malformed controls: $dm/$policy", async ({ dm, policy }) => {
    const { zulipQuestionZformStore } = await import("./question-zform.js");
    zulipQuestionZformStore.clear();
    questionRuntimeMocks.resolveOption.mockClear();
    state.account.config[dm ? "dmPolicy" : "groupPolicy"] = policy;
    state.account.config.allowFrom = ["other@example.test"];
    state.account.config.groupAllowFrom = ["other@example.test"];
    state.upsertPairingRequest.mockResolvedValue({ code: "123456", created: true });
    const intercept = vi.spyOn(zulipQuestionZformStore, "intercept");
    try {
      state.pollResponses = [{ result: "success", events: [
        "ocq1:kDU1R53ZTUJxIiMrjEHqww:0", "ocq1:malformed", "@**Debbie** ocq1:bad:9",
      ].map((content, index) => ({ id: index + 1, type: "message", message: {
        ...(dm ? makePrivateMessage(++state.nextQuestionMessageId) : makeChannelMessage(++state.nextQuestionMessageId)), content,
      } })) }];
      await runMonitorOnce();
      expect(intercept).not.toHaveBeenCalled();
      expect(questionRuntimeMocks.resolveOption).not.toHaveBeenCalled();
      expect(state.sendMessageZulip).not.toHaveBeenCalled();
      expect(state.upsertPairingRequest).not.toHaveBeenCalled();
      expect(state.core.channel.inbound.buildContext).not.toHaveBeenCalled();
      expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
    } finally {
      intercept.mockRestore();
    }
  });

  it.each([
    { content: "2", expired: true },
    { content: "Production", expired: true },
    { content: "Something else", expired: true },
    { content: "Something else", expired: false },
    { content: "Other", expired: false },
  ])("dispatches ordinary poll text after core expiry: $content / expired=$expired", async ({ content, expired }) => {
    const { zulipQuestionZformStore: store } = await import("./question-zform.js");
    store.clear();
    questionRuntimeMocks.resolveOption.mockClear();
    questionRuntimeMocks.registerChannelDelivery.mockClear();
    const sender = "user8@zlp.pubnerd.app";
    state.account.config.allowFrom = [sender];
    state.account.config.groupAllowFrom = [sender];
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    const preparation = store.prepare({ channelData: { askUser: { questionId, optionValues: ["Staging", "Production"] } },
      presentation: { blocks: [{ type: "buttons", buttons: ["Staging", "Production"].map(optionValue => ({
        label: optionValue, action: { type: "question", questionId, optionValue },
      })) }] } }, "poll")!;
    store.register({ preparation, accountId: "default", client: state.client,
      conversation: { kind: "stream", stream: "4", topic: "zulip-plugin-pr" },
      authorizedSenderId: sender, sourceMessageId: "9100", sourceText: preparation.pollContent! });
    try {
      if (expired) await questionRuntimeMocks.registerChannelDelivery.mock.calls[0][0].finalize("Expired");
      state.sendMessageZulip.mockClear();
      state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message",
        message: { ...makeChannelMessage(++state.nextQuestionMessageId), content } }] }];
      await runMonitorOnce();
      expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(1);
      expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
      expect(questionRuntimeMocks.resolveOption).not.toHaveBeenCalled();
      expect(state.sendMessageZulip).not.toHaveBeenCalled();
    } finally {
      store.clear();
    }
  });

  it.each(["> 2", "2"])("holds unsafe choices and throttles notices for 60 seconds: %s", async content => {
    const { zulipQuestionZformStore: store } = await import("./question-zform.js");
    store.clear();
    questionRuntimeMocks.resolveOption.mockClear();
    const sender = "user8@zlp.pubnerd.app";
    state.account.config.allowFrom = [sender];
    state.account.config.groupAllowFrom = [sender];
    state.account.chatmode = "onchar";
    const clock = vi.spyOn(Date, "now");
    let now = Date.now();
    clock.mockImplementation(() => now);
    for (const questionId of ["ask_0123456789abcdef0123456789abcdef", "ask_1123456789abcdef0123456789abcdef"]) {
      const preparation = store.prepare({ channelData: { askUser: { questionId, optionValues: ["Staging", "Production"] } },
        presentation: { blocks: [{ type: "buttons", buttons: ["Staging", "Production"].map(optionValue => ({
          label: optionValue, action: { type: "question", questionId, optionValue },
        })) }] } }, "poll")!;
      store.register({ preparation, accountId: "default", client: state.client,
        conversation: { kind: "stream", stream: "4", topic: "zulip-plugin-pr" },
        authorizedSenderId: sender, sourceMessageId: questionId, sourceText: preparation.pollContent! });
    }
    try {
      for (const [index, elapsed] of [0, 59_999, 1].entries()) {
        now += elapsed;
        state.pollResponses = [{ result: "success", events: [{ id: index + 1, type: "message",
          message: { ...makeChannelMessage(++state.nextQuestionMessageId), content } }] }];
        await runMonitorOnce();
        expect(state.core.channel.inbound.buildContext).not.toHaveBeenCalled();
        expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
        expect(questionRuntimeMocks.resolveOption).not.toHaveBeenCalled();
        expect(state.sendMessageZulip).toHaveBeenCalledTimes(index === 2 ? 2 : 1);
      }
      expect(state.sendMessageZulip.mock.calls[0][1]).toMatch(/rephrase/iu);
    } finally { store.clear(); clock.mockRestore(); }
  });

  it("does not consume the unrelated single-item ordered-list content observed in message 58261", async () => {
    const { zulipQuestionZformStore } = await import("./question-zform.js");
    questionRuntimeMocks.resolveOption.mockClear();
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    const preparation = zulipQuestionZformStore.prepare({
      channelData: { askUser: { questionId, optionValues: ["Staging", "Production"] } },
      presentation: {
        blocks: [
          {
            type: "buttons",
            buttons: [
              { label: "Staging", action: { type: "question", questionId, optionValue: "Staging" } },
              { label: "Production", action: { type: "question", questionId, optionValue: "Production" } },
            ],
          },
        ],
      },
    })!;
    zulipQuestionZformStore.clear();
    expect(
      zulipQuestionZformStore.register({
        preparation,
        accountId: "default",
        conversation: { kind: "stream", stream: "4", topic: "zulip-plugin-pr" },
        authorizedSenderId: "user8@zlp.pubnerd.app",
        sourceMessageId: "58260",
        sourceText: "Which option?",
        client: state.client,
      }),
    ).toBe(true);
    try {
      state.pollResponses = [
        {
          result: "success",
          events: [
            {
              id: 1,
              type: "message",
              message: {
                ...makeChannelMessage(58262),
                content: '<ol start="2"><li>It’s just text.</li></ol>',
              },
            },
          ],
        },
      ];

      await runMonitorOnce();

      expect(questionRuntimeMocks.resolveOption).not.toHaveBeenCalled();
      expect(state.core.channel.inbound.buildContext).toHaveBeenCalledOnce();
      expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledOnce();
    } finally {
      zulipQuestionZformStore.clear();
    }
  });

  it.each([
    {
      label: "private invite-only",
      messageId: 1006,
      subscription: {
        invite_only: true,
        is_web_public: false,
        history_public_to_subscribers: false,
        subscribers: [123, 999, 1000],
      },
      expected: {
        ChannelPrivacy: "private",
        IsPrivateChannel: true,
        InviteOnly: true,
        IsWebPublic: false,
        HistoryPublicToSubscribers: false,
        SubscriberCount: 3,
      },
    },
    {
      label: "public",
      messageId: 1007,
      subscription: {
        invite_only: false,
        is_web_public: true,
        history_public_to_subscribers: true,
        subscribers: [10, 20, 30, 40],
      },
      expected: {
        ChannelPrivacy: "public",
        IsPrivateChannel: false,
        InviteOnly: false,
        IsWebPublic: true,
        HistoryPublicToSubscribers: true,
        SubscriberCount: 4,
      },
    },
  ])("surfaces $label stream metadata from cached subscriptions while keeping ChatType channel", async ({
    messageId,
    subscription,
    expected,
  }) => {
    state.streamSubscriptions = [{ stream_id: 4, name: "debbie", ...subscription }];
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(messageId) }],
      },
    ];

    await runMonitorOnce();

    expect(state.core.channel.inbound.buildContext).toHaveReturnedWith(
      expect.objectContaining({ ChatType: "channel", StreamId: "4", ...expected }),
    );
    expect(fetchZulipStreamMock).not.toHaveBeenCalled();
  });

  it("falls back to unknown stream privacy when metadata lookup fails", async () => {
    state.streamSubscriptions = [];
    state.streamLookups.set("404", new Error("metadata unavailable"));
    state.pollResponses = [
      {
        result: "success",
        events: [
          {
            id: 1,
            type: "message",
            message: {
              ...makeChannelMessage(1008),
              stream_id: 404,
              display_recipient: "missing-private",
            },
          },
        ],
      },
    ];

    await runMonitorOnce();

    expect(fetchZulipStreamMock).toHaveBeenCalledWith(state.client, "404");
    expect(state.core.channel.inbound.buildContext).toHaveReturnedWith(
      expect.objectContaining({
        ChatType: "channel",
        ChannelPrivacy: "unknown",
        IsPrivateChannel: undefined,
        StreamId: "404",
      }),
    );
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it("falls back to temp-file media storage with a sanitized filename when runtime saveMediaBuffer is unavailable", async () => {
    state.extractedUploadUrls = ["https://zlp.pubnerd.app/user_uploads/2/aa/report.pdf"];
    state.downloadedUploads = [
      { buffer: Buffer.from("synthetic pdf"), contentType: "application/pdf", filename: "../evil/name.pdf" },
    ];
    state.core.channel.media = {};
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(1005) }],
      },
    ];

    await runMonitorOnce();

    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledWith(
      expect.objectContaining({
        media: [expect.objectContaining({
          path: expect.stringMatching(/^\/tmp\/zulip-upload-[^/]+\/evil_name\.pdf$/),
          contentType: "application/pdf",
        })],
      }),
    );
  });

  it("downloads Zulip uploads and surfaces saved local media paths to the agent", async () => {
    state.extractedUploadUrls = [
      "https://zlp.pubnerd.app/user_uploads/2/aa/song.mp3",
      "https://zlp.pubnerd.app/user_uploads/2/bb/image.png",
      "https://zlp.pubnerd.app/user_uploads/2/cc/report.pdf",
    ];
    state.downloadedUploads = [
      { buffer: Buffer.from("synthetic mp3"), contentType: "audio/mpeg", filename: "song.mp3" },
      { buffer: Buffer.from("synthetic png"), contentType: "image/png", filename: "image.png" },
      { buffer: Buffer.from("synthetic pdf"), contentType: "application/pdf", filename: "report.pdf" },
    ];
    state.core.channel.media.saveMediaBuffer.mockImplementation(
      async (_buffer: Buffer, contentType: string, _direction: string, _maxBytes: number, filename: string) => ({
        path: `/managed/${filename}`,
        contentType,
      }),
    );
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(1004) }],
      },
    ];

    await runMonitorOnce();

    expect(downloadZulipUploadMock).toHaveBeenCalledWith(
      "https://zlp.pubnerd.app/user_uploads/2/aa/song.mp3",
      "https://zlp.pubnerd.app",
      "fake-auth",
      5 * 1024 * 1024,
    );
    expect(state.core.channel.media.saveMediaBuffer).toHaveBeenCalledTimes(3);
    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledWith(
      expect.objectContaining({
        media: [
          expect.objectContaining({ path: "/managed/song.mp3", contentType: "audio/mpeg" }),
          expect.objectContaining({ path: "/managed/image.png", contentType: "image/png" }),
          expect.objectContaining({ path: "/managed/report.pdf", contentType: "application/pdf" }),
        ],
      }),
    );
  });

  it.each([
    { name: "attachment count", size: 1, calls: 10, lastLimit: 5 * 1024 * 1024 },
    { name: "aggregate bytes", size: 5 * 1024 * 1024, calls: 4, lastLimit: 5 * 1024 * 1024 },
    { name: "partial remaining budget", size: 3 * 1024 * 1024, calls: 7, lastLimit: 2 * 1024 * 1024 },
    { name: "failed transfer budget", size: 2, calls: 4, lastLimit: 5 * 1024 * 1024 },
  ])("stops inbound downloads at the $name limit", async ({ name, size, calls, lastLimit }) => {
    state.extractedUploadUrls = Array.from({ length: 12 }, (_, i) =>
      `https://zlp.pubnerd.app/user_uploads/${i}.bin`);
    state.downloadedUploads = state.extractedUploadUrls.map((_, index) => ({
      buffer: Buffer.alloc(name === "partial remaining budget" && index === 6 ? lastLimit : size),
      contentType: "application/octet-stream", filename: "small.bin",
    }));
    state.core.channel.media.saveMediaBuffer.mockResolvedValue({
      path: "/managed/small.bin", contentType: "application/octet-stream",
    });
    if (name === "failed transfer budget") {
      for (let i = 0; i < calls; i++) {
        downloadZulipUploadMock.mockRejectedValueOnce(new Error("Zulip upload exceeds max size"));
      }
    }
    state.pollResponses = [{ result: "success", events: [
      { id: 1, type: "message", message: makeChannelMessage(98102 + size) },
    ] }];
    await runMonitorOnce();
    expect(downloadZulipUploadMock).toHaveBeenCalledTimes(calls);
    expect(downloadZulipUploadMock.mock.calls.at(-1)).toEqual([
      state.extractedUploadUrls[calls - 1], "https://zlp.pubnerd.app", "fake-auth", lastLimit,
    ]);
    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.objectContaining({ bodyForAgent: expect.stringContaining("Some Zulip attachments were skipped") }),
    }));
  });

  it("stores last-route delivery context for stream-topic messages", async () => {
    state.core.config.session = { store: "/configured/{agentId}/sessions.json" };
    state.core.agent.session.resolveStorePath.mockReturnValue("/resolved/debbie/session-store");
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(1002) }],
      },
    ];

    await runMonitorOnce();

    expect(state.core.agent.session.resolveStorePath).not.toHaveBeenCalled();
    expect(state.core.channel.session.recordInboundSession).not.toHaveBeenCalled();
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      cfg: expect.objectContaining({
        session: { store: "/configured/{agentId}/sessions.json" },
      }),
      route: {
        agentId: "debbie",
        sessionKey: expect.stringMatching(/^agent:debbie:zulip:channel:4:topic:v2:[0-9a-f]{64}$/),
      },
      ctxPayload: expect.objectContaining({
        SessionKey: expect.stringMatching(/^agent:debbie:zulip:channel:4:topic:v2:[0-9a-f]{64}$/),
      }),
      record: {
        updateLastRoute: {
          sessionKey: expect.stringMatching(/^agent:debbie:zulip:channel:4:topic:v2:[0-9a-f]{64}$/),
          channel: "zulip",
          to: "stream:4:zulip-plugin-pr",
          accountId: "default",
          threadId: "zulip-plugin-pr",
        },
        onRecordError: expect.any(Function),
      },
    }));
  });

  it.each([
    {
      label: "sender_email exists",
      messageId: 1100,
      senderEmail: undefined,
      target: "user:user8@zlp.pubnerd.app",
      sessionTail: "user8@zlp\\.pubnerd\\.app",
    },
    {
      label: "sender_email is missing, falling back to sender_id",
      messageId: 1101,
      senderEmail: null,
      target: "user:123",
      sessionTail: "123",
    },
  ])("for private messages, routes to $target in context and last-route when $label", async ({
    messageId,
    senderEmail,
    target,
    sessionTail,
  }) => {
    state.pollResponses = [
      {
        result: "success",
        events: [{
          id: 1,
          type: "message",
          message: senderEmail === undefined
            ? makePrivateMessage(messageId)
            : { ...makePrivateMessage(messageId, ""), sender_email: senderEmail },
        }],
      },
    ];

    await runMonitorOnce();

    expect(state.core.channel.inbound.buildContext).toHaveReturnedWith(
      expect.objectContaining({ To: target, OriginatingTo: target }),
    );
    const ctx = state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mock.calls[0]?.[0]?.ctx;
    expect(ctx).toMatchObject({ ChatType: "direct", To: target });
    expect(ctx).not.toHaveProperty("TopicName");
    const sessionKey = expect.stringMatching(
      new RegExp(`^agent:debbie:zulip:default:direct:account-[0-9a-f]{64}:${sessionTail}$`),
    );
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      route: { agentId: "debbie", sessionKey },
      ctxPayload: expect.objectContaining({ SessionKey: sessionKey }),
      record: {
        updateLastRoute: { sessionKey, channel: "zulip", to: target, accountId: "default" },
        onRecordError: expect.any(Function),
      },
    }));
  });

  it("isolates group DM peers by participant set, not sender, including durable receive", async () => {
    enableDurableInboundJournal();
    state.account.config.dmPolicy = "open";
    state.autoAbort = false;
    Object.assign(state.core.config.channels.zulip, { url: state.account.baseUrl, email: state.account.email, apiKey: "test-key" });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async () => {
      await typingCallbacksMock.mock.calls.at(-1)![0].start();
      return {};
    });
    const group = (id: number, other: number, reverse = false) => {
      const message = makePrivateMessage(id);
      message.display_recipient.push({ id: other, email: `user${other}@test`, full_name: "Other" });
      if (reverse) {
        message.display_recipient.reverse();
        message.sender_id = other;
        message.sender_email = `user${other}@test`;
      }
      return message;
    };
    state.pollResponses = [{ events: [group(9917701, 777), group(9917702, 777, true), group(9917703, 778), makePrivateMessage(9917704)]
      .map((message, index) => ({ id: index + 1, type: "message", message })) }];
    const controller = new AbortController();
    const running = runMonitorOnce(controller);
    try {
      await vi.waitFor(() => expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(4));
    } finally {
      controller.abort();
      await running;
    }
    expect(state.core.channel.routing.resolveAgentRoute.mock.calls.map(([params]) => params.peer)).toEqual([
      { kind: "direct", id: "group:123,777" }, { kind: "direct", id: "group:123,777" },
      { kind: "direct", id: "group:123,778" }, { kind: "direct", id: "user8@zlp.pubnerd.app" },
    ]);
    const contexts = state.core.channel.inbound.dispatch.mock.calls.map(([params]) => params.ctxPayload);
    expect(contexts.map(ctx => ctx.To)).toEqual(["user:group:123,777", "user:group:123,777", "user:group:123,778", "user:user8@zlp.pubnerd.app"]);
    expect(contexts[0].SessionKey).toBe(contexts[1].SessionKey);
    expect(new Set(contexts.map(ctx => ctx.SessionKey)).size).toBe(3);
    const { sendZulipTyping } = await import("./client.js");
    expect(sendZulipTyping).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: "direct", to: [123, 777] }), expect.anything());
  });

  it.each(["ids", "duplicates", "bot", "id-over-email", "missing-self-id"])("canonicalizes group DM %s at the route peer boundary", async variant => {
    const message = makePrivateMessage(9917740 + ["ids", "duplicates", "bot", "id-over-email", "missing-self-id"].indexOf(variant));
    message.display_recipient.push({ id: 777, email: "third@test", full_name: "Third" });
    if (variant === "duplicates") message.display_recipient.push(message.display_recipient[0]);
    if (variant === "bot") message.display_recipient.push({ id: 778, email: "other-bot@test", full_name: "Bot", is_bot: true } as any);
    if (variant === "id-over-email") message.display_recipient[2].email = state.botUser.email;
    if (variant === "missing-self-id") (message.display_recipient[1] as any).id = undefined;
    const inbound = variant === "ids" ? { ...message, display_recipient: "999,777,123,777" } : message;
    state.pollResponses = [{ events: [{ id: 1, type: "message", message: inbound }] }];
    await runMonitorOnce();
    expect(state.core.channel.routing.resolveAgentRoute).toHaveBeenCalledWith(expect.objectContaining({ peer: { kind: "direct", id: variant === "bot" ? "group:123,777,778" : "group:123,777" } }));
    expect(fetchZulipMessagesMock).not.toHaveBeenCalled();
  });

  it("uses identical group DM peers for full objects and ID-only lists including other bots", async () => {
    const objects = makePrivateMessage(9917750);
    objects.display_recipient.push({ id: 777, email: "other-bot@test", full_name: "Other bot", is_bot: true } as any);
    state.pollResponses = [{ events: [objects, { ...objects, id: 9917751, display_recipient: "999,777,123,777" }]
      .map((message, index) => ({ id: index + 1, type: "message", message })) }];
    state.autoAbort = false;
    const controller = new AbortController();
    const running = runMonitorOnce(controller);
    try { await vi.waitFor(() => expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(2)); }
    finally { controller.abort(); await running; }
    expect(state.core.channel.routing.resolveAgentRoute.mock.calls.map(([params]) => params.peer)).toEqual([
      { kind: "direct", id: "group:123,777" }, { kind: "direct", id: "group:123,777" },
    ]);
    const contexts = state.core.channel.inbound.dispatch.mock.calls.map(([params]) => params.ctxPayload);
    expect(contexts.map(ctx => ctx.To)).toEqual(["user:group:123,777", "user:group:123,777"]);
    expect(contexts[0].SessionKey).toBe(contexts[1].SessionKey);
  });

  it("sends group DM placeholders and final replies to the whole group on the wire", async () => {
    const real = await vi.importActual<typeof import("./send.js")>("./send.js");
    const originalRequest = state.client.request.getMockImplementation()!;
    state.client.request.mockImplementation(async (path, options) => path === "/users/me"
      ? { result: "success", user_id: 999, email: state.botUser.email } : originalRequest(path, options));
    state.sendMessageZulip.mockImplementation(real.sendMessageZulip as any);
    state.account.config.thinkingPlaceholder = { enabled: true };
    const sends: URLSearchParams[] = [];
    state.client.fetchImpl.mockImplementation(async (_url, init) => {
      sends.push(new URLSearchParams(String(init?.body)));
      return Response.json({ result: "success", id: 99177 });
    });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "Final answer", channelData: { zulip: {} } });
      return { counts: { final: 1 } };
    });
    const message = makePrivateMessage(9917710);
    message.display_recipient.push({ id: 777, email: "third@test", full_name: "Third" });
    state.pollResponses = [{ events: [{ id: 1, type: "message", message }] }];
    try {
      await runMonitorOnce();
      expect(state.sendMessageZulip).toHaveBeenCalled();
      await expect(state.sendMessageZulip.mock.results[0].value).resolves.toBeDefined();
      expect(sends.map(body => body.get("content"))).toEqual(["Thinking…", "Final answer"]);
      expect(sends.map(body => JSON.parse(body.get("to")!))).toEqual([[123, 777], [123, 777]]);
    } finally { state.client.request.mockImplementation(originalRequest); }
  });

  it.each(["allowlist", "disabled", "pairing"])("authorizes group DM ingress per sender under %s", async dmPolicy => {
    state.account.config.dmPolicy = dmPolicy;
    state.upsertPairingRequest.mockResolvedValue({ code: "123456", created: true });
    state.account.config.allowFrom = ["third@test"];
    const message = makePrivateMessage(9917720 + ["allowlist", "disabled", "pairing"].indexOf(dmPolicy));
    message.display_recipient.push({ id: 777, email: "third@test", full_name: "Third" });
    state.pollResponses = [{ events: [{ id: 1, type: "message", message }] }];
    await runMonitorOnce();
    expect(state.core.channel.routing.resolveAgentRoute).not.toHaveBeenCalled();
    expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
    expect(state.sendMessageZulip.mock.calls.map(([to]) => to)).toEqual(dmPolicy === "pairing" ? ["user:user8@zlp.pubnerd.app"] : []);
  });

  it("replays a group DM with its participant peer and completes its durable receipt once", async () => {
    enableDurableInboundJournal();
    const api = await import("./durable-receive.js");
    const message = makePrivateMessage(9917730);
    message.display_recipient.push({ id: 777, email: "third@test", full_name: "Third" });
    const journal = api.createZulipDurableInboundReceiveJournal("default", testDurableIdentity());
    const id = api.createZulipDurableInboundMessageId({ accountId: "default", identity: testDurableIdentity(), messageId: String(message.id) });
    await journal.accept(id, { message: api.serializeZulipDurableInboundMessage(message), receivedAt: Date.now() });
    await runMonitorOnce();
    expect(state.core.channel.routing.resolveAgentRoute).toHaveBeenCalledWith(expect.objectContaining({ peer: { kind: "direct", id: "group:123,777" } }));
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledWith(expect.objectContaining({ ctxPayload: expect.objectContaining({ To: "user:group:123,777", SessionKey: expect.stringMatching(/:group:123,777$/) }) }));
    expect(await journal.pending()).toEqual([]);
    expect(await journal.accept(id, { message, receivedAt: Date.now() })).toMatchObject({ kind: "completed" });
    state.pollResponses = [{ events: [{ id: 2, type: "message", message }] }];
    await runMonitorOnce();
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(1);
  });

  it("uses effective connection overrides to isolate private-message sessions", async () => {
    const { buildZulipDirectSessionKey } = await import("../session-conversation.js");
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 1, type: "message", message: makePrivateMessage(1102) }],
      },
    ];

    await runMonitorOnce(new AbortController(), undefined, {
      baseUrl: "https://override-realm.example.test",
      email: "override-bot@example.test",
    });

    const expectedSessionKey = buildZulipDirectSessionKey({
      agentId: "debbie",
      accountId: "default",
      baseUrl: "https://override-realm.example.test",
      botIdentity: "override-bot@example.test",
      senderIdentity: "user8@zlp.pubnerd.app",
    });
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      route: { agentId: "debbie", sessionKey: expectedSessionKey },
      ctxPayload: expect.objectContaining({ SessionKey: expectedSessionKey }),
      record: {
        updateLastRoute: {
          sessionKey: expectedSessionKey,
          channel: "zulip",
          to: "user:user8@zlp.pubnerd.app",
          accountId: "default",
        },
        onRecordError: expect.any(Function),
      },
    }));
  });

  it.each([
    { label: "drops a topic outside the global filter", messageId: 1200, topicConfig: { topics: ["allowed-topic"] }, dispatches: 0 },
    {
      label: "drops a topic outside a stream-scoped filter that overrides a wildcard global filter",
      messageId: 1202,
      topicConfig: { topics: ["*"], streamTopics: { "4": ["another-topic"] } },
      dispatches: 0,
    },
    {
      label: "matches global and stream-scoped filters with case and whitespace normalization",
      messageId: 1201,
      topicConfig: {
        topics: ["  ZULIP-PLUGIN-PR  "],
        streamTopics: { "  DEBBIE  ": ["  Zulip-Plugin-PR  "] },
      },
      dispatches: 1,
    },
    {
      label: "treats empty and wildcard stream-scoped filters as unrestricted",
      messageId: 1203,
      topicConfig: { streamTopics: { debbie: [], "4": ["*"] } },
      dispatches: 1,
    },
  ])("stream topic filters: $label", async ({ messageId, topicConfig, dispatches }) => {
    state.account.config = { ...state.account.config, ...topicConfig };
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(messageId) }],
      },
    ];

    await runMonitorOnce();

    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(dispatches);
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(dispatches);
  });

  it("does not pace rejected public-stream traffic ahead of an eligible DM", async () => {
    state.account.config = {
      ...state.account.config,
      streams: ["debbie"],
    };
    const unrelatedEvents = Array.from({ length: 20 }, (_, index) => ({
      id: index + 1,
      type: "message",
      message: {
        ...makeChannelMessage(4000 + index),
        stream_id: 100 + index,
        display_recipient: `unrelated-${index}`,
      },
    }));
    state.pollResponses = [{
      result: "success",
      events: [
        ...unrelatedEvents,
        { id: 21, type: "message", message: makePrivateMessage(4020) },
      ],
    }];

    await runMonitorOnce();

    expect(fetchZulipStreamMock).not.toHaveBeenCalled();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(
      1,
    );
    expect(state.core.channel.inbound.buildContext).toHaveReturnedWith(
      expect.objectContaining({ ChatType: "direct" }),
    );
  });

  it("drops disabled stream overrides before durable acceptance or observable inbound work", async () => {
    enableDurableInboundJournal();
    state.account.config = {
      ...state.account.config,
      streams: ["*"],
      streamOverrides: { debbie: { enabled: false } },
      reactions: { enabled: true },
    };
    state.extractedUploadUrls = ["https://zlp.pubnerd.app/user_uploads/2/aa/report.pdf"];
    state.pollResponses = [{
      result: "success",
      events: [{ id: 1, type: "message", message: makeChannelMessage(1210) }],
    }];

    await runMonitorOnce();

    expect(extractZulipUploadUrlsMock).not.toHaveBeenCalled();
    expect(downloadZulipUploadMock).not.toHaveBeenCalled();
    expect(state.addZulipReaction).not.toHaveBeenCalled();
    expect(typingCallbacksMock).not.toHaveBeenCalled();
    expect(state.core.channel.activity.record).not.toHaveBeenCalled();
    expect(state.core.channel.inbound.buildContext).not.toHaveBeenCalled();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
    for (const store of state.durableStores.values()) {
      await expect(store.entries()).resolves.toEqual([]);
    }
  });

  it.each([
    { label: "bare name", content: "<p>Debbie is useful</p>", flags: [], admitted: false },
    { label: "name suffix", content: "<p>@DebbieSuffix hello</p>", flags: [], admitted: false },
    { label: "inline code", content: "<p><code>@DebbieSuffix</code> is not a mention</p>", flags: [], admitted: false },
    { label: "email-like text", content: "<p>mail me at x@DebbieSuffix.example</p>", flags: [], admitted: false },
    { label: "another user with the same name", content: '<p><span class="user-mention" data-user-id="998">@Debbie</span> hello</p>', flags: [], admitted: false },
    { label: "native bot mention", content: '<p><span class="user-mention" data-user-id="999">@Debbie</span> hello</p>', flags: ["mentioned"], admitted: true },
    { label: "raw Markdown bot mention", content: "@**Debbie|999** hello", flags: ["mentioned"], admitted: true },
    { label: "renamed bot mention", content: "@**Previous name|999** hello", flags: ["mentioned"], admitted: true },
    ...["all", "everyone", "topic"].map(name => ({
      label: "wildcard @" + name, content: "@**" + name + "** hello",
      flags: ["wildcard_mentioned", name === "topic" ? "topic_wildcard_mentioned" : "stream_wildcard_mentioned"], admitted: false,
    })),
  ])("requires native mention metadata: $label", async ({ label, content, flags, admitted }) => {
    state.account.requireMention = true;
    state.core.channel.groups.resolveRequireMention.mockImplementation(({ requireMentionOverride }) => requireMentionOverride);
    state.pollResponses = [{ result: "success", events: [{
      id: 1, type: "message", flags, message: { ...makeChannelMessage(98100), id: "mention-" + label, content },
    }] }];

    await runMonitorOnce();

    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(admitted ? 1 : 0);
  });

  it.each(["configured regex", "onchar"])("preserves %s mention-gate triggers", async trigger => {
    state.account.requireMention = true;
    state.core.channel.groups.resolveRequireMention.mockImplementation(({ requireMentionOverride }) => requireMentionOverride);
    const content = trigger === "onchar" ? "! hello" : "assistant: hello";
    if (trigger === "onchar") {
      state.account.chatmode = "onchar";
    } else {
      const patterns = [/^assistant:/i];
      state.core.channel.mentions.buildMentionRegexes.mockReturnValue(patterns);
      state.core.channel.mentions.matchesMentionPatterns.mockImplementation((text, regexes) => regexes.some(regex => regex.test(text)));
    }
    state.pollResponses = [{ result: "success", events: [{
      id: 1, type: "message", flags: [], message: { ...makeChannelMessage(98200 + content.length), content },
    }] }];

    await runMonitorOnce();

    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(1);
    if (trigger === "configured regex") {
      expect(state.core.channel.mentions.matchesMentionPatterns).toHaveBeenCalledWith(content, [/^assistant:/i]);
    }
  });

  it("drops mention-gated stream messages before durable acceptance or attachment work", async () => {
    enableDurableInboundJournal();
    state.account.requireMention = false;
    state.account.config = {
      ...state.account.config,
      streamOverrides: { "4": { requireMention: true } },
      reactions: { enabled: true },
    };
    state.core.channel.groups.resolveRequireMention.mockImplementation(
      ({ requireMentionOverride }: { requireMentionOverride?: boolean }) =>
        requireMentionOverride ?? false,
    );
    state.extractedUploadUrls = ["https://zlp.pubnerd.app/user_uploads/2/aa/report.pdf"];
    state.pollResponses = [{
      result: "success",
      events: [{ id: 1, type: "message", message: makeChannelMessage(1213) }],
    }];

    await runMonitorOnce();

    expect(extractZulipUploadUrlsMock).not.toHaveBeenCalled();
    expect(downloadZulipUploadMock).not.toHaveBeenCalled();
    expect(state.core.channel.media.saveMediaBuffer).not.toHaveBeenCalled();
    expect(state.addZulipReaction).not.toHaveBeenCalled();
    expect(typingCallbacksMock).not.toHaveBeenCalled();
    expect(state.core.channel.activity.record).not.toHaveBeenCalled();
    expect(state.core.channel.routing.resolveAgentRoute).not.toHaveBeenCalled();
    expect(state.core.channel.inbound.buildContext).not.toHaveBeenCalled();
    expect(state.core.channel.session.recordInboundSession).not.toHaveBeenCalled();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
    for (const store of state.durableStores.values()) {
      await expect(store.entries()).resolves.toEqual([]);
    }
  });

  it.each([
    { label: "explicitly disabled", requireMention: false, expectedDispatches: 1, messageId: 3101 },
    { label: "explicitly enabled", requireMention: true, expectedDispatches: 0, messageId: 3102 },
    { label: "inherited", requireMention: undefined, expectedDispatches: 0, messageId: 3103 },
  ])(
    "applies onchar gating when per-stream mention policy is $label",
    async ({ requireMention, expectedDispatches, messageId }) => {
      state.account.chatmode = "onchar";
      state.account.config = {
        ...state.account.config,
        streamOverrides: {
          debbie: requireMention === undefined ? {} : { requireMention },
        },
      };
      state.core.channel.groups.resolveRequireMention.mockImplementation(
        ({ requireMentionOverride }: { requireMentionOverride?: boolean }) =>
          requireMentionOverride ?? false,
      );
      state.pollResponses = [{
        result: "success",
        events: [{ id: 1, type: "message", message: makeChannelMessage(messageId) }],
      }];

      await runMonitorOnce();

      expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher)
        .toHaveBeenCalledTimes(expectedDispatches);
    },
  );

  it.each([
    { accountMode: "oncall", mode: "onmessage", content: "hello", expected: 1 },
    { accountMode: "onmessage", mode: "oncall", content: "hello", expected: 0 },
    { accountMode: "onmessage", mode: "onchar", content: "hello", expected: 0 },
    { accountMode: "oncall", mode: "onchar", content: "$ hello", expected: 1 },
    { accountMode: "onchar", mode: "onchar", content: "! hello", expected: 0 },
    { accountMode: "onchar", mode: "onmessage", content: "hello", expected: 1 },
  ])("stream chatmode $accountMode -> $mode: $content", async ({ accountMode, mode, content, expected }) => {
    state.account.chatmode = accountMode;
    state.account.requireMention = accountMode !== "onmessage";
    state.account.oncharPrefixes = ["!"];
    state.account.config.streamOverrides = { "4": { chatmode: mode, oncharPrefixes: ["$"] } };
    state.core.channel.groups.resolveRequireMention.mockImplementation(
      ({ requireMentionOverride }) => requireMentionOverride ?? false,
    );
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message",
      message: { ...makeChannelMessage(3190 + ["oncall", "onmessage", "onchar"].indexOf(accountMode) * 10 + ["oncall", "onmessage", "onchar"].indexOf(mode)), content },
    }] }];
    await runMonitorOnce();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(expected);
    if (expected && mode === "onchar") {
      expect(state.core.channel.inbound.buildContext).toHaveReturnedWith(expect.objectContaining({ Body: expect.not.stringContaining("$") }));
    }
  });

  describe("sticky engagement ingress", () => {
    let nextId = 98710000;
    const sender = "user8@zlp.pubnerd.app";
    function configure(config: Record<string, unknown> = {}) {
      state.account.requireMention = true;
      state.account.chatmode = "oncall";
      state.account.oncharPrefixes = ["!"];
      state.account.config = { ...state.account.config, groupPolicy: "allowlist", groupAllowFrom: [sender, "bob@example.test"],
        engagement: { enabled: true, ...config } };
      state.core.channel.groups.resolveRequireMention.mockImplementation(({ requireMentionOverride }) => requireMentionOverride);
    }
    async function sequence(steps: Array<{ content: string; dispatches: number; elapsed?: number; patch?: Record<string, unknown>; event?: Record<string, unknown>; before?: () => void | Promise<void> }>) {
      const poll = getZulipEventsWithRetryMock.getMockImplementation()!;
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      let expected = 0;
      const waitForDispatches = async () => {
        for (let attempt = 0; attempt < 100 && state.core.channel.inbound.dispatch.mock.calls.length !== expected; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (state.core.channel.inbound.dispatch.mock.calls.length !== expected) state.abortController?.abort();
        expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(expected);
      };
      for (const step of steps) {
        getZulipEventsWithRetryMock.mockImplementationOnce(async () => {
          await waitForDispatches();
          now += step.elapsed ?? 0;
          await step.before?.();
          expected = step.dispatches;
          return { result: "success", events: [{ id: ++nextId, ...(step.event ?? { type: "message", message: {
            ...makeChannelMessage(nextId), timestamp: Math.floor(now / 1000), content: step.content, ...(step.patch ?? {}),
          } }), }] };
        });
      }
      getZulipEventsWithRetryMock.mockImplementationOnce(async () => {
        await waitForDispatches();
        state.abortController?.abort();
        return { result: "success", events: [] };
      });
      try { await runMonitorOnce(); }
      finally {
        clock.mockRestore();
        getZulipEventsWithRetryMock.mockReset().mockImplementation(poll);
      }
      expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(expected);
    }
    it.each(["oncall", "onchar", "stream-onchar"])("follows addressed topics and resets the idle TTL: %s", async mode => {
      configure();
      if (mode === "onchar") state.account.chatmode = "onchar";
      if (mode === "stream-onchar") state.account.config.streamOverrides = { "4": { chatmode: "onchar", oncharPrefixes: ["$"] } };
      await sequence([
        { content: "unaddressed", dispatches: 0 },
        { content: mode === "stream-onchar" ? "$ hello" : mode === "onchar" ? "! hello" : "hello", patch: mode === "oncall" ? { flags: ["mentioned"] } : {}, dispatches: 1 },
        { content: "follow up", elapsed: 29 * 60_000, dispatches: 2 },
        { content: "another follow up", elapsed: 29 * 60_000, dispatches: 3 },
        { content: "expired", elapsed: 30 * 60_000, dispatches: 3 },
      ]);
    });
    it("opens engagement before the addressing turn finishes durable admission", async () => {
      configure();
      enableDurableInboundJournal();
      state.autoAbort = false;
      const controller = new AbortController();
      const queue = state.core.state.openChannelIngressQueue({ accountId: "default" });
      const enqueue = queue.enqueue.getMockImplementation()!;
      let release!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      let entered!: () => void;
      const admissionStarted = new Promise<void>(resolve => { entered = resolve; });
      queue.enqueue.mockImplementationOnce(async (...args: any[]) => {
        entered();
        await blocked;
        return enqueue(...args);
      });
      const addressed = { ...makeChannelMessage(++nextId), flags: ["mentioned"] };
      const followup = makeChannelMessage(++nextId);
      state.pollResponses = [{ events: [addressed, followup].map((message, index) => ({ id: index + 1, type: "message", message })) }];
      const running = runMonitorOnce(controller);
      try {
        await admissionStarted;
        await vi.waitFor(() => expect(state.core.channel.groups.resolveRequireMention).toHaveBeenCalledTimes(2));
        expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
        release();
        await vi.waitFor(() => expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(2));
        expect(state.core.channel.inbound.dispatch.mock.calls.map(([input]) => input.ctxPayload.MessageSid))
          .toEqual(expect.arrayContaining([String(addressed.id), String(followup.id)]));
      } finally {
        release();
        controller.abort();
        await running;
      }
    });
    it.each(["stop", "expiry"])("durable retries cannot reopen engagement after %s", async closure => {
      configure({ idleTtlMinutes: 1 });
      const { createZulipDurableInboundMessageId } = await import("./durable-receive.js");
      const id = ++nextId;
      const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(), accountId: "default", messageId: String(id) });
      enableDurableInboundJournal({ completedLookupFailureIds: [durableId] });
      let releaseReplay!: () => void;
      const replayAllowed = new Promise<void>(resolve => { releaseReplay = resolve; });
      fetchZulipStreamMock.mockImplementationOnce(async () => {
        await replayAllowed;
        return { id: "4", name: "debbie" };
      });
      const patch = { id, flags: ["mentioned"], timestamp: Math.floor(Date.now() / 1000) };
      try {
        await sequence([
          { content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 },
          { content: "retry address", patch, dispatches: 1 },
          { content: closure === "stop" ? "/unlisten" : "expired", elapsed: closure === "stop" ? 1000 : 60_000, dispatches: 1 },
          { content: "release replay", dispatches: 2, before: releaseReplay },
          { content: "must remain closed", dispatches: 2 },
        ]);
        expect(fetchZulipStreamMock).toHaveBeenCalledWith(state.client, "4");
      } finally { releaseReplay(); }
    });
    it.each(["stop", "expiry"])("stale live redelivery cannot reopen engagement after %s", async closure => {
      configure({ idleTtlMinutes: 1 });
      enableDurableInboundJournal();
      const id = ++nextId;
      const patch = { id, flags: ["mentioned"], timestamp: Math.floor(Date.now() / 1000) };
      await sequence([
        { content: "hello", patch, dispatches: 1 },
        { content: closure === "stop" ? "/unlisten" : "expired", elapsed: closure === "stop" ? 0 : 60_000, dispatches: 1 },
        { content: "duplicate hello", patch, dispatches: 1 },
        { content: "must remain closed", dispatches: 1 },
        { content: "old address with unseen ID", patch: { flags: ["mentioned"], timestamp: patch.timestamp - 1 }, dispatches: 2 },
        { content: "still closed", dispatches: 2 },
      ]);
    });

    it.each(["deferred", "duplicate"])("closes engagement even when stop admission is %s", async admission => {
      configure();
      enableDurableInboundJournal();
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      state.autoAbort = false;
      const controller = new AbortController();
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      const poll = getZulipEventsWithRetryMock.getMockImplementation()!;
      const queue = state.core.state.openChannelIngressQueue({ accountId: "default" });
      const enqueue = queue.enqueue.getMockImplementation()!;
      let stopAdmissions = 0;
      queue.enqueue.mockImplementation(async (...args: any[]) => {
        if (args[1]?.message?.content !== "/unlisten") return enqueue(...args);
        stopAdmissions++;
        if (admission === "deferred") throw new Error("stop admission unavailable");
        const result = await enqueue(...args);
        return { ...result, kind: "pending", duplicate: true };
      });
      const messages = [
        { ...makeChannelMessage(++nextId), flags: ["mentioned"] },
        { ...makeChannelMessage(++nextId), content: "/unlisten" },
        { ...makeChannelMessage(++nextId), content: "must remain closed" },
      ].map(message => ({ ...message, timestamp: Math.floor(Date.now() / 1000) }));
      for (const message of messages) {
        getZulipEventsWithRetryMock.mockImplementationOnce(async () => ({ events: [{ id: message.id, type: "message", message }] }));
      }
      getZulipEventsWithRetryMock.mockImplementationOnce(async () => { controller.abort(); return { events: [] }; });
      let done = false;
      const running = runMonitorOnce(controller, runtime).finally(() => { done = true; });
      try {
        await pumpUntil(() => done);
        await running;
        expect(stopAdmissions).toBe(1);
        if (admission === "deferred") expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("durable inbound deferred"));
        expect(state.core.channel.inbound.dispatch.mock.calls.map(([input]) => input.ctxPayload.MessageSid))
          .toEqual([String(messages[0].id)]);
      } finally {
        controller.abort();
        await running;
        getZulipEventsWithRetryMock.mockReset().mockImplementation(poll);
        vi.useRealTimers();
      }
    });
    it("an older replayed stop does not close a newer window", async () => {
      configure();
      const { createZulipDurableInboundMessageId } = await import("./durable-receive.js");
      const stopId = ++nextId;
      const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(), accountId: "default", messageId: String(stopId) });
      enableDurableInboundJournal({ completedLookupFailureIds: [durableId] });
      let releaseReplay!: () => void;
      const replayAllowed = new Promise<void>(resolve => { releaseReplay = resolve; });
      fetchZulipStreamMock.mockImplementationOnce(async () => { await replayAllowed; return { id: "4", name: "debbie" }; });
      const queue = state.core.state.openChannelIngressQueue({ accountId: "default" });
      const complete = queue.complete.getMockImplementation()!;
      let completed!: () => void;
      const replayCompleted = new Promise<void>(resolve => { completed = resolve; });
      queue.complete.mockImplementation(async (...args: any[]) => {
        const result = await complete(...args);
        if (args[0] === durableId) completed();
        return result;
      });
      try {
        await sequence([
          { content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 },
          { content: "/unlisten", patch: { id: stopId }, elapsed: 1000, dispatches: 1 },
          { content: "new address", patch: { flags: ["mentioned"] }, elapsed: 1000, dispatches: 2 },
          { content: "release replay", patch: { subject: "other topic" }, dispatches: 2, before: releaseReplay },
          { content: "new window still open", dispatches: 3, before: async () => { await replayCompleted; } },
        ]);
      } finally { releaseReplay(); }
    });
    it("an older unseen live stop does not close a newer window", async () => {
      configure();
      const oldTimestamp = Math.floor(Date.now() / 1000);
      await sequence([
        { content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 },
        { content: "/unlisten", elapsed: 1000, dispatches: 1 },
        { content: "new address", patch: { flags: ["mentioned"] }, elapsed: 1000, dispatches: 2 },
        { content: "/unlisten", patch: { timestamp: oldTimestamp }, dispatches: 2 },
        { content: "new window still open", dispatches: 3 },
      ]);
    });
    it("an unauthorized sender cannot end another participant's engagement", async () => {
      configure();
      await sequence([
        { content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 },
        { content: "/unlisten", patch: { sender_id: 666, sender_email: "stranger@example.test" }, dispatches: 1 },
        { content: "still following", dispatches: 2 },
      ]);
    });
    it("does not treat /unlisten now as the exact stop command", async () => {
      configure();
      await sequence([
        { content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 },
        { content: "/unlisten now", dispatches: 2 },
        { content: "still following", dispatches: 3 },
      ]);
    });

    it.each([-5, 5])("uses Zulip message time for stop guards with host skew %s seconds", async skew => {
      configure();
      const zulipTime = Math.floor(Date.now() / 1000) - skew;
      await sequence([
        { content: "hello", patch: { flags: ["mentioned"], timestamp: zulipTime }, dispatches: 1 },
        { content: "/unlisten", patch: { timestamp: zulipTime }, elapsed: 1000, dispatches: 1 },
        { content: "closed", patch: { timestamp: zulipTime }, dispatches: 1 },
        { content: "old address", patch: { flags: ["mentioned"], timestamp: zulipTime - 1 }, dispatches: 2 },
        { content: "still closed", patch: { timestamp: zulipTime }, dispatches: 2 },
        { content: "new address in the same Zulip second", patch: { flags: ["mentioned"], timestamp: zulipTime }, dispatches: 3 },
        { content: "new window", patch: { timestamp: zulipTime }, dispatches: 4 },
      ]);
    });
    it.each([-5, 5])("uses the last Zulip message time at idle expiry with host skew %s seconds", async skew => {
      configure({ idleTtlMinutes: 1 });
      const zulipTime = Math.floor(Date.now() / 1000) - skew;
      await sequence([
        { content: "hello", patch: { flags: ["mentioned"], timestamp: zulipTime }, dispatches: 1 },
        { content: "expired", elapsed: 60_000, dispatches: 1 },
        { content: "later Zulip address received late", patch: { flags: ["mentioned"], timestamp: zulipTime + 1 }, dispatches: 2 },
        { content: "new window", patch: { timestamp: zulipTime + 1 }, dispatches: 3 },
      ]);
    });
    it("accepts a same-Zulip-second stop when opening is processed in a later host second", async () => {
      configure();
      const zulipTime = Math.floor(Date.now() / 1000) - 1;
      await sequence([
        { content: "hello", patch: { flags: ["mentioned"], timestamp: zulipTime }, dispatches: 1 },
        { content: "/unlisten", patch: { timestamp: zulipTime }, dispatches: 1 },
        { content: "closed", dispatches: 1 },
      ]);
    });
    it.each([undefined, null, Number.NaN, Number.POSITIVE_INFINITY])("a live authorized stop closes without a usable timestamp: %s", async timestamp => {
      configure();
      await sequence([
        { content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 },
        { content: "/unlisten", patch: { timestamp }, dispatches: 1 },
        { content: "closed", dispatches: 1 },
      ]);
    });

    it.each(["direct", "group"])("keeps %s DMs exempt from sticky engagement", async kind => {
      configure();
      state.account.chatmode = "onchar";
      const recipients = makePrivateMessage(++nextId).display_recipient;
      if (kind === "group") recipients.push({ id: 777, email: "other@example.test", full_name: "Other" });
      const patch = { type: "private", display_recipient: recipients };
      await sequence([
        { content: "! hello", patch, dispatches: 1 },
        { content: "unprefixed followup", patch, dispatches: 1 },
      ]);
      const peer = kind === "group" ? "group:123,777" : sender;
      expect(state.core.channel.routing.resolveAgentRoute).toHaveBeenCalledWith(expect.objectContaining({
        peer: { kind: "direct", id: peer },
      }));
      expect(state.core.channel.inbound.dispatch.mock.calls[0][0].ctxPayload).toMatchObject({
        ChatType: "direct", To: `user:${peer}`,
      });
    });

    it("is disabled by default", async () => {
      configure();
      delete state.account.config.engagement;
      await sequence([{ content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 }, { content: "follow up", dispatches: 1 }]);
    });
    it("does not start engagement on unaddressed onmessage traffic", async () => {
      configure();
      state.account.requireMention = false;
      state.account.chatmode = "onmessage";
      await sequence([
        { content: "ordinary traffic", dispatches: 1 },
        { content: "now mention-gated", dispatches: 1, before: () => { state.account.requireMention = true; state.account.chatmode = "oncall"; } },
      ]);
    });
    it("resets engagement when the monitor restarts", async () => {
      configure();
      await sequence([{ content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 }]);
      state.core.channel.inbound.dispatch.mockClear();
      await sequence([{ content: "after restart", dispatches: 0 }]);
    });
    it("keeps topics and streams isolated and allows another authorized topic participant", async () => {
      configure();
      await sequence([
        { content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 },
        { content: "other topic", patch: { subject: "different" }, dispatches: 1 },
        { content: "other stream", patch: { stream_id: 5 }, dispatches: 1 },
        { content: "same topic", patch: { sender_id: 124, sender_email: "bob@example.test", subject: "ZULIP-PLUGIN-PR" }, dispatches: 2 },
      ]);
    });
    it("scopes sender engagement within the same topic", async () => {
      configure({ scope: "sender" });
      await sequence([
        { content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 },
        { content: "bob", patch: { sender_id: 124, sender_email: "bob@example.test" }, dispatches: 1 },
        { content: "different topic", patch: { subject: "different" }, dispatches: 1 },
        { content: "follow up", dispatches: 2 },
      ]);
    });
    it("unauthorized senders neither start nor refresh engagement", async () => {
      configure({ idleTtlMinutes: 1 });
      const stranger = { sender_id: 666, sender_email: "stranger@example.test" };
      await sequence([
        { content: "hello", patch: { ...stranger, flags: ["mentioned"] }, dispatches: 0 },
        { content: "not engaged", dispatches: 0 },
        { content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 },
        { content: "unauthorized followup", patch: stranger, elapsed: 59_000, dispatches: 1 },
        { content: "expired", elapsed: 1000, dispatches: 1 },
      ]);
    });
    it("ends early on an exact /unlisten without dispatching the stop message", async () => {
      configure();
      await sequence([
        { content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 },
        { content: "/UnLiStEn", dispatches: 1 },
        { content: "no longer followed", dispatches: 1 },
        { content: "hello again", patch: { flags: ["mentioned"] }, dispatches: 2 },
        { content: "followed again", dispatches: 3 },
      ]);
    });
    it("still enforces current group policy on engaged followups", async () => {
      configure();
      await sequence([
        { content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 },
        { content: "disabled", dispatches: 1, before: () => { state.account.config.groupPolicy = "disabled"; } },
        { content: "revoked", dispatches: 1, before: () => { state.account.config.groupPolicy = "allowlist"; state.account.config.groupAllowFrom = ["other@example.test"]; } },
      ]);
    });
    it.each([false, true])("question controls cannot refresh engagement, including admission finalization: %s", async finalizeDuringAdmission => {
      configure({ idleTtlMinutes: 1 });
      enableDurableInboundJournal();
      state.core.channel.commands.shouldHandleTextCommands.mockReturnValue(true);
      state.account.config.allowFrom = [sender];
      const { zulipQuestionZformStore: store } = await import("./question-zform.js");
      store.clear();
      questionRuntimeMocks.registerChannelDelivery.mockClear();
      questionRuntimeMocks.resolveOption.mockReset().mockResolvedValue({ status: "answered" });
      const questionId = "ask_0123456789abcdef0123456789abcdef";
      const preparation = store.prepare({ channelData: { askUser: { questionId, optionValues: ["Staging", "Production"] } },
        presentation: { blocks: [{ type: "buttons", buttons: ["Staging", "Production"].map(optionValue => ({
          label: optionValue, action: { type: "question", questionId, optionValue },
        })) }] } }, "poll")!;
      store.register({ preparation, accountId: "default", client: state.client,
        conversation: { kind: "stream", stream: "4", topic: "zulip-plugin-pr" },
        authorizedSenderId: sender, sourceMessageId: "9100", sourceText: preparation.pollContent! });
      const intercept = vi.spyOn(store, "intercept");
      try {
        await sequence([
          { content: "hello", patch: { flags: ["mentioned"] }, dispatches: 1 },
          { content: "2", elapsed: 59_000, dispatches: 1, before: () => {
            if (!finalizeDuringAdmission) return;
            const queue = state.core.state.openChannelIngressQueue({ accountId: "default" });
            const enqueue = queue.enqueue.getMockImplementation()!;
            queue.enqueue.mockImplementationOnce(async (...args: any[]) => {
              await questionRuntimeMocks.registerChannelDelivery.mock.calls[0][0].finalize("Expired");
              vi.mocked(Date.now).mockReturnValue(Date.now() + 1000);
              return enqueue(...args);
            });
          } },
          { content: "expired followup", elapsed: 1000, dispatches: 1 },
        ]);
        expect(intercept).toHaveResolvedWith(expect.objectContaining({ recognized: !finalizeDuringAdmission }));
        expect(questionRuntimeMocks.resolveOption).toHaveBeenCalledTimes(finalizeDuringAdmission ? 0 : 1);
      } finally { intercept.mockRestore(); store.clear(); }
    });
    it("reaction continuations can follow engagement but never start or refresh it", async () => {
      configure({ idleTtlMinutes: 1 });
      state.account.config.streamOverrides = { "4": { chatmode: "onchar", oncharPrefixes: ["$"] } };
      enableDurableInboundJournal();
      state.account.config.reactionTriggers = { enabled: true };
      const targetId = 98719999;
      state.client.request.mockImplementation(async (path: string) => {
        if (path === "/users/123") return { result: "success", user: { user_id: 123, email: sender, is_bot: false } };
        if (path === "/users/666") return { result: "success", user: { user_id: 666, email: "stranger@example.test", is_bot: false } };
        if (path.split("?")[0] === `/messages/${targetId}`) return { result: "success", message: { ...makeChannelMessage(targetId), sender_id: 999 } };
        throw new Error(`Unexpected request ${path}`);
      });
      const reaction = (user_id: number) => ({ type: "reaction", op: "add", user_id,
        message_id: targetId, emoji_name: "fast_forward", emoji_code: "23e9", reaction_type: "unicode_emoji" });
      await sequence([
        { content: "", event: reaction(123), dispatches: 0 },
        { content: "not engaged", dispatches: 0 },
        { content: "$ hello", dispatches: 1 },
        { content: "", event: reaction(123), elapsed: 59_000, dispatches: 2 },
        { content: "not extended by reaction", elapsed: 1000, dispatches: 2 },
        { content: "", event: reaction(666), elapsed: 59_000, dispatches: 2 },
        { content: "expired", elapsed: 1000, dispatches: 2 },
      ]);
    });
  });

  it("preserves onchar gating for DMs and its authorized control-command bypass", async () => {
    state.account.chatmode = "onchar";
    state.account.config = {
      ...state.account.config,
      dmPolicy: "pairing",
      groupAllowFrom: ["user8@zlp.pubnerd.app"],
    };
    state.pairingAllowFrom = ["user8@zlp.pubnerd.app"];
    state.pollResponses = [{
      result: "success",
      events: [{ id: 1, type: "message", message: makePrivateMessage(3104) }],
    }];

    await runMonitorOnce();

    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();

    state.core.channel.commands.shouldHandleTextCommands.mockReturnValue(true);
    state.core.channel.text.hasControlCommand.mockReturnValue(true);
    state.pollResponses = [{
      result: "success",
      events: [{
        id: 2,
        type: "message",
        message: { ...makeChannelMessage(3105), content: "/status" },
      }],
    }];

    await runMonitorOnce();

    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it("broadens initial and replacement queues when overrides can enable other streams", async () => {
    state.account.streams = ["debbie"];
    state.account.config = {
      ...state.account.config,
      streams: ["debbie"],
      streamOverrides: { random: { enabled: true } },
    };
    state.pollResponses = [
      { result: "error", code: "BAD_EVENT_QUEUE_ID", msg: "expired" },
      { result: "success", events: [] },
    ];

    await runMonitorOnce();

    expect(registerZulipQueueMock).toHaveBeenCalledTimes(2);
    for (const call of registerZulipQueueMock.mock.calls) {
      expect(call[1]).toEqual({ eventTypes: ["message", "reaction"], streams: ["*"] });
    }
  });

  it("keeps configured registration streams when an enabled override is already covered", async () => {
    state.account.streams = ["general"];
    state.account.config = {
      ...state.account.config,
      streams: ["general"],
      streamOverrides: { GENERAL: { enabled: true } },
    };

    await runMonitorOnce();

    expect(registerZulipQueueMock).toHaveBeenCalledWith(
      state.client,
      { eventTypes: ["message", "reaction"], streams: ["general"] },
      "default",
    );
  });

  it("lets an id override win over a normalized name override for mention and topics", async () => {
    state.account.requireMention = true;
    state.account.config = {
      ...state.account.config,
      streams: ["other"],
      topics: ["blocked-by-account-default"],
      streamOverrides: {
        " DEBBIE ": { enabled: true, requireMention: true, allowedTopics: ["wrong-topic"] },
        "4": { requireMention: false, allowedTopics: ["zulip-plugin-pr"] },
      },
    };
    state.core.channel.groups.resolveRequireMention.mockImplementation(
      ({ requireMentionOverride }: { requireMentionOverride?: boolean }) =>
        requireMentionOverride ?? true,
    );
    state.pollResponses = [{
      result: "success",
      events: [{ id: 1, type: "message", message: makeChannelMessage(1211) }],
    }];

    await runMonitorOnce();

    expect(state.core.channel.groups.resolveRequireMention).toHaveBeenCalledWith(
      expect.objectContaining({ requireMentionOverride: false }),
    );
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it("uses the event's authoritative stream name after a cached stream rename", async () => {
    state.streamSubscriptions = [{
      stream_id: 4,
      name: "old-name",
      invite_only: false,
    }];
    state.account.config = {
      ...state.account.config,
      streamOverrides: {
        "old-name": { enabled: false },
        "new-name": { enabled: true },
      },
    };
    state.pollResponses = [{
      result: "success",
      events: [{
        id: 1,
        type: "message",
        message: { ...makeChannelMessage(1212), display_recipient: "new-name" },
      }],
    }];

    await runMonitorOnce();

    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it("retains the last good stream metadata snapshot when a later seed fails", async () => {
    state.streamSubscriptions = [{
      stream_id: 4,
      name: "retained-name",
      invite_only: false,
    }];
    await runMonitorOnce();

    fetchZulipSubscriptionsMock.mockRejectedValueOnce(new Error("temporary subscription failure"));
    state.account.streams = ["retained-name"];
    state.account.config = {
      ...state.account.config,
      streams: ["retained-name"],
    };
    state.pollResponses = [{
      result: "success",
      events: [{
        id: 1,
        type: "message",
        message: { ...makeChannelMessage(1216), display_recipient: null },
      }],
    }];

    await runMonitorOnce();

    expect(fetchZulipStreamMock).not.toHaveBeenCalled();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "the fresh lookup fails",
      lookup: new Error("temporary stream lookup failure"),
    },
    {
      label: "the fresh lookup has a blank name",
      lookup: { id: 4, name: "   ", invite_only: false },
    },
  ])("keeps replay pending with stale cached metadata when $label", async ({ lookup }) => {
    state.streamSubscriptions = [{ stream_id: 4, name: "old-name", invite_only: false }];
    await runMonitorOnce();

    enableDurableInboundJournal();
    fetchZulipSubscriptionsMock.mockRejectedValueOnce(new Error("temporary subscription failure"));
    state.streamLookups.set("4", lookup);
    state.account.streams = ["old-name"];
    state.account.config = {
      ...state.account.config,
      streams: ["old-name"],
    };
    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
      serializeZulipDurableInboundMessage,
    } = await import("./durable-receive.js");
    const message = makeChannelMessage(1219);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    await journal.accept(durableId, {
      message: serializeZulipDurableInboundMessage(message),
      receivedAt: Date.now(),
    });

    await runMonitorOnce();

    await expect(journal.pending()).resolves.toEqual([
      expect.objectContaining({
        id: durableId,
        lastError: "Zulip stream metadata unavailable during durable replay",
      }),
    ]);
    expect(fetchZulipStreamMock).toHaveBeenCalledWith(state.client, "4");
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
  });

  it("uses a fresh renamed stream lookup for durable replay policy", async () => {
    state.streamSubscriptions = [{ stream_id: 4, name: "old-name", invite_only: false }];
    await runMonitorOnce();

    enableDurableInboundJournal();
    fetchZulipSubscriptionsMock.mockRejectedValueOnce(new Error("temporary subscription failure"));
    state.streamLookups.set("4", { id: 4, name: "new-name", invite_only: false });
    state.account.streams = ["new-name"];
    state.account.config = {
      ...state.account.config,
      streams: ["new-name"],
      streamOverrides: {
        "old-name": { enabled: false },
        "new-name": { enabled: true },
      },
    };
    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
      serializeZulipDurableInboundMessage,
    } = await import("./durable-receive.js");
    const message = makeChannelMessage(1220);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    await journal.accept(durableId, {
      message: serializeZulipDurableInboundMessage(message),
      receivedAt: Date.now(),
    });

    await runMonitorOnce();

    await expect(journal.pending()).resolves.toEqual([]);
    expect(fetchZulipStreamMock).toHaveBeenCalledWith(state.client, "4");
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it("durably retries a pairing ingress failure without journaling known policy drops", async () => {
    enableDurableInboundJournal();
    state.account.config = {
      ...state.account.config,
      dmPolicy: "pairing",
      streams: ["*"],
      streamOverrides: { debbie: { enabled: false } },
    };
    state.pairingUpsertError = new Error("synthetic pairing persistence failure");
    const filteredMessage = makeChannelMessage(1217);
    state.pollResponses = [{
      result: "success",
      events: [{ id: 1, type: "message", message: filteredMessage }],
    }];

    await runMonitorOnce();

    for (const store of state.durableStores.values()) {
      await expect(store.entries()).resolves.toEqual([]);
    }

    state.account.config.streamOverrides = { debbie: { enabled: true } };
    const message = makePrivateMessage(1218);
    state.pollResponses = [{
      result: "success",
      events: [{ id: 2, type: "message", message }],
    }];
    await runMonitorOnce();

    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
    } = await import("./durable-receive.js");
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    await expect(journal.pending()).resolves.toEqual([
      expect.objectContaining({
        id: durableId,
        lastError: "Error: synthetic pairing persistence failure",
      }),
    ]);
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();

    state.pairingUpsertError = undefined;
    await runMonitorOnce();

    await expect(journal.pending()).resolves.toEqual([]);
    expect(state.upsertPairingRequest).toHaveBeenCalledTimes(2);
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
  });

  it("keeps a legacy-allowlisted replay pending when authoritative stream metadata is unavailable", async () => {
    enableDurableInboundJournal();
    state.streamSubscriptions = [];
    state.streamLookups.set("4", new Error("stream metadata unavailable"));
    state.account.config = {
      ...state.account.config,
      streams: ["debbie"],
    };
    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
      serializeZulipDurableInboundMessage,
    } = await import("./durable-receive.js");
    const message = makeChannelMessage(1214);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    await journal.accept(durableId, {
      message: serializeZulipDurableInboundMessage(message),
      receivedAt: Date.now(),
    });

    await runMonitorOnce();

    const pending = await journal.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      lastError: "Zulip stream metadata unavailable during durable replay",
    });
    expect(fetchZulipStreamMock).toHaveBeenCalledWith(state.client, "4");
    expect(state.core.channel.inbound.buildContext).not.toHaveBeenCalled();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
  });

  it("keeps a replay pending rather than bypassing a name disable when metadata is unavailable", async () => {
    enableDurableInboundJournal();
    state.streamSubscriptions = [];
    state.streamLookups.set("4", new Error("stream metadata unavailable"));
    state.account.config = {
      ...state.account.config,
      streams: ["*"],
      streamOverrides: { debbie: { enabled: false } },
    };
    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
      serializeZulipDurableInboundMessage,
    } = await import("./durable-receive.js");
    const message = makeChannelMessage(1215);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    await journal.accept(durableId, {
      message: serializeZulipDurableInboundMessage(message),
      receivedAt: Date.now(),
    });

    await runMonitorOnce();

    const pending = await journal.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      lastError: "Zulip stream metadata unavailable during durable replay",
    });
    expect(state.addZulipReaction).not.toHaveBeenCalled();
    expect(state.core.channel.activity.record).not.toHaveBeenCalled();
    expect(state.core.channel.inbound.buildContext).not.toHaveBeenCalled();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
  });

  it("ignores duplicate inbound message ids on repeat processing", async () => {
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 2, type: "message", message: makeChannelMessage(2001) }],
      },
    ];
    await runMonitorOnce();

    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 3, type: "message", message: makeChannelMessage(2001) }],
      },
    ];
    await runMonitorOnce();

    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(1);
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    { paired: true, expectedDispatches: 0 },
    { paired: false, expectedDispatches: 0 },
  ])("keeps access-group command authorization enabled in open streams (paired=$paired)", async ({ paired, expectedDispatches }) => {
    (state.core.config.commands as { useAccessGroups?: boolean }).useAccessGroups = false;
    state.account.config.dmPolicy = "pairing";
    state.pairingAllowFrom = paired ? ["user8@zlp.pubnerd.app"] : [];
    state.core.channel.commands.shouldHandleTextCommands.mockReturnValue(true);
    state.core.channel.text.hasControlCommand.mockReturnValue(true);
    state.pollResponses = [{ result: "success", events: [{
      id: 1, type: "message", message: { ...makeChannelMessage(paired ? 2201 : 2202), content: "/status" },
    }] }];
    await runMonitorOnce();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(expectedDispatches);
  });

  it.each([
    { dm: false, group: false, expected: 0 },
    { dm: false, group: true, expected: 1 },
    { dm: true, group: false, expected: 1 },
  ])("does not use open-DM wildcard as stream command authority ($dm/$group)", async ({ dm, group, expected }) => {
    Object.assign(state.account.config, { dmPolicy: "open", allowFrom: ["*"], groupPolicy: "open", groupAllowFrom: group ? ["user8@zlp.pubnerd.app"] : [] });
    state.core.channel.commands.shouldHandleTextCommands.mockReturnValue(true);
    state.core.channel.text.hasControlCommand.mockReturnValue(true);
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message",
      message: { ...(dm ? makePrivateMessage(2205) : makeChannelMessage(group ? 2204 : 2203)), content: "/status" },
    }] }];
    await runMonitorOnce();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(expected);
    if (expected) expect(state.core.channel.inbound.buildContext).toHaveReturnedWith(expect.objectContaining({ CommandAuthorized: true }));
  });

  it.each(["same", "realm", "bot"])("identity-scoped replay: %s identity", async (change) => {
    enableDurableInboundJournal();
    const { createZulipDurableInboundReceiveJournal } = await import("./durable-receive.js");
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, {
      realmUrl: state.account.baseUrl, botUserId: state.botUser.id,
    });
    await journal.accept("identity-replay", {
      message: makeChannelMessage(9294001), receivedAt: Date.now(),
    });
    if (change === "realm") state.account.baseUrl = "https://other-realm.example.test";
    if (change === "bot") state.botUser.id = 1000;
    await runMonitorOnce();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher)
      .toHaveBeenCalledTimes(change === "same" ? 1 : 0);
  });

  it.each(["realm", "bot"])("does not reuse completed tombstones after changing %s", async (change) => {
    enableDurableInboundJournal();
    const { createZulipDurableInboundReceiveJournal, createZulipDurableInboundMessageId } =
      await import("./durable-receive.js");
    const identity = testDurableIdentity();
    const idFor = (current: typeof identity) => createZulipDurableInboundMessageId({
      accountId: state.account.accountId, messageId: "9294003", identity: current,
    });
    const payload = { message: makeChannelMessage(9294003), receivedAt: Date.now() };
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, identity);
    await journal.accept(idFor(identity), payload);
    await journal.complete(idFor(identity));
    await expect(journal.accept(idFor(identity), payload)).resolves.toMatchObject({ kind: "completed" });
    const changed = change === "realm"
      ? { ...identity, realmUrl: "https://other.example" }
      : { ...identity, botUserId: 1000 };
    const other = createZulipDurableInboundReceiveJournal(state.account.accountId, changed);
    await expect(other.accept(idFor(changed), payload)).resolves.toMatchObject({ kind: "accepted" });
    await expect(other.accept(idFor(changed), payload)).resolves.toMatchObject({ kind: "pending", duplicate: true });
  });

  it.each([
    ["queue", false], ["keyed", false], ["queue", true], ["keyed", true],
  ])("drops unverifiable %s entries (mismatched stamp=%s) and logs once", async (source, mismatched) => {
    enableDurableInboundJournal();
    const { createZulipDurableInboundReceiveJournal } = await import("./durable-receive.js");
    const log = vi.fn();
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, {
      realmUrl: state.account.baseUrl, botUserId: state.botUser.id,
    }, log);
    const payload = {
      message: makeChannelMessage(9294002), receivedAt: Date.now(),
      ...(mismatched ? { identityFingerprint: "another-identity" } : {}),
    };
    if (source === "queue") {
      const queue = state.durableQueues.get(state.account.accountId)!;
      await queue.enqueue("legacy-one", payload);
      await queue.enqueue("legacy-two", payload);
    } else {
      const store = Array.from(state.durableStores.entries()).find(([ns]) => ns.includes(".pending."))![1];
      for (const id of ["legacy-one", "legacy-two"]) await store.register(id, {
        id, payload, receivedAt: 1, updatedAt: 1, attempts: 0,
      });
    }
    await expect(journal.pending()).resolves.toEqual([]);
    await expect(journal.pending()).resolves.toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
    await expect(state.durableQueues.get(state.account.accountId)!.listPending()).resolves.toEqual([]);
    for (const [namespace, store] of state.durableStores) {
      if (namespace.includes(".pending.")) await expect(store.entries()).resolves.toEqual([]);
    }
    await runMonitorOnce();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
  });

  it("drains identity-attributed keyed-journal records through the queue-backed compatibility journal", async () => {
    enableDurableInboundJournal();
    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
      serializeZulipDurableInboundMessage,
    } = await import("./durable-receive.js");
    const message = makeChannelMessage(2100);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    const pendingStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".pending."),
    )?.[1];
    expect(pendingStore).toBeDefined();
    await pendingStore!.register(durableId, {
      id: durableId,
      payload: {
        message: serializeZulipDurableInboundMessage(message),
        receivedAt: 100,
        identityFingerprint: (await import("./durable-receive.js")).fingerprintZulipDurableInboundIdentity(testDurableIdentity()),
      },
      receivedAt: 100,
      updatedAt: 100,
      attempts: 2,
      lastAttemptAt: 100,
      lastError: "legacy failure",
    });

    await expect(journal.pending()).resolves.toEqual([
      expect.objectContaining({ id: durableId, attempts: 2, lastError: "legacy failure" }),
    ]);
    await expect(journal.release(durableId, {
      lastError: "retry failure",
      releasedAt: 200,
    })).resolves.toBe(true);
    await expect(journal.pending()).resolves.toEqual([
      expect.objectContaining({ id: durableId, attempts: 3, lastError: "retry failure" }),
    ]);

    await journal.complete(durableId, {
      metadata: { queueEventId: 9 },
      completedAt: 300,
    });
    await expect(journal.pending()).resolves.toEqual([]);
    await expect(journal.accept(durableId, {
      message: serializeZulipDurableInboundMessage(message),
      receivedAt: 400,
    })).resolves.toEqual(expect.objectContaining({
      kind: "completed",
      duplicate: true,
      record: expect.objectContaining({ completedAt: 300, metadata: { queueEventId: 9 } }),
    }));
  });

  it("does not replay queue records covered by a legacy completion tombstone", async () => {
    enableDurableInboundJournal();
    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
      serializeZulipDurableInboundMessage,
    } = await import("./durable-receive.js");
    const message = makeChannelMessage(2101);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    const queue = state.durableQueues.get(state.account.accountId);
    const completedStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".completed."),
    )?.[1];
    expect(queue).toBeDefined();
    expect(completedStore).toBeDefined();
    await queue!.enqueue(durableId, {
      message: serializeZulipDurableInboundMessage(message),
      receivedAt: 100,
    }, { receivedAt: 100 });
    await completedStore!.register(durableId, {
      id: durableId,
      completedAt: 200,
      metadata: { queueEventId: 10 },
    });
    queue!.complete.mockRejectedValueOnce(new Error("synthetic reconciliation failure"));

    await expect(journal.pending()).resolves.toEqual([]);
    expect(completedStore!.register).toHaveBeenLastCalledWith(
      durableId,
      expect.objectContaining({ completedAt: 200 }),
      { ttlMs: 30 * 24 * 60 * 60 * 1000 },
    );
    expect(queue!.delete).toHaveBeenCalledWith(durableId);
    expect(queue!.complete).toHaveBeenCalledWith(durableId, {
      metadata: { queueEventId: 10 },
      completedAt: 200,
    });
    await expect(journal.accept(durableId, {
      message: serializeZulipDurableInboundMessage(message),
      receivedAt: 300,
    })).resolves.toEqual(expect.objectContaining({
      kind: "completed",
      duplicate: true,
    }));
  });

  it("suppresses delivery when post-accept legacy completion reconciliation fails", async () => {
    enableDurableInboundJournal();
    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
      serializeZulipDurableInboundMessage,
    } = await import("./durable-receive.js");
    const message = makeChannelMessage(2102);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    const queue = state.durableQueues.get(state.account.accountId);
    const completedStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".completed."),
    )?.[1];
    expect(queue).toBeDefined();
    expect(completedStore).toBeDefined();
    await completedStore!.register(durableId, {
      id: durableId,
      completedAt: 200,
      metadata: { queueEventId: 11 },
    });
    completedStore!.lookup.mockResolvedValueOnce(undefined);
    queue!.complete.mockRejectedValueOnce(new Error("synthetic reconciliation failure"));

    await expect(journal.accept(durableId, {
      message: serializeZulipDurableInboundMessage(message),
      receivedAt: 300,
    })).resolves.toEqual(expect.objectContaining({
      kind: "completed",
      duplicate: true,
    }));
    await expect(journal.pending()).resolves.toEqual([]);
  });

  it("keeps the queue fallback when completion and tombstone extension fail", async () => {
    enableDurableInboundJournal();
    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
      serializeZulipDurableInboundMessage,
    } = await import("./durable-receive.js");
    const message = makeChannelMessage(2105);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    const queue = state.durableQueues.get(state.account.accountId);
    const completedStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".completed."),
    )?.[1];
    expect(queue).toBeDefined();
    expect(completedStore).toBeDefined();
    await queue!.enqueue(durableId, {
      message: serializeZulipDurableInboundMessage(message),
      receivedAt: 100,
    }, { receivedAt: 100 });
    await completedStore!.register(durableId, {
      id: durableId,
      completedAt: 200,
    });
    queue!.complete.mockRejectedValueOnce(new Error("synthetic completion failure"));
    completedStore!.register.mockRejectedValueOnce(new Error("synthetic extension failure"));

    await expect(journal.pending()).resolves.toEqual([]);
    expect(queue!.delete).not.toHaveBeenCalled();
  });

  it("defers delivery when the post-accept legacy completion lookup fails", async () => {
    enableDurableInboundJournal();
    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
      serializeZulipDurableInboundMessage,
    } = await import("./durable-receive.js");
    const message = makeChannelMessage(2103);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    const completedStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".completed."),
    )?.[1];
    expect(completedStore).toBeDefined();
    completedStore!.lookup
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("synthetic legacy lookup failure"));

    await expect(journal.accept(durableId, {
      message: serializeZulipDurableInboundMessage(message),
      receivedAt: 300,
    })).resolves.toEqual(expect.objectContaining({
      kind: "pending",
      duplicate: true,
    }));
    await expect(journal.pending()).resolves.toEqual([
      expect.objectContaining({ id: durableId }),
    ]);
  });

  it("retries a post-accept legacy lookup deferral without waiting for restart", async () => {
    enableDurableInboundJournal({ completedLookupFailuresAfterAccept: 1 });
    state.autoAbort = false;
    const controller = new AbortController();
    state.pollResponses = [{
      result: "success",
      events: [{ id: 12, type: "message", message: makeChannelMessage(2199) }],
    }];

    const monitorPromise = runMonitorOnce(controller);
    await vi.waitFor(() => {
      const queue = state.durableQueues.get(state.account.accountId);
      expect(queue?.complete).toHaveBeenCalledWith(expect.any(String), {
        metadata: { queueEventId: 12 },
        completedAt: expect.any(Number),
      });
    });
    controller.abort();
    await monitorPromise;

    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(1);
  });

  it("releases deferred replay capacity before a stalled dispatch", async () => {
    vi.useFakeTimers();
    enableDurableInboundJournal({ completedLookupFailuresAfterAccept: 1 });
    state.autoAbort = false;
    const controller = new AbortController();
    const releases: Array<() => void> = [];
    const message = makeChannelMessage(9820800);
    const uploads = Array.from({ length: 5 }, (_, i) => makeChannelMessage(9820801 + i));
    state.core.channel.inbound.dispatch.mockImplementation(() => new Promise(() => {}));
    extractZulipUploadUrlsMock.mockImplementation(content => content === "blocked upload"
      ? ["https://zulip.example.test/user_uploads/small.bin"] : []);
    uploads.forEach(message => { message.content = "blocked upload"; });
    downloadZulipUploadMock.mockImplementation(async () => {
      await new Promise<void>(resolve => releases.push(resolve));
      return null;
    });
    state.pollResponses = [
      { events: [{ id: 1, type: "message", message }] },
      { events: uploads.map((message, i) => ({ id: i + 2, type: "message", message })) },
    ];
    void runMonitorOnce(controller);
    try {
      await vi.waitFor(() => expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(3000);
      expect(state.core.channel.inbound.dispatch.mock.calls[0][0].ctxPayload.MessageSid).toBe(String(message.id));
      expect(downloadZulipUploadMock).toHaveBeenCalledTimes(4);
      expect(releases).toHaveLength(4);
    } finally {
      controller.abort();
      releases.splice(0).forEach(release => release());
      await vi.advanceTimersByTimeAsync(0);
      extractZulipUploadUrlsMock.mockImplementation(() => state.extractedUploadUrls);
      downloadZulipUploadMock.mockImplementation(async () => state.downloadedUploads.shift() ?? null);
    }
  });

  it("retries only the deferred durable message while another message is in flight", async () => {
    const { createZulipDurableInboundMessageId } = await import("./durable-receive.js");
    const firstMessage = makeChannelMessage(99200);
    const deferredMessage = makeChannelMessage(99201);
    const deferredDurableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(deferredMessage.id),
    });
    enableDurableInboundJournal({ completedLookupFailureIds: [deferredDurableId] });
    state.autoAbort = false;
    const controller = new AbortController();
    let releaseFirstReply!: () => void;
    const firstReplyRelease = new Promise<void>((resolve) => {
      releaseFirstReply = resolve;
    });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher
      .mockImplementationOnce(async () => {
        await firstReplyRelease;
        return { counts: { tool: 0, block: 0, final: 1 } };
      })
      .mockImplementationOnce(async () => {
        releaseFirstReply();
        controller.abort();
        return { counts: { tool: 0, block: 0, final: 1 } };
      });
    state.pollResponses = [{
      result: "success",
      events: [
        { id: 15, type: "message", message: firstMessage },
        { id: 16, type: "message", message: deferredMessage },
      ],
    }];

    await runMonitorOnce(controller);

    expect(
      state.core.channel.inbound.buildContext.mock.calls.map(([input]) => input.messageId),
    ).toEqual(["99200", "99201"]);
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(2);
  });

  it("retries deferred durable replay after a transient pending-list failure", async () => {
    const { createZulipDurableInboundMessageId } = await import("./durable-receive.js");
    const message = makeChannelMessage(99202);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    enableDurableInboundJournal({
      completedLookupFailureIds: [durableId],
      deferredPendingListFailures: 1,
    });
    state.autoAbort = false;
    const controller = new AbortController();
    const runtimeError = vi.fn();
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async () => {
        controller.abort();
        return { counts: { tool: 0, block: 0, final: 1 } };
      },
    );
    state.pollResponses = [{
      result: "success",
      events: [{ id: 17, type: "message", message }],
    }];

    await runMonitorOnce(controller, {
      log: vi.fn(),
      error: runtimeError,
      exit: vi.fn(),
    });

    const queue = state.durableQueues.get(state.account.accountId);
    expect(queue?.listPending).toHaveBeenCalled();
    expect(runtimeError).toHaveBeenCalledWith(
      expect.stringContaining("synthetic deferred pending-list failure"),
    );
    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(1);
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it("keeps retrying a deferred durable message after transient replay metadata failure", async () => {
    const { createZulipDurableInboundMessageId } = await import("./durable-receive.js");
    const message = makeChannelMessage(99203);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    enableDurableInboundJournal({ completedLookupFailureIds: [durableId] });
    state.autoAbort = false;
    state.streamLookups.set("4", new Error("synthetic replay metadata failure"));
    const controller = new AbortController();
    state.pollResponses = [{
      result: "success",
      events: [{ id: 18, type: "message", message }],
    }];

    const monitorPromise = runMonitorOnce(controller);
    await vi.waitFor(() => {
      const queue = state.durableQueues.get(state.account.accountId);
      expect(queue?.release).toHaveBeenCalledWith(durableId, {
        lastError: "Zulip stream metadata unavailable during durable replay",
      });
    });
    state.streamLookups.set("4", { id: 4, name: "debbie", invite_only: false });
    await vi.waitFor(() => {
      const queue = state.durableQueues.get(state.account.accountId);
      expect(queue?.complete).toHaveBeenCalledWith(durableId, {
        metadata: { queueEventId: 18 },
        completedAt: expect.any(Number),
      });
    });
    controller.abort();
    await monitorPromise;

    expect(fetchZulipStreamMock).toHaveBeenCalledTimes(2);
    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(1);
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it("retries only journal completion after a deferred reply was delivered", async () => {
    const { createZulipDurableInboundMessageId } = await import("./durable-receive.js");
    const message = makePrivateMessage(99206);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    enableDurableInboundJournal({
      completedLookupFailureIds: [durableId],
      queueCompletionFailures: 1,
    });
    state.autoAbort = false;
    const controller = new AbortController();
    state.pollResponses = [{
      result: "success",
      events: [{ id: 21, type: "message", message }],
    }];

    const monitorPromise = runMonitorOnce(controller);
    await vi.waitFor(() => {
      const queue = state.durableQueues.get(state.account.accountId);
      expect(queue?.complete).toHaveBeenCalledTimes(2);
    });
    controller.abort();
    await monitorPromise;

    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(1);
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it("does not let one retryable deferred message starve a later ready message", async () => {
    const { createZulipDurableInboundMessageId } = await import("./durable-receive.js");
    const retryableMessage = makeChannelMessage(99204);
    const readyMessage = makePrivateMessage(99205);
    const retryableDurableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(retryableMessage.id),
    });
    const readyDurableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(readyMessage.id),
    });
    enableDurableInboundJournal({
      completedLookupFailureIds: [retryableDurableId, readyDurableId],
    });
    state.autoAbort = false;
    state.streamLookups.set("4", new Error("persistent replay metadata failure"));
    const controller = new AbortController();
    state.pollResponses = [{
      result: "success",
      events: [
        { id: 19, type: "message", message: retryableMessage },
        { id: 20, type: "message", message: readyMessage },
      ],
    }];

    vi.useFakeTimers();
    const startedAt = Date.now();
    const monitorPromise = runMonitorOnce(controller);
    try {
      await vi.waitFor(() => {
        expect(state.durableQueues.get(state.account.accountId)?.release).toHaveBeenCalledTimes(1);
      }, { interval: 0 });
      const queue = state.durableQueues.get(state.account.accountId);
      expect(queue?.release).toHaveBeenCalledExactlyOnceWith(retryableDurableId, {
        lastError: "Zulip stream metadata unavailable during durable replay",
      });
      expect(queue?.complete).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(200);
      expect(queue?.release).toHaveBeenCalledTimes(1);
      expect(queue?.complete).toHaveBeenCalledExactlyOnceWith(readyDurableId, {
        metadata: { queueEventId: 20 },
        completedAt: startedAt + 200,
      });
      expect(
        state.core.channel.inbound.buildContext.mock.calls.map(([input]) => input.messageId),
      ).toEqual(["99205"]);
      expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(49);
      expect(queue?.release).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(queue?.release).toHaveBeenCalledTimes(2);
      expect(queue?.release).toHaveBeenLastCalledWith(retryableDurableId, {
        lastError: "Zulip stream metadata unavailable during durable replay",
      });
      expect(queue?.complete).toHaveBeenCalledTimes(1);
      expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(1);
      expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
      try {
        await monitorPromise;
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("serializes deferred durable replay and queues one follow-up pass", async () => {
    enableDurableInboundJournal({ completedLookupFailuresAfterAccept: 2 });
    state.autoAbort = false;
    const controller = new AbortController();
    let releaseFirstReply!: () => void;
    let markFirstReplyStarted!: () => void;
    const firstReplyStarted = new Promise<void>((resolve) => {
      markFirstReplyStarted = resolve;
    });
    const firstReplyRelease = new Promise<void>((resolve) => {
      releaseFirstReply = resolve;
    });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher
      .mockImplementationOnce(async () => {
        markFirstReplyStarted();
        await firstReplyRelease;
        return { counts: { tool: 0, block: 0, final: 1 } };
      })
      .mockImplementationOnce(async () => {
        controller.abort();
        return { counts: { tool: 0, block: 0, final: 1 } };
      });
    state.pollResponses = [{
      result: "success",
      events: [
        { id: 13, type: "message", message: makeChannelMessage(99100) },
        { id: 14, type: "message", message: makeChannelMessage(99101) },
      ],
    }];

    const monitorPromise = runMonitorOnce(controller);
    await firstReplyStarted;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
    releaseFirstReply();
    await monitorPromise;

    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(2);
    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(2);
  });

  it("completes fresh durable inbound messages without filling the legacy tombstone store", async () => {
    enableDurableInboundJournal();
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 2, type: "message", message: makeChannelMessage(2101) }],
      },
    ];

    await runMonitorOnce();

    const pendingStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".pending."),
    )?.[1];
    const completedStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".completed."),
    )?.[1];
    await expect(pendingStore?.entries()).resolves.toEqual([]);
    await expect(completedStore?.entries()).resolves.toEqual([]);
    const queue = state.durableQueues.get(state.account.accountId);
    expect(queue?.complete).toHaveBeenCalledWith(expect.any(String), {
      metadata: { queueEventId: 2 },
      completedAt: expect.any(Number),
    });
    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(1);
  });

  it("marks an opt-in handled stream message read only after durable completion", async () => {
    enableDurableInboundJournal();
    state.account.config.markHandledRead = true;
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ dispatcherOptions }) => {
        await dispatcherOptions.deliver({ text: "handled reply" });
        return { counts: { tool: 0, block: 0, final: 1 } };
      },
    );
    state.pollResponses = [{
      result: "success",
      events: [{ id: 23, type: "message", message: makeChannelMessage(2120) }],
    }];

    await runMonitorOnce();

    const queue = state.durableQueues.get(state.account.accountId);
    expect(queue?.complete).toHaveBeenCalledTimes(1);
    expect(state.updateZulipMessageFlags).toHaveBeenCalledExactlyOnceWith(state.client, {
      messageIds: ["2120"],
      flag: "read",
      op: "add",
    });
    expect(queue?.complete.mock.invocationCallOrder[0]).toBeLessThan(
      state.updateZulipMessageFlags.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("marks an opt-in silent DM completion read", async () => {
    enableDurableInboundJournal();
    state.account.config.markHandledRead = true;
    state.pollResponses = [{
      result: "success",
      events: [{ id: 24, type: "message", message: makePrivateMessage(2121) }],
    }];

    await runMonitorOnce();

    expect(state.sendMessageZulip).not.toHaveBeenCalled();
    expect(state.updateZulipMessageFlags).toHaveBeenCalledExactlyOnceWith(state.client, {
      messageIds: ["2121"],
      flag: "read",
      op: "add",
    });
  });

  it("does not mark a failed delivery read", async () => {
    enableDurableInboundJournal();
    state.account.config.markHandledRead = true;
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(
      async () => ({
        counts: { tool: 0, block: 0, final: 0 },
        failedCounts: { tool: 0, block: 0, final: 1 },
      }),
    );
    const failed = makeChannelMessage(2122);
    state.pollResponses = [{
      result: "success",
      events: [{ id: 25, type: "message", message: failed }],
    }];

    await runMonitorOnce();

    expect(state.updateZulipMessageFlags).not.toHaveBeenCalled();
  });

  it("does not mark unauthorized, duplicate, or already-read messages newly read", async () => {
    enableDurableInboundJournal();
    state.account.config.markHandledRead = true;
    const alreadyRead = makeChannelMessage(2123);

    state.pollResponses = [{
      result: "success",
      events: [{ id: 26, type: "message", message: alreadyRead, flags: ["read"] }],
    }];
    await runMonitorOnce();
    expect(state.updateZulipMessageFlags).not.toHaveBeenCalled();

    state.account.config.dmPolicy = "disabled";
    state.pollResponses = [{
      result: "success",
      events: [{ id: 27, type: "message", message: makePrivateMessage(2124) }],
    }];
    await runMonitorOnce();
    expect(state.updateZulipMessageFlags).not.toHaveBeenCalled();

    state.account.config.dmPolicy = "open";
    const handled = makePrivateMessage(2127);
    state.pollResponses = [{
      result: "success",
      events: [{ id: 28, type: "message", message: handled }],
    }];
    await runMonitorOnce();
    expect(state.updateZulipMessageFlags).toHaveBeenCalledTimes(1);

    state.pollResponses = [{
      result: "success",
      events: [{ id: 29, type: "message", message: handled }],
    }];
    await runMonitorOnce();
    expect(state.updateZulipMessageFlags).toHaveBeenCalledTimes(1);
  });

  it("keeps mark-read failure observable without replaying a completed reply", async () => {
    enableDurableInboundJournal();
    state.account.config.markHandledRead = true;
    state.updateZulipMessageFlags.mockRejectedValueOnce(new Error("synthetic mark-read failure"));
    const runtimeError = vi.fn();
    state.pollResponses = [{
      result: "success",
      events: [{ id: 31, type: "message", message: makePrivateMessage(2125) }],
    }];

    await runMonitorOnce(new AbortController(), {
      log: vi.fn(),
      error: runtimeError,
      exit: vi.fn(),
    });

    expect(runtimeError).toHaveBeenCalledWith(
      "zulip: failed to mark handled inbound message 2125 read: Error: synthetic mark-read failure",
    );
    const queue = state.durableQueues.get(state.account.accountId);
    expect(queue?.listPending).toHaveBeenCalled();
    await expect(queue?.listPending()).resolves.toEqual([]);

    await runMonitorOnce();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
    expect(state.updateZulipMessageFlags).toHaveBeenCalledTimes(1);
  });

  it("marks read once after completion-only retry succeeds without redispatch", async () => {
    enableDurableInboundJournal({ queueCompletionFailures: 1 });
    state.account.config.markHandledRead = true;
    state.autoAbort = false;
    const controller = new AbortController();
    state.pollResponses = [{
      result: "success",
      events: [{ id: 30, type: "message", message: makePrivateMessage(2126) }],
    }];

    const monitorPromise = runMonitorOnce(controller);
    await vi.waitFor(() => {
      const queue = state.durableQueues.get(state.account.accountId);
      expect(queue?.complete).toHaveBeenCalledTimes(2);
      expect(state.updateZulipMessageFlags).toHaveBeenCalledTimes(1);
    });
    controller.abort();
    await monitorPromise;

    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
    expect(state.updateZulipMessageFlags).toHaveBeenCalledExactlyOnceWith(state.client, {
      messageIds: ["2126"],
      flag: "read",
      op: "add",
    });
  });

  it("commits edited placeholder error feedback and does not replay it", async () => {
    enableDurableInboundJournal();
    state.account.config.thinkingPlaceholder = { enabled: true, errorText: "Turn failed." };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockRejectedValueOnce(
      new Error("synthetic model failure"),
    );
    const statusSink = vi.fn();
    state.pollResponses = [{
      result: "success",
      events: [{ id: 6, type: "message", message: makeChannelMessage(2111) }],
    }];

    await runMonitorOnce(new AbortController(), undefined, { statusSink });

    const pendingStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".pending."),
    )?.[1];
    const completedStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".completed."),
    )?.[1];
    await expect(pendingStore?.entries()).resolves.toEqual([]);
    await expect(completedStore?.entries()).resolves.toEqual([]);
    expect(state.editZulipMessage).toHaveBeenCalledExactlyOnceWith(state.client, {
      messageId: "outbound-1",
      content: "Turn failed.",
    });
    expect(statusSink).toHaveBeenCalledWith({ lastOutboundAt: expect.any(Number) });

    await runMonitorOnce();

    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
    expect(state.editZulipMessage).toHaveBeenCalledTimes(1);
  });

  it("commits fallback error feedback after placeholder cleanup and does not replay it", async () => {
    enableDurableInboundJournal();
    state.account.config.thinkingPlaceholder = { enabled: true, errorText: "Turn failed." };
    state.sendMessageZulip
      .mockResolvedValueOnce({ messageId: "placeholder-1", channelId: "debbie" })
      .mockRejectedValueOnce(new Error("reply send failed"))
      .mockResolvedValueOnce({ messageId: "error-1", channelId: "debbie" });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ dispatcherOptions }) => {
        try {
          await dispatcherOptions.deliver({
            presentation: {
              blocks: [{ type: "buttons", buttons: [{ label: "Confirm", action: "confirm" }] }],
            },
          });
        } catch (err) {
          dispatcherOptions.onError(err);
        }
      },
    );
    const statusSink = vi.fn();
    state.pollResponses = [{
      result: "success",
      events: [{ id: 7, type: "message", message: makeChannelMessage(2112) }],
    }];

    await runMonitorOnce(new AbortController(), undefined, { statusSink });

    const pendingStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".pending."),
    )?.[1];
    const completedStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".completed."),
    )?.[1];
    await expect(pendingStore?.entries()).resolves.toEqual([]);
    await expect(completedStore?.entries()).resolves.toEqual([]);
    expect(state.sendMessageZulip).toHaveBeenNthCalledWith(
      3,
      "stream:4:zulip-plugin-pr",
      "Turn failed.",
      expect.objectContaining({ topic: "zulip-plugin-pr" }),
    );
    expect(statusSink).toHaveBeenCalledWith({ lastOutboundAt: expect.any(Number) });

    await runMonitorOnce();

    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
    expect(state.sendMessageZulip).toHaveBeenCalledTimes(3);
  });

  it.each([
    {
      settlement: "failed-after-send",
      messageId: 2114,
      receipt: {
        anyVisibleDelivered: true,
        hasPendingDelivery: true,
        counts: {
          tool: { delivered: 0, deliveredNotVisible: 0, cancelled: 0, failedBeforeSend: 0, failedAfterSend: 0 },
          block: { delivered: 0, deliveredNotVisible: 0, cancelled: 0, failedBeforeSend: 0, failedAfterSend: 0 },
          final: { delivered: 0, deliveredNotVisible: 0, cancelled: 0, failedBeforeSend: 0, failedAfterSend: 1 },
        },
      },
    },
    {
      settlement: "pending",
      messageId: 2115,
      receipt: {
        anyVisibleDelivered: false,
        hasPendingDelivery: true,
        counts: {
          tool: { delivered: 0, deliveredNotVisible: 0, cancelled: 0, failedBeforeSend: 0, failedAfterSend: 0 },
          block: { delivered: 0, deliveredNotVisible: 0, cancelled: 0, failedBeforeSend: 0, failedAfterSend: 0 },
          final: { delivered: 0, deliveredNotVisible: 0, cancelled: 0, failedBeforeSend: 0, failedAfterSend: 0 },
        },
      },
    },
  ])("suppresses fallback error feedback for $settlement delivery", async ({ messageId, receipt }) => {
    enableDurableInboundJournal();
    state.account.config.markHandledRead = true;
    state.account.config.thinkingPlaceholder = { enabled: true, errorText: "Turn failed." };
    state.sendMessageZulip
      .mockResolvedValueOnce({ messageId: "placeholder-1", channelId: "debbie" })
      .mockRejectedValueOnce(new Error("ambiguous reply send failure"));
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(
      async ({ dispatcherOptions }) => {
        try {
          await dispatcherOptions.deliver({
            presentation: {
              blocks: [{ type: "buttons", buttons: [{ label: "Confirm", action: "confirm" }] }],
            },
          });
        } catch (err) {
          dispatcherOptions.onError(err);
        }
        return {
          counts: { tool: 0, block: 0, final: 1 },
          settledReceipt: receipt,
        };
      },
    );
    state.pollResponses = [{
      result: "success",
      events: [{ id: 8, type: "message", message: makePrivateMessage(messageId) }],
    }];

    await runMonitorOnce();

    const { createZulipDurableInboundReceiveJournal } = await import("./durable-receive.js");
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    await expect(journal.pending()).resolves.toEqual([]);
    expect(state.sendMessageZulip).toHaveBeenCalledTimes(2);
    expect(state.editZulipMessage).not.toHaveBeenCalled();
    expect(state.updateZulipMessageFlags).not.toHaveBeenCalled();

    await runMonitorOnce();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
    expect(state.sendMessageZulip).toHaveBeenCalledTimes(2);
  });

  it.each([
    { failureMode: "dispatcher rejection", messageId: 2108 },
    { failureMode: "failed final result", messageId: 2109 },
    { failureMode: "settled final failure", messageId: 2113 },
  ])(
    "keeps durable inbound retryable after $failureMode with no visible delivery",
    async ({ failureMode, messageId }) => {
      enableDurableInboundJournal();
      state.account.config.reactions = { enabled: true, clearOnFinish: false };
      let dispatchAttempts = 0;
      if (failureMode === "dispatcher rejection") {
        state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(
          async () => {
            dispatchAttempts += 1;
            throw new Error("synthetic durable dispatch failure");
          },
        );
      } else if (failureMode === "failed final result") {
        state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(
          async () => {
            dispatchAttempts += 1;
            return {
              counts: { tool: 0, block: 0, final: 0 },
              failedCounts: { tool: 0, block: 0, final: 1 },
            };
          },
        );
      } else {
        state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(
          async () => {
            dispatchAttempts += 1;
            return {
              counts: { tool: 0, block: 0, final: 1 },
              settledReceipt: {
                anyVisibleDelivered: false,
                counts: {
                  tool: { delivered: 0, deliveredNotVisible: 0, cancelled: 0, failedBeforeSend: 0, failedAfterSend: 0 },
                  block: { delivered: 0, deliveredNotVisible: 0, cancelled: 0, failedBeforeSend: 0, failedAfterSend: 0 },
                  final: { delivered: 0, deliveredNotVisible: 0, cancelled: 0, failedBeforeSend: 1, failedAfterSend: 0 },
                },
              },
            };
          },
        );
      }
      state.pollResponses = [
        {
          result: "success",
          events: [{ id: 4, type: "message", message: makeChannelMessage(messageId) }],
        },
      ];

      await runMonitorOnce();

      const { createZulipDurableInboundReceiveJournal } = await import("./durable-receive.js");
      const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
      const completedStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
        namespace.includes(".completed."),
      )?.[1];
      await expect(journal.pending()).resolves.toHaveLength(1);
      await expect(completedStore?.entries()).resolves.toEqual([]);
      expect(state.addZulipReaction).toHaveBeenCalledWith(
        state.client,
        expect.objectContaining({ messageId: String(messageId), emojiName: "cross_mark" }),
      );
      expect(
        state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher,
      ).toHaveBeenCalledTimes(1);
      expect(dispatchAttempts).toBe(1);

      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher
        .mockReset()
        .mockImplementation(async ({ dispatcherOptions }) => {
          dispatchAttempts += 1;
          await dispatcherOptions.deliver({ text: "replayed reply" });
          return {
            counts: { tool: 0, block: 0, final: 1 },
            settledReceipt: {
              anyVisibleDelivered: true,
              counts: {
                tool: { delivered: 0, deliveredNotVisible: 0, cancelled: 0, failedBeforeSend: 0, failedAfterSend: 0 },
                block: { delivered: 0, deliveredNotVisible: 0, cancelled: 0, failedBeforeSend: 0, failedAfterSend: 0 },
                final: { delivered: 1, deliveredNotVisible: 0, cancelled: 0, failedBeforeSend: 0, failedAfterSend: 0 },
              },
            },
          };
        });
      await runMonitorOnce();

      await expect(journal.pending()).resolves.toEqual([]);
      await expect(completedStore?.entries()).resolves.toEqual([]);
      expect(
        state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher,
      ).toHaveBeenCalledTimes(1);
      expect(dispatchAttempts).toBe(2);
    },
  );

  it("completes durable inbound after a visible partial reply even when final delivery fails", async () => {
    enableDurableInboundJournal();
    state.account.config.markHandledRead = true;
    state.account.config.reactions = { enabled: true, clearOnFinish: false };
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ dispatcherOptions }) => {
        await dispatcherOptions.deliver({ text: "visible partial reply" });
        return {
          counts: { tool: 0, block: 1, final: 0 },
          failedCounts: { tool: 0, block: 0, final: 1 },
        };
      },
    );
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 5, type: "message", message: makeChannelMessage(2110) }],
      },
    ];

    await runMonitorOnce();

    const pendingStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".pending."),
    )?.[1];
    const completedStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".completed."),
    )?.[1];
    await expect(pendingStore?.entries()).resolves.toEqual([]);
    await expect(completedStore?.entries()).resolves.toEqual([]);
    expect(state.addZulipReaction).toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: "2110", emojiName: "cross_mark" }),
    );
    expect(
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher,
    ).toHaveBeenCalledTimes(1);
    expect(state.updateZulipMessageFlags).not.toHaveBeenCalled();
  });

  it("keeps durable journal store caps below the plugin state row limit", async () => {
    enableDurableInboundJournal();
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 2, type: "message", message: makeChannelMessage(2103) }],
      },
    ];

    await runMonitorOnce();

    const storeCaps = Array.from(state.durableStores.values()).map((store) => store.maxEntries);
    expect(storeCaps.length).toBeGreaterThan(0);
    expect(storeCaps.reduce((sum, value) => sum + value, 0)).toBeLessThan(1000);
  });

  it("replays pending durable inbound messages before polling", async () => {
    enableDurableInboundJournal();
    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
      serializeZulipDurableInboundMessage,
    } = await import("./durable-receive.js");
    const message = makeChannelMessage(2102);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    await journal.accept(durableId, {
      message: serializeZulipDurableInboundMessage(message),
      receivedAt: Date.now(),
    });

    await runMonitorOnce();

    await expect(journal.pending()).resolves.toEqual([]);
    expect(getZulipEventsWithRetryMock).toHaveBeenCalledTimes(1);
    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(1);
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it("retries only journal completion after a startup replay was delivered", async () => {
    enableDurableInboundJournal({ queueCompletionFailures: 1 });
    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
      serializeZulipDurableInboundMessage,
    } = await import("./durable-receive.js");
    const message = makePrivateMessage(99208);
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    await journal.accept(durableId, {
      message: serializeZulipDurableInboundMessage(message),
      receivedAt: Date.now(),
    });
    state.autoAbort = false;
    state.pollResponses = [{ result: "success", events: [] }];
    const controller = new AbortController();

    const monitorPromise = runMonitorOnce(controller);
    await vi.waitFor(() => {
      const queue = state.durableQueues.get(state.account.accountId);
      expect(queue?.complete).toHaveBeenCalledTimes(2);
    });
    controller.abort();
    await monitorPromise;

    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(1);
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it("aborts an active durable replay without starting the next pending record", async () => {
    enableDurableInboundJournal();
    state.autoAbort = false;
    state.account.config.reactions = { enabled: true };
    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
      serializeZulipDurableInboundMessage,
    } = await import("./durable-receive.js");
    const firstMessage = makeChannelMessage(2105);
    const secondMessage = makeChannelMessage(2106);
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    for (const [index, message] of [firstMessage, secondMessage].entries()) {
      await journal.accept(
        createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
          accountId: state.account.accountId,
          messageId: String(message.id),
        }),
        {
          message: serializeZulipDurableInboundMessage(message),
          receivedAt: Date.now(),
        },
        { receivedAt: 100 + index },
      );
    }
    let dispatchStarted!: () => void;
    const activeReplayStarted = new Promise<void>((resolve) => {
      dispatchStarted = resolve;
    });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ replyOptions }) => {
        dispatchStarted();
        if (!replyOptions.abortSignal?.aborted) {
          await new Promise<void>((resolve) => {
            replyOptions.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        return {
          counts: { tool: 0, block: 0, final: 0 },
          failedCounts: { tool: 0, block: 0, final: 1 },
        };
      },
    );

    const monitorPromise = runMonitorOnce();
    await activeReplayStarted;
    state.abortController?.abort();
    await expect(
      Promise.race([
        monitorPromise.then(() => "stopped"),
        new Promise<string>((resolve) => setTimeout(() => resolve("timed-out"), 250)),
      ]),
    ).resolves.toBe("stopped");

    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(1);
    expect(state.addZulipReaction).not.toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: String(secondMessage.id) }),
    );
    expect(state.removeZulipReaction).toHaveBeenCalledWith(
      state.client,
      expect.objectContaining({ messageId: String(firstMessage.id), emojiName: "eyes" }),
    );
    await expect(journal.pending()).resolves.toHaveLength(2);
  });

  it("completes a durable reply when abort races post-delivery subagent settlement", async () => {
    enableDurableInboundJournal();
    state.autoAbort = false;
    state.account.config.reactions = { enabled: true, clearOnFinish: false };
    const {
      createZulipDurableInboundMessageId,
      createZulipDurableInboundReceiveJournal,
      serializeZulipDurableInboundMessage,
    } = await import("./durable-receive.js");
    const message = makeChannelMessage(2107);
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    await journal.accept(
      createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
        accountId: state.account.accountId,
        messageId: String(message.id),
      }),
      {
        message: serializeZulipDurableInboundMessage(message),
        receivedAt: Date.now(),
      },
    );
    let subagentHideStarted!: () => void;
    const hideStarted = new Promise<void>((resolve) => {
      subagentHideStarted = resolve;
    });
    let releaseSubagentHide!: () => void;
    const allowHide = new Promise<void>((resolve) => {
      releaseSubagentHide = resolve;
    });
    state.removeZulipReaction.mockImplementation(async (_client, reaction) => {
      if (reaction.emojiName === "robot") {
        subagentHideStarted();
        await allowHide;
      }
    });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ ctx, dispatcherOptions }) => {
        await dispatcherOptions.deliver({ text: "committed reply" });
        const { handleZulipSubagentEnded, handleZulipSubagentSpawned } =
          await import("./subagent-reactions.js");
        const requesterSessionKey = String(ctx.SessionKey);
        await handleZulipSubagentSpawned(
          {
            runId: "durable-finish-race-run",
            childSessionKey: "durable-finish-race-child",
            requester: { channel: "zulip" },
          },
          { requesterSessionKey },
        );
        void handleZulipSubagentEnded(
          {
            runId: "durable-finish-race-run",
            targetSessionKey: "durable-finish-race-child",
          },
          { childSessionKey: "durable-finish-race-child" },
        );
        return { counts: { tool: 0, block: 0, final: 1 } };
      },
    );

    const monitorPromise = runMonitorOnce();
    await hideStarted;
    state.abortController?.abort();
    releaseSubagentHide();
    await monitorPromise;

    await expect(journal.pending()).resolves.toEqual([]);
    const completedStore = Array.from(state.durableStores.entries()).find(([namespace]) =>
      namespace.includes(".completed."),
    )?.[1];
    await expect(completedStore?.entries()).resolves.toEqual([]);

    state.removeZulipReaction.mockResolvedValue(undefined);
    state.autoAbort = true;
    await runMonitorOnce();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
  });

  it("retries same-process durable replay after a handler failure despite volatile dedupe", async () => {
    enableDurableInboundJournal();
    const message = makeChannelMessage(2104);
    state.core.channel.inbound.dispatch.mockRejectedValueOnce(
      new Error("synthetic post-dedupe failure"),
    );
    state.pollResponses = [
      {
        result: "success",
        events: [{ id: 2, type: "message", message }],
      },
    ];

    await runMonitorOnce();

    const { createZulipDurableInboundMessageId, createZulipDurableInboundReceiveJournal } =
      await import("./durable-receive.js");
    const durableId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(),
      accountId: state.account.accountId,
      messageId: String(message.id),
    });
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    await expect(journal.pending()).resolves.toEqual([
      expect.objectContaining({ id: durableId, attempts: 1 }),
    ]);

    state.pollResponses = [{ result: "success", events: [] }];
    await runMonitorOnce();

    await expect(journal.pending()).resolves.toEqual([]);
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(2);
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(2);
  });

  it("re-registers the Zulip event queue after a BAD_EVENT_QUEUE_ID response and still processes the message", async () => {
    state.pollResponses = [
      {
        result: "error",
        code: "BAD_EVENT_QUEUE_ID",
        msg: "Bad event queue id",
      },
      {
        result: "success",
        events: [{ id: 4, type: "message", message: makeChannelMessage(3001) }],
      },
    ];

    await runMonitorOnce();

    expect(registerZulipQueueMock).toHaveBeenCalledTimes(2);
    expect(state.core.channel.inbound.buildContext).toHaveBeenCalledTimes(1);
    expect(state.core.system.enqueueSystemEvent).not.toHaveBeenCalled();
  });

  it("journals a received batch tail on stop and replays aborted work without duplicate completion", async () => {
    enableDurableInboundJournal();
    state.autoAbort = false;
    const controller = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(async ({ replyOptions }: any) => {
      entered();
      if (!replyOptions.abortSignal.aborted) {
        await new Promise<void>((resolve) => replyOptions.abortSignal.addEventListener("abort", () => resolve(), { once: true }));
      }
      return { counts: { tool: 0, block: 0, final: 0 }, failedCounts: { final: 1 } };
    });
    const first = makeChannelMessage(9595001);
    const second = makeChannelMessage(9595002);
    state.pollResponses = [{ result: "success", events: [
      { id: 20, type: "message", message: first },
      { id: 21, type: "message", message: second },
    ] }];
    const { monitorZulipProvider } = await import("./monitor.js");
    const running = monitorZulipProvider({ config: state.core.config, abortSignal: controller.signal });
    await started;
    controller.abort();
    await running;
    expect(deleteZulipQueueMock).toHaveBeenCalledTimes(1);
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
    const { createZulipDurableInboundReceiveJournal } = await import("./durable-receive.js");
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    await expect(journal.pending()).resolves.toHaveLength(2);
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }: any) => {
      await dispatcherOptions.deliver({ text: "Recovered reply" }, { kind: "final" });
      return { counts: { tool: 0, block: 0, final: 1 } };
    });
    state.autoAbort = true;
    await runMonitorOnce();
    await expect(journal.pending()).resolves.toEqual([]);
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(3);
    state.pollResponses = [{ result: "success", events: [
      { id: 20, type: "message", message: first },
      { id: 21, type: "message", message: second },
    ] }];
    await runMonitorOnce();
    expect(state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(3);
  });

  it("deletes the event queue when startup durable replay fails", async () => {
    enableDurableInboundJournal();
    // Open the production journal first so its backing queue exists.
    const { createZulipDurableInboundReceiveJournal } = await import("./durable-receive.js");
    createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    const queue = Array.from(state.durableQueues.values())[0];
    queue.listPending.mockRejectedValueOnce(new Error("replay storage failure"));
    await expect(runMonitorOnce()).rejects.toThrow("replay storage failure");
    expect(deleteZulipQueueMock).toHaveBeenCalledTimes(1);
  });

  it("clears removed-account volatile dedupe without erasing restart protection", async () => {
    const message = makeChannelMessage(9595010);
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message }] }];
    await runMonitorOnce();
    const { clearZulipAccountMonitorCaches } = await import("./monitor.js");
    clearZulipAccountMonitorCaches(state.account.accountId);
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message }] }];
    await runMonitorOnce();
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(1);
    clearZulipAccountMonitorCaches(state.account.accountId, true);
    state.pollResponses = [{ result: "success", events: [{ id: 1, type: "message", message }] }];
    await runMonitorOnce();
    expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(2);
  });

  it("reads committed next-message DM policy without replacing the registered queue", async () => {
    state.autoAbort = false;
    const controller = new AbortController();
    let committed = { channels: { zulip: { dmPolicy: "open" } } } as any;
    const { resolveZulipRuntimeAccount } = await import("./accounts.js");
    vi.mocked(resolveZulipRuntimeAccount).mockImplementation(async ({ cfg }) => ({
      ...state.account, config: cfg.channels!.zulip as any,
    }));
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(async () => {
      committed = { channels: { zulip: { dmPolicy: "disabled" } } };
    });
    getZulipEventsWithRetryMock.mockImplementationOnce(async () => ({ result: "success", events: [
      { id: 1, type: "message", message: makePrivateMessage(9595020) },
      { id: 2, type: "message", message: makePrivateMessage(9595021) },
    ] }));
    getZulipEventsWithRetryMock.mockImplementationOnce(async () => {
      controller.abort();
      return { result: "success", events: [] };
    });
    try {
      const { monitorZulipProvider } = await import("./monitor.js");
      await monitorZulipProvider({ config: committed, getConfig: () => committed, abortSignal: controller.signal });
      expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(1);
      expect(registerZulipQueueMock).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
      vi.mocked(resolveZulipRuntimeAccount).mockImplementation(async () => state.account);
    }
  });

  it.skipIf(!onPinnedOpenClaw)("actual pinned core cancels an accepted turn before its serialized repeated stop can run", async () => {
    state.autoAbort = false;
    let committed = { channels: { zulip: {
      url: "https://zulip.example", email: "bot@example.org", apiKey: ["fixture", "original"].join("-"),
    } } } as any;
    (state.core.config as any).current = () => committed;
    const dist = dirname(dirname(createRequire(import.meta.url).resolve("openclaw/plugin-sdk/core")));
    const managerFile = (await readdir(dist)).find((name) => name.startsWith("server-channels-") && name.endsWith(".mjs"));
    expect(managerFile).toBeDefined();
    const { createChannelManager } = await import(pathToFileURL(join(dist, managerFile!)).href);
    const { zulipPlugin } = await import("../channel.js");
    const registry = {
      plugins: [{ id: "zulip", status: "loaded", channelIds: ["zulip"] }],
      channels: [{ pluginId: "zulip", plugin: zulipPlugin }],
      sessionSchedulerJobs: [], sessionExtensions: [], runtimeLifecycles: [], agentEventSubscriptions: [],
      services: [], reloads: [], httpRoutes: [],
    };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const manager = createChannelManager({ getRuntimeConfig: () => committed, getPluginRegistry: () => registry,
      channelLogs: { zulip: log }, channelRuntimeEnvs: { zulip: {} } });
    let release!: () => void;
    const releaseTurn = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let cancellationObserved = false;
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(async ({ replyOptions }: any) => {
      entered();
      if (replyOptions.abortSignal.aborted) cancellationObserved = true;
      else replyOptions.abortSignal.addEventListener("abort", () => { cancellationObserved = true; }, { once: true });
      await releaseTurn;
      return { counts: { final: 0 }, failedCounts: { final: 1 } };
    });
    state.pollResponses = [{ result: "success", events: [
      { id: 1, type: "message", message: makeChannelMessage(9595030) },
    ] }];
    try {
      await manager.startChannel("zulip", "default");
      await started;
      committed = { channels: { zulip: {
        url: "https://replacement.example", email: "bot@example.org", apiKey: ["fixture", "replacement"].join("-"),
      } } };
      const reloading = manager.stopChannel("zulip", "default", { manual: false, routeHandoff: true });
      await vi.waitFor(() => expect(cancellationObserved).toBe(true));
      committed = {};
      const removing = manager.stopChannel("zulip", "default", { manual: false });
      expect(state.sendMessageZulip).not.toHaveBeenCalled();
      expect(registerZulipQueueMock).toHaveBeenCalledTimes(1);
      release();
      await Promise.all([reloading, removing]);
      expect(deleteZulipQueueMock).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await manager.stopChannel("zulip", "default");
    }
  });

  it("surfaces durable storage failure while journaling a stopped poll batch", async () => {
    enableDurableInboundJournal();
    state.autoAbort = false;
    const controller = new AbortController();
    const { createZulipDurableInboundMessageId, createZulipDurableInboundReceiveJournal } = await import("./durable-receive.js");
    createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    const queue = state.durableQueues.get(state.account.accountId);
    const enqueue = queue.enqueue.getMockImplementation();
    const tailId = createZulipDurableInboundMessageId({ identity: testDurableIdentity(), accountId: state.account.accountId, messageId: "9595041" });
    queue.enqueue.mockImplementation(async (id: string, ...args: any[]) => {
      if (id === tailId) throw new Error("stopped batch storage failure");
      return enqueue(id, ...args);
    });
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(async () => {
      controller.abort();
      return { counts: { final: 0 }, failedCounts: { final: 1 } };
    });
    state.pollResponses = [{ result: "success", events: [
      { id: 1, type: "message", message: makeChannelMessage(9595040) },
      { id: 2, type: "message", message: makeChannelMessage(9595041) },
    ] }];
    await expect(runMonitorOnce(controller)).rejects.toThrow("stopped batch storage failure");
    expect(deleteZulipQueueMock).not.toHaveBeenCalled();
  });

  it("strictly preserves cancellation-before-admission instead of silently falling back to live delivery", async () => {
    enableDurableInboundJournal();
    state.autoAbort = false;
    const controller = new AbortController();
    state.streamSubscriptions = [];
    fetchZulipStreamMock.mockImplementationOnce(async () => {
      controller.abort();
      return { stream_id: 7, name: "debbie" };
    });
    const { createZulipDurableInboundReceiveJournal } = await import("./durable-receive.js");
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    const queue = state.durableQueues.get(state.account.accountId);
    queue.enqueue.mockRejectedValue(new Error("abort admission storage failure"));
    state.pollResponses = [{ result: "success", events: [{
      id: 1, type: "message", message: { ...makeChannelMessage(9595050), stream_id: 7, display_recipient: "" },
    }] }];
    const runtime = { log: vi.fn(), error: vi.fn() };
    await expect(runMonitorOnce(controller, runtime as any)).rejects.toThrow("abort admission storage failure");
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
    expect(state.sendMessageZulip).not.toHaveBeenCalled();
    expect(deleteZulipQueueMock).not.toHaveBeenCalled();
    await expect(journal.pending()).resolves.toEqual([]);
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("retaining unacknowledged queue queue-1"));
  });

  it("does not acknowledge a received event while its durable admission is pending", async () => {
    vi.useFakeTimers();
    enableDurableInboundJournal();
    state.autoAbort = false;
    const controller = new AbortController();
    const { createZulipDurableInboundReceiveJournal } = await import("./durable-receive.js");
    const journal = createZulipDurableInboundReceiveJournal(state.account.accountId, testDurableIdentity());
    const queue = state.durableQueues.get(state.account.accountId);
    const enqueue = queue.enqueue.getMockImplementation();
    let release!: () => void;
    const admission = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    queue.enqueue.mockImplementationOnce(async (...args: any[]) => {
      entered();
      await admission;
      return enqueue(...args);
    });
    state.pollResponses = [{ result: "success", events: [{ id: 10, type: "message", message: makeChannelMessage(9595060) }] }];
    const running = runMonitorOnce(controller);
    try {
      await started;
      await vi.advanceTimersByTimeAsync(250);
      expect(getZulipEventsWithRetryMock).toHaveBeenCalledTimes(1);
      expect(getZulipEventsWithRetryMock.mock.calls[0][1].lastEventId).toBe(0);
    } finally {
      controller.abort();
      release();
      await running;
    }
    expect(getZulipEventsWithRetryMock).toHaveBeenCalledTimes(1);
    await expect(journal.pending()).resolves.toHaveLength(1);
    expect(deleteZulipQueueMock).toHaveBeenCalledTimes(1);
  });

  it("refreshes dotted-name stream override enablement between messages without replacing the broad queue", async () => {
    state.autoAbort = false;
    const controller = new AbortController();
    let committed = { channels: { zulip: {
      streams: ["debbie"], groupPolicy: "open", dmPolicy: "open", requireMention: false,
      reactions: { enabled: false }, streamOverrides: {},
    } } } as any;
    state.streamSubscriptions.push({ stream_id: 7, name: "outside.group", invite_only: false,
      is_web_public: false, history_public_to_subscribers: true, subscribers: [999, 123] });
    const { resolveZulipRuntimeAccount } = await import("./accounts.js");
    vi.mocked(resolveZulipRuntimeAccount).mockImplementation(async ({ cfg }) => ({
      ...state.account, streams: (cfg.channels!.zulip as any).streams, config: cfg.channels!.zulip as any,
    }));
    state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(async () => {
      committed = { channels: { zulip: { ...committed.channels.zulip,
        streamOverrides: { "outside.group": { enabled: true } },
      } } };
    });
    getZulipEventsWithRetryMock.mockImplementationOnce(async () => ({ result: "success", events: [
      { id: 1, type: "message", message: makeChannelMessage(9595070) },
      { id: 2, type: "message", message: { ...makeChannelMessage(9595071), stream_id: 7, display_recipient: "outside.group" } },
    ] }));
    getZulipEventsWithRetryMock.mockImplementationOnce(async () => {
      controller.abort();
      return { result: "success", events: [] };
    });
    try {
      const { monitorZulipProvider } = await import("./monitor.js");
      await monitorZulipProvider({ config: committed, getConfig: () => committed, abortSignal: controller.signal });
      expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(2);
      expect(registerZulipQueueMock).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
      vi.mocked(resolveZulipRuntimeAccount).mockImplementation(async () => state.account);
    }
  });

  describe("queue continuity capabilities and identity", () => {
    it("resumes a legacy checkpoint without a realm limit and uses the 600-second default", async () => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      enableDurableInboundJournal();
      const { openZulipQueueCheckpoint } = await import("./queue-checkpoint.js");
      const { fingerprintZulipQueueRegistration, shouldHandoffZulipMessage, setZulipEditLimit, getZulipEditLimit } = await import("./client.js");
      await openZulipQueueCheckpoint(state.core.state, "default")!.save({ version: 1,
        realmOrigin: new URL(state.account.baseUrl).origin, botUserId: "999",
        registrationFingerprint: fingerprintZulipQueueRegistration({ eventTypes: ["message", "reaction"] }),
        queueId: "legacy-limit", lastEventId: 100 });
      setZulipEditLimit("default", state.client.baseUrl, 45);
      await runMonitorOnce();
      expect(registerZulipQueueMock).not.toHaveBeenCalled();
      expect(getZulipEventsWithRetryMock.mock.calls[0][1].queueId).toBe("legacy-limit");
      expect(getZulipEditLimit("default", state.client.baseUrl)).toBeUndefined();
      const now = Date.now();
      expect(shouldHandoffZulipMessage("default", state.client.baseUrl, now - 539_000)).toBe(false);
      expect(shouldHandoffZulipMessage("default", state.client.baseUrl, now - 540_000)).toBe(true);
    });
    it.each(["none", "current", "other"])("preserves the old fingerprint unless an account opts into polls: %s", async mode => {
      const optedIn = mode !== "none";
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      enableDurableInboundJournal();
      if (mode === "current") state.account.config.questions = { widget: "poll" };
      if (mode === "other") state.core.config.channels.zulip = { accounts: { another: { questions: { widget: "poll" } } } };
      const { openZulipQueueCheckpoint } = await import("./queue-checkpoint.js");
      const { fingerprintZulipQueueRegistration } = await import("./client.js");
      await openZulipQueueCheckpoint(state.core.state, "default")!.save({ version: 1,
        realmOrigin: new URL(state.account.baseUrl).origin, botUserId: "999",
        registrationFingerprint: fingerprintZulipQueueRegistration({ eventTypes: ["message", "reaction"] }),
        queueId: "pre-poll", lastEventId: 100 });
      await runMonitorOnce();
      expect(registerZulipQueueMock).toHaveBeenCalledTimes(optedIn ? 1 : 0);
      expect(getZulipEventsWithRetryMock.mock.calls[0][1].queueId).toBe(optedIn ? "queue-1" : "pre-poll");
    });
    it.each(["response", "thrown", "legacy thrown"])("replaces an expired saved queue after a %s error with a smaller cursor and an explicit gap", async form => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      enableDurableInboundJournal();
      const { openZulipQueueCheckpoint } = await import("./queue-checkpoint.js");
      const { fingerprintZulipQueueRegistration } = await import("./client.js");
      const checkpoint = openZulipQueueCheckpoint(state.core.state, "default")!;
      await checkpoint.save({ version: 1, realmOrigin: new URL(state.account.baseUrl).origin, botUserId: "999",
        registrationFingerprint: fingerprintZulipQueueRegistration({ eventTypes: ["message", "reaction"] }), queueId: "expired", lastEventId: 200 });
      const controller = new AbortController();
      getZulipEventsWithRetryMock.mockImplementationOnce(async () => {
        if (form === "thrown") {
          const actual = await vi.importActual<typeof import("./client.js")>("./client.js");
          const client = actual.createZulipClient({ baseUrl: "https://zulip.example", email: "bot@example.test", apiKey: "fixture",
            fetchImpl: vi.fn(async () => new Response(JSON.stringify({ result: "error", code: "BAD_EVENT_QUEUE_ID", msg: "queue unavailable" }),
              { status: 400, headers: { "content-type": "application/json" } })) });
          return client.request("/events");
        }
        if (form === "legacy thrown") throw new Error("Bad event queue id");
        return { result: "error", code: "BAD_EVENT_QUEUE_ID", msg: "Bad event queue" };
      }).mockImplementationOnce(async () => ({ result: "success", events: [{ id: 1, type: "heartbeat" }] }))
        .mockImplementationOnce(async () => { controller.abort(); return { result: "success", events: [] }; });
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      await runMonitorOnce(controller, runtime);
      expect(registerZulipQueueMock).toHaveBeenCalledTimes(1);
      expect(getZulipEventsWithRetryMock.mock.calls.slice(0, 3).map(([, params]) => [params.queueId, params.lastEventId]))
        .toEqual([["expired", 200], ["queue-1", 0], ["queue-1", 1]]);
      expect((await checkpoint.load())?.lastEventId).toBe(1);
      expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("gap unrecovered in Phase A"));
      expect(fetchZulipMessagesMock).not.toHaveBeenCalled();
    });

    it.each(["realmOrigin", "botUserId", "registrationFingerprint"])("registers fresh on a saved %s mismatch without historical requests", async field => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      enableDurableInboundJournal();
      const { openZulipQueueCheckpoint } = await import("./queue-checkpoint.js");
      const { fingerprintZulipQueueRegistration } = await import("./client.js");
      const value = { version: 1 as const, realmOrigin: new URL(state.account.baseUrl).origin, botUserId: "999",
        registrationFingerprint: fingerprintZulipQueueRegistration({ eventTypes: ["message", "reaction"] }), queueId: "saved", lastEventId: 200 };
      await openZulipQueueCheckpoint(state.core.state, "default")!.save({ ...value, [field]: "different" });
      await runMonitorOnce();
      expect(registerZulipQueueMock).toHaveBeenCalledTimes(1);
      expect(getZulipEventsWithRetryMock.mock.calls[0][1].queueId).toBe("queue-1");
      expect(fetchZulipMessagesMock).not.toHaveBeenCalled();
    });

    it("invalidates a saved checkpoint after five failed saves before continuing non-resumable", async () => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      enableDurableInboundJournal();
      const open = state.core.state!.openKeyedStore.getMockImplementation()!;
      let attempts = 0;
      state.core.state!.openKeyedStore.mockImplementation(options => {
        const store = open(options);
        if (options.namespace !== "zulip.queue-checkpoint.v1") return store;
        return { ...store, update: async () => { attempts++; throw new Error("checkpoint store down"); } };
      });
      const controller = new AbortController();
      getZulipEventsWithRetryMock.mockImplementationOnce(async () => { controller.abort(); return { result: "success", events: [] }; });
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      let done = false;
      const running = runMonitorOnce(controller, runtime).finally(() => { done = true; });
      try {
        await pumpUntil(() => done);
        await running;
        expect(attempts).toBe(5);
        expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("switching to non-resumable"));
        const { openZulipQueueCheckpoint } = await import("./queue-checkpoint.js");
        expect(await openZulipQueueCheckpoint(state.core.state, "default")!.load()).toBeUndefined();
        expect(deleteZulipQueueMock).toHaveBeenCalledTimes(1);
      } finally { controller.abort(); await running; }
    });
  });

  describe("polling error classification", () => {
    it.each(["batch", "structured polling"])("does not replace the event queue for bad-queue text in a %s error", async source => {
      const poll = getZulipEventsWithRetryMock.getMockImplementation()!;
      const controller = new AbortController();
      state.autoAbort = false;
      let failed = false;
      const runtime = { log: vi.fn((line: string) => {
        if (source === "batch" && !failed && line.includes("poll ok")) { failed = true; throw new Error("Bad event queue in logging backend"); }
      }), error: vi.fn(() => { controller.abort(); }), exit: vi.fn() };
      if (source === "structured polling") {
        const actual = await vi.importActual<typeof import("./client.js")>("./client.js");
        const client = actual.createZulipClient({ baseUrl: "https://zulip.example", email: "bot@example.test", apiKey: "fixture",
          fetchImpl: vi.fn(async () => new Response(JSON.stringify({ result: "error", code: "OTHER_ERROR", msg: "Bad event queue in upstream diagnostic" }), { status: 400, headers: { "content-type": "application/json" } })) });
        getZulipEventsWithRetryMock.mockImplementationOnce(() => client.request("/events"));
      }
      else getZulipEventsWithRetryMock.mockResolvedValueOnce({ result: "success", events: [] });
      getZulipEventsWithRetryMock.mockImplementationOnce(async () => { controller.abort(); return { result: "success", events: [] }; });
      try {
        await runMonitorOnce(controller, runtime);
        expect(registerZulipQueueMock).toHaveBeenCalledTimes(1);
        expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("zulip polling error"));
      } finally { controller.abort(); getZulipEventsWithRetryMock.mockReset().mockImplementation(poll); }
    });

    it.each(["BAD_EVENT_QUEUE_ID", "OTHER_ERROR"])("handles real HTTP polling error code %s without text misclassification", async code => {
      const poll = getZulipEventsWithRetryMock.getMockImplementation()!;
      const actual = await vi.importActual<typeof import("./client.js")>("./client.js");
      const client = actual.createZulipClient({ baseUrl: "https://zulip.example", email: "bot@example.test", apiKey: "fixture",
        fetchImpl: vi.fn(async () => new Response(JSON.stringify({ result: "error", code, msg: code === "BAD_EVENT_QUEUE_ID" ? "queue unavailable" : "bad event queue in unrelated diagnostic" }), { status: 400, headers: { "content-type": "application/json" } })) });
      const controller = new AbortController();
      const runtime = { log: vi.fn(), error: vi.fn(() => controller.abort()), exit: vi.fn() };
      getZulipEventsWithRetryMock.mockImplementationOnce((_client, params) => actual.getZulipEventsWithRetry(client, params))
        .mockImplementationOnce(async () => { controller.abort(); return { result: "success", events: [] }; });
      try {
        await runMonitorOnce(controller, runtime);
        expect(registerZulipQueueMock).toHaveBeenCalledTimes(code === "BAD_EVENT_QUEUE_ID" ? 2 : 1);
      } finally { controller.abort(); getZulipEventsWithRetryMock.mockReset().mockImplementation(poll); }
    });
  });

  describe.skipIf(!onPinnedOpenClaw)("REAL-storage Phase A release gate", () => {
    it("counts enabled accounts and warns only once across monitor starts above capacity", async () => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      const fixture = await realIngressFixture();
      state.core.config.channels.zulip.accounts = Object.fromEntries(["default", ...Array.from({ length: 10 }, (_, index) => `account-${index}`)].map(id => [id, {}]));
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      try {
        state.core.config.channels.zulip.accounts["account-0"].enabled = false;
        await runMonitorOnce(undefined, runtime);
        expect(runtime.error).not.toHaveBeenCalledWith(expect.stringContaining("10-account capacity"));
        state.core.config.channels.zulip.accounts["account-0"].enabled = true;
        await runMonitorOnce(undefined, runtime);
        await runMonitorOnce(undefined, runtime);
        expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("10-account capacity of zulip.queue-checkpoint.v1 and zulip.reaction-triggers.v1"));
        expect(runtime.error.mock.calls.filter(([line]) => line.includes("10-account capacity"))).toHaveLength(1);
        for (const namespace of ["zulip.queue-checkpoint.v1", "zulip.reaction-triggers.v1"]) {
          const options = state.core.state!.openKeyedStore.mock.calls.find(([options]) => options.namespace === namespace)![0];
          const store = state.core.state!.openKeyedStore(options);
          const ids = Object.keys(state.core.config.channels.zulip.accounts);
          for (const id of ids.slice(0, 10)) {
            await store.register(id, namespace.includes("reaction") ? { keys: [] } : {
              version: 1, realmOrigin: "https://zulip.example", botUserId: "999", registrationFingerprint: "fixture", queueId: "fixture", lastEventId: 0,
            });
          }
          expect(() => store.register(ids[10], { keys: [] })).toThrow();
          expect(await store.entries()).toHaveLength(10);
        }
      } finally { await fixture.dispose(); }
    });

    const prepareApprovalReplay = async (ageMs = 0, eventAgeMs = ageMs, legacyReceipt = false) => {
      const fixture = await realIngressFixture();
      const approvalId = "9f832b3e-561c-47df-a95c-beb76511a55a";
      const sender = "user8@zlp.pubnerd.app";
      Object.assign(state.account.config, { allowFrom: [sender], groupAllowFrom: [sender] });
      Object.assign(state.core.config.channels.zulip, { url: state.account.baseUrl, email: state.account.email, apiKey: "fixture", allowFrom: [sender] });
      state.core.channel.commands.shouldHandleTextCommands.mockReturnValue(true);
      state.core.channel.text.hasControlCommand.mockReturnValue(true);
      const message = { ...fixture.message(98511000), content: `/approve ${approvalId} allow-once` };
      const { fingerprintZulipDurableInboundIdentity } = await import("./durable-receive.js");
      await fixture.raw.enqueue(fixture.id(message.id), { message, ...(!legacyReceipt ? { receivedAt: Date.now() - ageMs } : {}), identityFingerprint: fingerprintZulipDurableInboundIdentity(testDurableIdentity()) }, { receivedAt: Date.now() - eventAgeMs });
      return { ...fixture, approvalId };
    };

    it("completes unauthorized well-formed approval replay as a logged no-op", async () => {
      const fixture = await prepareApprovalReplay();
      state.core.config.channels.zulip.allowFrom = ["other@example.test"];
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      try {
        await runMonitorOnce(undefined, runtime);
        expect(await fixture.raw.listPending({ limit: "all" })).toEqual([]);
        expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("recognized no-op"));
        expect(approvalGatewayMocks.resolve).not.toHaveBeenCalled();
        expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
      } finally { await fixture.dispose(); }
    });

    it("completes replayed approvals as logged no-ops when no approvers are configured", async () => {
      const fixture = await prepareApprovalReplay();
      state.core.config.channels.zulip.allowFrom = [];
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      try {
        await runMonitorOnce(undefined, runtime);
        expect(await fixture.raw.listPending({ limit: "all" })).toEqual([]);
        expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("recognized no-op"));
        expect(approvalGatewayMocks.resolve).not.toHaveBeenCalled();
        expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
      } finally { await fixture.dispose(); }
    });

    it.each(["recent", "old", "legacy"])("uses local receipt age for held approval expiry (%s receipt)", async receipt => {
      const oldLocal = receipt !== "recent";
      const fixture = await prepareApprovalReplay(oldLocal ? 24 * 60 * 60 * 1000 : 0, receipt === "legacy" ? 24 * 60 * 60 * 1000 : oldLocal ? 0 : 48 * 60 * 60 * 1000, receipt === "legacy");
      const { zulipApprovalReactions } = await import("./approval-reactions.js");
      const restore = vi.spyOn(zulipApprovalReactions, "restore").mockRejectedValueOnce(new Error("approval list unavailable"));
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      try {
        await runMonitorOnce(undefined, runtime);
        expect(await fixture.raw.listPending({ limit: "all" })).toHaveLength(oldLocal ? 0 : 1);
        if (oldLocal) expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("warning: expired held approval control"));
        else expect(runtime.log).not.toHaveBeenCalledWith(expect.stringContaining("warning: expired held approval control"));
        expect(approvalGatewayMocks.resolve).not.toHaveBeenCalled();
        expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
      } finally { restore.mockRestore(); await fixture.dispose(); }
    });

    it("restores replay using live approvers rather than the startup config", async () => {
      const fixture = await prepareApprovalReplay();
      const live = structuredClone(state.core.config);
      state.core.config.channels.zulip.allowFrom = [];
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      const controller = new AbortController();
      const { monitorZulipProvider } = await import("./monitor.js");
      state.abortController = controller;
      try {
        await monitorZulipProvider({ config: state.core.config, getConfig: () => live, runtime, abortSignal: controller.signal });
        expect(await fixture.raw.listPending({ limit: "all" })).toHaveLength(0);
        expect(approvalGatewayMocks.resolve).toHaveBeenCalledTimes(1);
        expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
      } finally { controller.abort(); await fixture.dispose(); }
    });

    it("wakes a held approval when live config gains approvers and stops on removal during a long poll", async () => {
      const fixture = await prepareApprovalReplay();
      const live = structuredClone(state.core.config);
      live.channels.zulip.allowFrom = [];
      state.core.config.channels.zulip.allowFrom = [];
      const controller = new AbortController();
      state.autoAbort = false;
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      // The first replay sees approvers after the initial observer was skipped.
      const { startZulipApprovalObserver } = await import("./approval-reactions.js");
      const approvals = await import("./approval-reactions.js");
      const start = vi.spyOn(approvals, "startZulipApprovalObserver").mockImplementationOnce(async params => {
        const observer = await startZulipApprovalObserver(params);
        live.channels.zulip.allowFrom = ["user8@zlp.pubnerd.app"];
        return observer;
      });
      let polling!: () => void;
      const polled = new Promise<void>(resolve => { polling = resolve; });
      getZulipEventsWithRetryMock.mockImplementationOnce(() => new Promise(resolve => {
        polling();
        controller.signal.addEventListener("abort", () => resolve({ result: "success", events: [] }), { once: true });
      }));
      const { monitorZulipProvider } = await import("./monitor.js");
      const running = monitorZulipProvider({ config: state.core.config, getConfig: () => live, runtime, abortSignal: controller.signal });
      try {
        await polled;
        expect(await fixture.raw.listPending({ limit: "all" })).toHaveLength(1);
        await vi.waitFor(() => expect(approvalGatewayMocks.resolve).toHaveBeenCalledTimes(1), { timeout: 4000 });
        await vi.waitFor(async () => expect(await fixture.raw.listPending({ limit: "all" })).toEqual([]));
        expect(approvalObserverMocks.create).toHaveBeenCalledTimes(1);
        live.channels.zulip.allowFrom = [];
        await vi.waitFor(() => expect(approvalObserverMocks.stop).toHaveBeenCalledTimes(1), { timeout: 2000 });
        expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
      } finally { controller.abort(); await running; start.mockRestore(); await fixture.dispose(); }
    });

    it("warns once per process for a missing observer scope across monitor starts and holds replay", async () => {
      const fixture = await prepareApprovalReplay();
      const { zulipApprovalReactions } = await import("./approval-reactions.js");
      const restore = vi.spyOn(zulipApprovalReactions, "restore").mockRejectedValue(new Error("GatewayClientRequestError: missing scope: operator.admin"));
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      try {
        await runMonitorOnce(undefined, runtime);
        await runMonitorOnce(undefined, runtime);
        expect(runtime.log.mock.calls.filter(([message]) => message.includes("missing scope: operator.admin"))).toHaveLength(1);
        expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("Gateway operator"));
        expect(runtime.error.mock.calls.filter(([message]) => message.includes("approval terminal observer failed"))).toHaveLength(0);
        expect(await fixture.raw.listPending({ limit: "all" })).toHaveLength(1);
        expect(approvalGatewayMocks.resolve).not.toHaveBeenCalled();
      } finally { restore.mockRestore(); await fixture.dispose(); }
    });

    it.each([false, true])("rechecks authorization after a late observer restoration (revoked: %s)", async revoked => {
      const fixture = await prepareApprovalReplay();
      const controller = new AbortController();
      state.autoAbort = false;
      let hello!: () => void;
      approvalObserverMocks.create.mockImplementationOnce(async options => {
        hello = options.onHelloOk;
        options.onConnectError(new Error("initial connect failed"));
        return { stop: approvalObserverMocks.stop, request: approvalObserverMocks.request };
      });
      getZulipEventsWithRetryMock.mockImplementationOnce(() => new Promise(resolve => {
        controller.signal.addEventListener("abort", () => resolve({ result: "success", events: [] }), { once: true });
      }));
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      const running = runMonitorOnce(controller, runtime);
      try {
        await vi.waitFor(() => expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("Approval restoration unavailable")));
        expect(await fixture.raw.listPending({ limit: "all" })).toHaveLength(1);
        if (revoked) state.core.config.channels.zulip.allowFrom = [];
        hello();
        await vi.waitFor(async () => expect(await fixture.raw.listPending({ limit: "all" })).toEqual([]));
        expect(approvalGatewayMocks.resolve).toHaveBeenCalledTimes(revoked ? 0 : 1);
        if (revoked) expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("recognized no-op"));
        expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
      } finally { controller.abort(); await running; await fixture.dispose(); }
    });

    it.each(["failure", "timeout", "abort"])("retains replayed approval controls when observer restoration ends in %s", async mode => {
      const fixture = await prepareApprovalReplay();
      const approvals = await import("./approval-reactions.js");
      const { zulipApprovalReactions } = approvals;
      const controller = new AbortController();
      const restore = vi.spyOn(zulipApprovalReactions, "restore");
      if (mode === "failure") restore.mockRejectedValueOnce(new Error("approval list unavailable"));
      else approvalObserverMocks.create.mockImplementationOnce(async () => ({ stop: approvalObserverMocks.stop }));
      const startObserver = approvals.startZulipApprovalObserver;
      let observerStarted!: (observer: Awaited<ReturnType<typeof startObserver>>) => void;
      const started = new Promise<Awaited<ReturnType<typeof startObserver>>>(resolve => { observerStarted = resolve; });
      const start = vi.spyOn(approvals, "startZulipApprovalObserver").mockImplementation(async params => {
        if (mode === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const observer = await startObserver(params);
        observerStarted(observer);
        return observer;
      });
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      const running = runMonitorOnce(controller, runtime);
      try {
        const observer = await started;
        if (mode === "timeout") {
          let settled = false;
          void observer.restorationReady.then(() => { settled = true; });
          await vi.advanceTimersByTimeAsync(9999);
          expect(settled).toBe(false);
          vi.advanceTimersByTime(1);
          vi.useRealTimers();
        }
        if (mode === "abort") controller.abort();
        expect(await observer.restorationReady).toBe(false);
        // Replay and shutdown use real SDK storage; only the observer deadline needs a fake clock.
        vi.useRealTimers();
        await running;
        expect(await fixture.raw.listPending({ limit: "all" })).toHaveLength(1);
        expect(approvalGatewayMocks.resolve).not.toHaveBeenCalled();
        expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
        if (mode !== "abort") expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("Approval restoration unavailable"));
      } finally { vi.useRealTimers(); controller.abort(); await running; start.mockRestore(); restore.mockRestore(); await fixture.dispose(); }
    });

    it.each(["exec", "plugin", "gone", "transport failure"])("routes an unbound replayed approval to typed resolution: %s", async outcome => {
      const fixture = await prepareApprovalReplay();
      const notFound = () => Object.assign(new Error("unknown or expired approval id"), { gatewayCode: "APPROVAL_NOT_FOUND" });
      if (outcome === "plugin") approvalGatewayMocks.resolve.mockRejectedValueOnce(notFound());
      if (outcome === "gone") approvalGatewayMocks.resolve.mockRejectedValue(notFound());
      if (outcome === "transport failure") approvalGatewayMocks.resolve.mockRejectedValue(new Error("gateway disconnected"));
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      try {
        await runMonitorOnce(undefined, runtime);
        expect(approvalGatewayMocks.resolve.mock.calls.map(([request]) => [request.approvalId, request.approvalKind]))
          .toEqual((outcome === "plugin" || outcome === "gone" ? ["exec", "plugin"] : ["exec"]).map(kind => [fixture.approvalId, kind]));
        expect(await fixture.raw.listPending({ limit: "all" })).toHaveLength(outcome === "transport failure" ? 1 : 0);
        expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
        if (outcome === "gone") expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("recognized no-op"));
      } finally { await fixture.dispose(); }
    });

    it("preserves authorized shutdown controls without side effects and handles them once after restart", async () => {
      const fixture = await realIngressFixture();
      const { zulipApprovalReactions } = await import("./approval-reactions.js");
      const { startDurableBindings } = await import("./durable-bindings.js");
      bindingStorageMock.open = (_plugin, options) => state.core.state!.openKeyedStore(options);
      startDurableBindings();
      const { buildApprovalPendingReplyPayload } = await import("openclaw/plugin-sdk/approval-runtime");
      const { zulipQuestionZformStore } = await import("./question-zform.js");
      const sender = "user8@zlp.pubnerd.app";
      const approvalId = "9f832b3e-561c-47df-a95c-beb76511a55a";
      const questionId = "ask_0123456789abcdef0123456789abcdef";
      Object.assign(state.account.config, { dmPolicy: "pairing", allowFrom: [sender], groupAllowFrom: [sender] });
      Object.assign(state.core.config.channels.zulip, {
        url: state.account.baseUrl, email: state.account.email, apiKey: "fixture", allowFrom: [sender],
      });
      state.core.channel.commands.shouldHandleTextCommands.mockReturnValue(true);
      state.core.channel.text.hasControlCommand.mockImplementation((text: string) => text.startsWith("/approve"));
      state.core.channel.groups.resolveRequireMention.mockReturnValue(true);
      state.upsertPairingRequest.mockResolvedValue({ code: "123456", created: true });
      questionRuntimeMocks.resolveOption.mockReset().mockResolvedValue({ status: "answered", questionId, optionValue: "Production" });
      zulipQuestionZformStore.clear();
      const preparation = zulipQuestionZformStore.prepare({
        channelData: { askUser: { questionId, optionValues: ["Production", "Staging"] } },
        presentation: { blocks: [{ type: "buttons", buttons: [
          { label: "Production", action: { type: "question", questionId, optionValue: "Production" } },
          { label: "Staging", action: { type: "question", questionId, optionValue: "Staging" } },
        ] }] },
      })!;
      expect(zulipQuestionZformStore.register({
        preparation, accountId: "default", conversation: { kind: "stream", stream: "4", topic: "zulip-plugin-pr" },
        authorizedSenderId: sender, sourceMessageId: "question-shutdown", sourceText: "Choose", client: state.client,
      })).toBe(true);
      const registerApproval = () => zulipApprovalReactions.register({
        cfg: state.core.config, accountId: "default", messageId: "approval-shutdown", client: state.client, sourceText: "Approval required",
        payload: buildApprovalPendingReplyPayload({ approvalId, approvalSlug: "9f832b3e", text: "Approval required", allowedDecisions: ["allow-once", "deny"] }),
      });
      const controller = new AbortController();
      try {
        await registerApproval();
        approvalObserverMocks.request.mockResolvedValue([{ id: approvalId }]);
        state.sendMessageZulip.mockClear();
        state.addZulipReaction.mockClear();
        state.removeZulipReaction.mockClear();
        state.editZulipMessage.mockClear();
        state.deleteZulipMessage.mockClear();
        const messages = [
          { ...fixture.message(98510000), content: `/approve ${approvalId} allow-once` },
          { ...fixture.message(98510001), content: `ocq1:${preparation.nonce}:0` },
          { ...makePrivateMessage(98510002, "new@example.test"), timestamp: Math.floor(Date.now() / 1000) },
          fixture.message(98510003),
          { ...fixture.message(98510004), sender_email: "stranger@example.test", sender_id: 456, content: `/approve ${approvalId} deny` },
        ];
        getZulipEventsWithRetryMock.mockImplementationOnce(async () => {
          controller.abort();
          return { result: "success", events: messages.map((message, index) => ({ id: index + 1, type: "message", message })) };
        });
        await runMonitorOnce(controller);
        expect((await fixture.raw.listPending({ limit: "all" })).map((row: any) => row.id))
          .toContain(fixture.id(messages[0].id));
        expect(approvalGatewayMocks.resolve).not.toHaveBeenCalled();
        expect(questionRuntimeMocks.resolveOption).not.toHaveBeenCalled();
        expect(state.upsertPairingRequest).not.toHaveBeenCalled();
        expect(state.sendMessageZulip).not.toHaveBeenCalled();
        expect(state.addZulipReaction).not.toHaveBeenCalled();
        expect(state.removeZulipReaction).not.toHaveBeenCalled();
        expect(state.editZulipMessage).not.toHaveBeenCalled();
        expect(state.deleteZulipMessage).not.toHaveBeenCalled();
        expect((await fixture.raw.listPending({ limit: "all" })).map((row: any) => row.id).sort())
          .toEqual(messages.slice(0, 3).map(message => fixture.id(message.id)).sort());

        // Only the production observer/onHelloOk path restores the binding on restart.
        let releaseRestoration!: (value: unknown) => void;
        approvalObserverMocks.request.mockImplementationOnce(() => new Promise(resolve => { releaseRestoration = resolve; }));
        state.sendMessageZulip.mockClear();
        const restarting = runMonitorOnce();
        await vi.waitFor(() => expect(releaseRestoration).toBeTypeOf("function"));
        // The journal must still own the control while restoration is blocked.
        expect((await fixture.raw.listPending({ limit: "all" })).map((row: any) => row.id)).toContain(fixture.id(messages[0].id));
        expect(approvalGatewayMocks.resolve).not.toHaveBeenCalled();
        expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
        releaseRestoration([{ id: approvalId }]);
        await restarting;
        await runMonitorOnce();
        expect(approvalGatewayMocks.resolve.mock.calls.map(([params]) => [params.approvalId, params.decision]))
          .toEqual([[approvalId, "allow-once"]]);
        // Settlement must own the restored prompt, not the unbound fallback.
        expect(state.editZulipMessage).toHaveBeenCalledTimes(1);
        expect(state.editZulipMessage).toHaveBeenCalledWith(state.client, expect.objectContaining({ messageId: "approval-shutdown" }));
        expect(questionRuntimeMocks.resolveOption.mock.calls.map(([params]) => [params.questionId, params.optionValue]))
          .toEqual([[questionId, "Production"]]);
        expect(state.upsertPairingRequest.mock.calls.map(([params]) => params.id)).toEqual(["new@example.test"]);
        expect(state.sendMessageZulip.mock.calls.map(([target]) => target)).toEqual(["user:new@example.test"]);
        expect(await fixture.raw.listPending({ limit: "all" })).toEqual([]);
        expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
      } finally {
        controller.abort(); zulipQuestionZformStore.clear(); zulipApprovalReactions.clearAccount("default"); await fixture.dispose();
      }
    });

    it("gates non-resumable shutdown preservation by mention policy and stops at Full", async () => {
      const fixture = await realIngressFixture();
      try {
        await fixture.seed(249, true);
        state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockRejectedValue(new Error("synthetic retryable delivery"));
        state.account.requireMention = true;
        state.core.channel.groups.resolveRequireMention.mockReturnValue(true);
        const controller = new AbortController();
        getZulipEventsWithRetryMock.mockImplementationOnce(async () => {
          controller.abort();
          return { result: "success", events: [
            { id: 1, type: "message", message: fixture.message(98500000) },
            { id: 3, type: "message", flags: ["mentioned"], message: fixture.message(98500001) },
            { id: 9, type: "message", flags: ["mentioned"], message: fixture.message(98500002) },
          ] };
        });
        await runMonitorOnce(controller, { log: vi.fn(), error: vi.fn(), exit: vi.fn() });
        const rows = await fixture.raw.listPending({ limit: "all" });
        expect(rows).toHaveLength(250);
        expect(rows.some((row: any) => row.id === fixture.id(98500000))).toBe(false);
        expect(rows.some((row: any) => row.id === fixture.id(98500001))).toBe(true);
        expect(rows.some((row: any) => row.id === fixture.id(98500002))).toBe(false);
        expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(249);
      } finally { await fixture.dispose(); }
    });

    it("throws abort preservation at Full without acknowledging or journaling the stopped event", async () => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      state.autoAbort = false;
      const fixture = await realIngressFixture();
      await fixture.seed(250);
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockRejectedValue(new Error("synthetic retryable delivery"));
      const controller = new AbortController();
      const read = fixture.raw.listClaims;
      let armed = false;
      fixture.raw.listClaims = async () => {
        const claims = await read();
        if (armed) { armed = false; controller.abort(); }
        return claims;
      };
      getZulipEventsWithRetryMock.mockImplementationOnce(async () => {
        armed = true;
        return { result: "success", events: [{ id: 7, type: "message", message: fixture.message(98900000) }] };
      });
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      const settled = runMonitorOnce(controller, runtime).catch(error => error);
      try {
        expect((await settled).message).toContain("Zulip aborted receive preservation failed");
        expect((await settled).message).toContain("ingress full");
        expect(getZulipEventsWithRetryMock).toHaveBeenCalledTimes(1);
        expect(deleteZulipQueueMock).not.toHaveBeenCalled();
        expect(await fixture.raw.listPending({ limit: "all" })).toHaveLength(250);
        expect(fixture.admissions).not.toContain(fixture.id(98900000));
        const { openZulipQueueCheckpoint } = await import("./queue-checkpoint.js");
        expect((await openZulipQueueCheckpoint(state.core.state, "default")!.load())?.lastEventId).toBe(0);
      } finally {
        controller.abort(); await settled; await fixture.dispose();
        getZulipEventsWithRetryMock.mockReset().mockImplementation(async () => ({ result: "success", events: [] }));
      }
    });

    it.each(["transient", "permanent", "gone-result", "timeout", "shutdown", "no Other", "invalid answer", "validation", "transient settlement"])("retains the ordered prefix with %s during a poll vote", async failure => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      state.autoAbort = false;
      state.account.config.allowFrom = ["user8@zlp.pubnerd.app"];
      state.account.config.groupAllowFrom = ["user8@zlp.pubnerd.app"];
      state.account.config.questions = { widget: "poll" };
      const fixture = await realIngressFixture();
      const { openZulipQueueCheckpoint } = await import("./queue-checkpoint.js");
      const { fingerprintZulipQueueRegistration } = await import("./client.js");
      const { zulipQuestionZformStore: store } = await import("./question-zform.js");
      const checkpoint = openZulipQueueCheckpoint(state.core.state, "default")!;
      await checkpoint.save({ version: 1, realmOrigin: new URL(state.account.baseUrl).origin,
        botUserId: "999", registrationFingerprint: fingerprintZulipQueueRegistration({ eventTypes: ["message", "reaction"] }),
        queueId: "pre-poll", lastEventId: 99 });
      const questionId = "ask_0123456789abcdef0123456789abcdef";
      const coreFailure = ["invalid answer", "validation", "transient settlement"].includes(failure);
      const addedVote = coreFailure || failure === "no Other";
      store.clear();
      const preparation = store.prepare({ channelData: { askUser: { questionId, optionValues: ["One", "Two"] } },
        presentation: { blocks: [{ type: "buttons", buttons: [...["One", "Two"].map(optionValue => ({
          label: optionValue, action: { type: "question" as const, questionId, optionValue },
        })), ...(coreFailure ? [{ label: "Other…", action: { type: "question" as const, questionId, intent: "custom-input" as const } }] : [])] }] } }, "poll")!;
      const warn = vi.fn();
      store.register({ preparation, accountId: "default", client: state.client,
        conversation: { kind: "stream", stream: "4", topic: "zulip-plugin-pr" },
        authorizedSenderId: "user8@zlp.pubnerd.app", sourceMessageId: "9100", sourceText: preparation.pollContent!, logWarn: warn });
      questionRuntimeMocks.resolveOption.mockReset().mockImplementation(async ({ optionValue }) => ({ status: "answered", questionId, optionValue }));
      if (addedVote) questionRuntimeMocks.resolveOption.mockRejectedValueOnce(failure === "transient settlement"
        ? new Error("gateway temporarily unavailable")
        : Object.assign(new Error(failure === "validation" ? "invalid question.resolve params: answers" : "invalid answer"), {
          name: "GatewayClientRequestError", gatewayCode: "INVALID_REQUEST",
          details: failure === "validation" ? undefined : { reason: "QUESTION_INVALID_ANSWER" },
        }));
      let fail = !addedVote;
      let lookupStarted = false;
      let lookupSignal: AbortSignal | undefined;
      state.client.request.mockClear().mockImplementation(async (path, init) => {
        if (path === "/users/8") {
          lookupStarted = true;
          lookupSignal ??= init?.signal;
          if (fail) {
            fail = false;
            if (failure === "gone-result") return { result: "error", msg: "No such user" } as never;
            if (failure === "timeout" || failure === "shutdown") return await new Promise(() => {});
            throw Object.assign(new Error("authenticated user lookup unavailable"), failure === "permanent" ? { status: 404 } : {});
          }
          return { result: "success", user: { user_id: 8, email: "user8@zlp.pubnerd.app", full_name: "Alice" } } as never;
        }
        if (path === "/messages/9100?allow_empty_topic_name=true") return { result: "success", message: { ...makeChannelMessage(9100), sender_id: "999" } } as never;
        if (path === "/submessage") return { result: "success" } as never;
        throw new Error(`Unexpected request ${path}`);
      });
      const submessage = (id: number, data: object) => ({ id, type: "submessage", message_id: 9100, sender_id: 8,
        msg_type: "widget", content: JSON.stringify(data) });
      const batch = [{ id: 1, type: "heartbeat" },
        ...(addedVote ? [submessage(3, { type: "new_option", idx: 1, option: "BBQ" })] : []),
        ...(!coreFailure || failure === "transient settlement" ? [submessage(5, { type: "vote", key: addedVote ? "8,1" : "canned,1", vote: 1 })] : []),
        ...(coreFailure ? [submessage(8, { type: "vote", key: "canned,1", vote: 1 })] : []),
        { id: 9, type: "heartbeat" }];
      const cursors: number[] = [];
      const controller = new AbortController();
      getZulipEventsWithRetryMock.mockImplementation(async (_client, params) => {
        cursors.push(params.lastEventId);
        if (params.lastEventId === 9) controller.abort();
        return { result: "success", events: batch.filter(event => event.id > params.lastEventId) };
      });
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      let done = false;
      const running = runMonitorOnce(controller, runtime).finally(() => { done = true; });
      try {
        if (failure === "timeout" || failure === "shutdown") {
          await pumpUntil(() => lookupStarted);
          if (failure === "shutdown") controller.abort();
          else await vi.advanceTimersByTimeAsync(10000);
        }
        await pumpUntil(() => done);
        await running;
        expect(cursors).toEqual(failure === "shutdown" ? [0] : failure === "transient settlement" ? [0, 1, 9]
          : addedVote || failure === "permanent" || failure === "gone-result" ? [0, 9] : [0, 1, 9]);
        expect(registerZulipQueueMock).toHaveBeenCalledTimes(1);
        expect(questionRuntimeMocks.resolveOption).toHaveBeenCalledTimes(coreFailure ? 2 : ["transient", "timeout"].includes(failure) ? 1 : 0);
        if (addedVote) {
          const submitted = questionRuntimeMocks.resolveOption.mock.calls.map(([params]) => params.optionValue);
          expect(submitted).toEqual(!coreFailure ? [] : failure === "transient settlement" ? ["BBQ", "BBQ"] : ["BBQ", "Two"]);
          const edits = state.client.request.mock.calls.filter(([path]) => path === "/submessage").map(([, init]) =>
            JSON.parse(new URLSearchParams(init!.body).get("content")!).question);
          expect(edits).toEqual(!coreFailure ? [] : failure === "transient settlement"
            ? ["Couldn't submit - tap again or reply in text", "Answered: BBQ by Alice"] : ["Answered: Two by Alice"]);
          expect(warn).toHaveBeenCalledTimes(coreFailure && failure !== "transient settlement" ? 1 : 0);
        }
        expect((await checkpoint.load())?.lastEventId).toBe(failure === "shutdown" ? 1 : 9);
        if (failure === "timeout" || failure === "shutdown") expect(lookupSignal?.aborted).toBe(true);
        expect((await checkpoint.load())?.registrationFingerprint).toBe(fingerprintZulipQueueRegistration({ eventTypes: ["message", "reaction", "submessage"] }));
        expect(await fixture.raw.listPending({ limit: "all" })).toEqual([]);
        expect(state.core.channel.inbound.dispatch).not.toHaveBeenCalled();
        if (failure === "transient") expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("authenticated user lookup unavailable"));
      } finally {
        controller.abort(); await running; store.clear(); await fixture.dispose();
      }
    });

    it("does not advance a prefix across an earlier deferred admission when later events finish first", async () => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      state.autoAbort = false;
      state.account.config.dmPolicy = "pairing";
      state.account.config.allowFrom = ["user8@zlp.pubnerd.app"];
      const fixture = await realIngressFixture();
      let release!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      readPairingAllowFromMock.mockImplementationOnce(async () => { await blocked; return []; });
      const enqueue = fixture.raw.enqueue;
      let fail = true;
      fixture.raw.enqueue = async (...args: any[]) => {
        if (fail && args[0] === fixture.id(98600000)) throw new Error("earlier admission unavailable");
        return enqueue(...args);
      };
      const batch = [
        { id: 1, type: "message", message: fixture.message(98600000) },
        { id: 9, type: "message", message: fixture.message(98600001) },
        { id: 17, type: "heartbeat" },
      ];
      const cursors: number[] = [];
      getZulipEventsWithRetryMock.mockImplementation(async (_client, params) => {
        cursors.push(params.lastEventId);
        return { result: "success", events: batch.filter(event => event.id > params.lastEventId) };
      });
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      const controller = new AbortController();
      const running = runMonitorOnce(controller, runtime);
      try {
        await pumpUntil(() => fixture.admissions.length === 1);
        expect(fixture.admissions).toEqual([fixture.id(98600001)]);
        release();
        await pumpUntil(() => cursors.length >= 2);
        expect(cursors).toEqual([0, 0]);
        fail = false;
        await pumpUntil(() => cursors.includes(17));
        expect(fixture.admissions.filter(id => id === fixture.id(98600001))).toHaveLength(1);
        expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(2);
      } finally {
        release(); controller.abort(); await running; await fixture.dispose();
        getZulipEventsWithRetryMock.mockReset().mockImplementation(async () => ({ result: "success", events: [] }));
      }
    });

    it.each(["resumed", "live"])("preserves all 100 old rows through a 200-event %s batch, drains, and retains the full suffix on stop", async mode => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      state.autoAbort = false;
      const fixture = await realIngressFixture();
      let controller = new AbortController();
      const { openZulipQueueCheckpoint } = await import("./queue-checkpoint.js");
      const { fingerprintZulipQueueRegistration } = await import("./client.js");
      const checkpoint = openZulipQueueCheckpoint(state.core.state, "default")!;
      if (mode === "resumed") await checkpoint.save({ version: 1, realmOrigin: new URL(state.account.baseUrl).origin,
        botUserId: "999", registrationFingerprint: fingerprintZulipQueueRegistration({ eventTypes: ["message", "reaction"] }), queueId: "saved-queue", lastEventId: 1000 });
      await fixture.seed(100);
      const oldIds = (await fixture.raw.listPending({ limit: "all" })).map((row: any) => row.id);
      const batch = Array.from({ length: 200 }, (_, index) => ({ id: 1001 + index * 2, type: "message", message: fixture.message(98100000 + index) }));
      const calls: number[] = [];
      getZulipEventsWithRetryMock.mockImplementation(async (_client, params) => {
        calls.push(params.lastEventId);
        return { result: "success", events: batch.filter(event => event.id > params.lastEventId) };
      });
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockRejectedValue(new Error("synthetic delivery unavailable"));
      const { monitorZulipProvider } = await import("./monitor.js");
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      let running = monitorZulipProvider({ config: state.core.config, abortSignal: controller.signal, runtime });
      try {
        await pumpUntil(() => calls.length >= 2);
        const full = await fixture.raw.listPending({ limit: "all" });
        expect({ pending: full.length,
          old: full.filter((row: any) => oldIds.includes(row.id)).length,
          incoming: full.filter((row: any) => Number(row.payload.message.id) >= 98100000).length,
        }).toEqual({ pending: 250, old: 100, incoming: 150 });
        expect(calls[1]).toBe(batch[149].id);
        expect((await checkpoint.load())?.lastEventId).toBe(batch[149].id);
        expect(registerZulipQueueMock).toHaveBeenCalledTimes(mode === "resumed" ? 0 : 1);
        const openStore = state.core.state!.openKeyedStore;
        const checkpointIndex = openStore.mock.calls.findLastIndex(([options]) => options.namespace === "zulip.queue-checkpoint.v1");
        const writes = vi.spyOn(openStore.mock.results[checkpointIndex].value, "update");
        const pollsAtFull = calls.length;
        await vi.advanceTimersByTimeAsync(1000);
        expect(calls).toHaveLength(pollsAtFull);
        await vi.advanceTimersByTimeAsync(30000);
        expect(calls).toHaveLength(pollsAtFull + 1);
        expect(writes).not.toHaveBeenCalled();
        writes.mockRestore();
        controller.abort();
        await running;
        expect(deleteZulipQueueMock).not.toHaveBeenCalled();
        expect((await fixture.raw.listPending({ limit: "all" })).length).toBe(250);
        expect((await checkpoint.load())?.lastEventId).toBe(batch[149].id);
        // Release retains usage; completion is the only capacity-releasing disposition.
        await fixture.journal.release(oldIds[0]);
        expect((await fixture.raw.listPending({ limit: "all" })).length).toBe(250);
        for (const id of oldIds.slice(0, 50)) await fixture.journal.complete(id);
        controller = new AbortController();
        running = monitorZulipProvider({ config: state.core.config, abortSignal: controller.signal, runtime });
        await pumpUntil(() => calls.some(cursor => cursor === batch[199].id));
        const drained = await fixture.raw.listPending({ limit: "all" });
        expect(drained).toHaveLength(250);
        expect(oldIds.slice(50).every((id: string) => drained.some((row: any) => row.id === id))).toBe(true);
        expect(batch.every(event => fixture.admissions.filter(id => id === fixture.id(event.message.id)).length === 1)).toBe(true);
        expect(Math.max(...fixture.observations)).toBeLessThanOrEqual(250);
        controller.abort();
        await running;
        expect(deleteZulipQueueMock).not.toHaveBeenCalled();
        expect((await fixture.raw.listPending({ limit: "all" })).length).toBe(250);
      } finally {
        controller.abort(); await running; await fixture.dispose();
        getZulipEventsWithRetryMock.mockReset().mockImplementation(async () => ({ result: "success", events: [] }));
      }
    }, 30000);

    it("retires a stale resumable checkpoint before a non-resumable run exceeds the completed receipt horizon", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      state.autoAbort = false;
      const fixture = await realIngressFixture();
      const { openZulipQueueCheckpoint } = await import("./queue-checkpoint.js");
      const { fingerprintZulipQueueRegistration } = await import("./client.js");
      const checkpoint = openZulipQueueCheckpoint(state.core.state, "default")!;
      await checkpoint.save({ version: 1, realmOrigin: new URL(state.account.baseUrl).origin, botUserId: "999",
        registrationFingerprint: fingerprintZulipQueueRegistration({ eventTypes: ["message", "reaction"] }), queueId: "still-valid-old", lastEventId: 0 });
      const batch = Array.from({ length: 801 }, (_, index) => ({ id: index + 1, type: "message", message: fixture.message(98700000 + index) }));
      const queues: string[] = [];
      let controller = new AbortController();
      getZulipEventsWithRetryMock.mockImplementation(async (_client, params) => {
        queues.push(params.queueId);
        const events = batch.filter(event => event.id > params.lastEventId);
        if (!events.length) controller.abort();
        return { result: "success", events };
      });
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      let done = false;
      let running = runMonitorOnce(controller, runtime).finally(() => { done = true; });
      try {
        await pumpUntil(() => done);
        await running;
        expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(801);
        expect(await checkpoint.load()).toBeUndefined();
        vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
        controller = new AbortController();
        getZulipEventsWithRetryMock.mockImplementation(async (_client, params) => {
          queues.push(params.queueId); controller.abort(); return { result: "success", events: [] };
        });
        done = false;
        running = runMonitorOnce(controller, runtime).finally(() => { done = true; });
        await pumpUntil(() => done);
        await running;
        expect(queues).not.toContain("still-valid-old");
        expect(registerZulipQueueMock).toHaveBeenCalledTimes(2);
        expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(801);
      } finally {
        controller.abort(); await running; await fixture.dispose();
        getZulipEventsWithRetryMock.mockReset().mockImplementation(async () => ({ result: "success", events: [] }));
      }
    }, 30000);

    it("retains the previous safe checkpoint and the primary receive error when shutdown checkpoint saving also fails", async () => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      state.autoAbort = false;
      const fixture = await realIngressFixture();
      const controller = new AbortController();
      let failFinal = false;
      fixture.raw.enqueue = async () => { failFinal = true; controller.abort(); throw new Error("receive write refused"); };
      const open = state.core.state!.openKeyedStore.getMockImplementation()!;
      state.core.state!.openKeyedStore.mockImplementation(options => {
        const store = open(options);
        if (options.namespace !== "zulip.queue-checkpoint.v1") return store;
        return { ...store, update: async (...args: any[]) => {
          if (failFinal) throw new Error("shutdown checkpoint refused");
          return store.update(...args);
        } };
      });
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      getZulipEventsWithRetryMock.mockImplementationOnce(async () => ({ result: "success", events: [{ id: 1, type: "message", message: fixture.message(98800000) }] }));
      const settled = runMonitorOnce(controller, runtime).catch(error => error);
      try {
        expect((await settled).message).toContain("Zulip aborted receive preservation failed");
        expect((await settled).message).toContain("receive write refused");
        expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("shutdown checkpoint failed, previous saved prefix remains"));
        expect(deleteZulipQueueMock).not.toHaveBeenCalled();
        const { openZulipQueueCheckpoint } = await import("./queue-checkpoint.js");
        expect((await openZulipQueueCheckpoint(state.core.state, "default")!.load())?.lastEventId).toBe(0);
        expect(await fixture.raw.listPending({ limit: "all" })).toEqual([]);
      } finally { controller.abort(); await settled; await fixture.dispose(); }
    });

    it("bounds an 800-event batch at the 200-event checkpoint failure and resumes without redispatching completed receipts", async () => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      state.autoAbort = false;
      const fixture = await realIngressFixture();
      const { openZulipQueueCheckpoint } = await import("./queue-checkpoint.js");
      const checkpoint = openZulipQueueCheckpoint(state.core.state, "default")!;
      const open = state.core.state!.openKeyedStore.getMockImplementation()!;
      let fail = true;
      state.core.state!.openKeyedStore.mockImplementation(options => {
        const store = open(options);
        if (options.namespace !== "zulip.queue-checkpoint.v1") return store;
        const update = store.update;
        return { ...store, update: async (...args: any[]) => {
          if (fail && (await fixture.raw.listPending({ limit: "all" })).length === 0 && fixture.admissions.length >= 200) throw new Error("checkpoint unavailable");
          return update(...args);
        } };
      });
      const batch = Array.from({ length: 800 }, (_, index) => ({ id: index * 2 + 1, type: "message", message: fixture.message(98300000 + index) }));
      const cursors: number[] = [];
      getZulipEventsWithRetryMock.mockImplementation(async (_client, params) => {
        cursors.push(params.lastEventId);
        return { result: "success", events: batch.filter(event => event.id > params.lastEventId) };
      });
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      const { monitorZulipProvider } = await import("./monitor.js");
      let controller = new AbortController();
      let running = monitorZulipProvider({ config: state.core.config, abortSignal: controller.signal, runtime });
      let settled = running.catch(error => error);
      try {
        await pumpUntil(() => runtime.error.mock.calls.some(([line]) => line.includes("checkpoint save failed")));
        expect(fixture.admissions).toHaveLength(200);
        expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(200);
        expect(cursors).toEqual([0]);
        expect((await checkpoint.load())?.lastEventId).toBe(0);
        controller.abort();
        expect(await settled).toBeInstanceOf(Error);
        fail = false;
        controller = new AbortController();
        running = monitorZulipProvider({ config: state.core.config, abortSignal: controller.signal, runtime });
        settled = running.catch(error => error);
        await pumpUntil(() => cursors.includes(batch[799].id));
        expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(800);
        expect(fixture.admissions).toHaveLength(800);
        expect((await checkpoint.load())?.lastEventId).toBe(batch[799].id);
        expect(registerZulipQueueMock).toHaveBeenCalledTimes(1);
      } finally {
        fail = false; controller.abort(); await settled; await fixture.dispose();
        getZulipEventsWithRetryMock.mockReset().mockImplementation(async () => ({ result: "success", events: [] }));
      }
    }, 30000);

    it("serializes competing admissions at 249, keeps duplicates and releases occupied, and reconciles raw read and write failures", async () => {
      const fixture = await realIngressFixture();
      try {
        await fixture.seed(249);
        const claim = vi.fn(async () => true);
        const results = await Promise.all(Array.from({ length: 4 }, (_, index) => fixture.journal.accept(`new-${index}`, { message: {}, receivedAt: Date.now() }, undefined, claim)));
        expect(results.map(result => result.kind)).toEqual(["accepted", "full", "full", "full"]);
        expect(claim).toHaveBeenCalledTimes(1);
        expect((await fixture.journal.accept("new-0", { message: {}, receivedAt: Date.now() })).kind).toBe("pending");
        await fixture.journal.release("new-0");
        expect((await fixture.journal.accept("new-1", { message: {}, receivedAt: Date.now() })).kind).toBe("full");
        await fixture.journal.complete("new-0");
        const read = vi.spyOn(fixture.raw, "listClaims").mockRejectedValueOnce(new Error("raw unavailable"));
        await expect(fixture.journal.accept("new-1", { message: {}, receivedAt: Date.now() })).rejects.toThrow("raw unavailable");
        read.mockRestore();
        expect((await fixture.journal.accept("new-1", { message: {}, receivedAt: Date.now() })).kind).toBe("accepted");
        expect(await fixture.journal.pending()).toHaveLength(250);
        expect(Math.max(...fixture.observations)).toBe(250);
      } finally { await fixture.dispose(); }
    });

    it("counts distinct claimed and legacy IDs as occupied without double-counting physical duplicates", async () => {
      const fixture = await realIngressFixture();
      try {
        await fixture.seed(249);
        const first = (await fixture.raw.listPending({ limit: "all" }))[0];
        expect(await fixture.raw.claim(first.id, { ownerId: "fixture" })).not.toBeNull();
        const options = state.core.state!.openKeyedStore.mock.calls.find(([options]) => options.namespace.includes(".pending."))![0];
        const legacy = state.core.state!.openKeyedStore(options);
        await legacy.register(first.id, first);
        expect((await fixture.journal.accept("new", { message: {}, receivedAt: Date.now() })).kind).toBe("accepted");
        await fixture.journal.complete("new");
        await legacy.register("legacy-only", { ...first, id: "legacy-only" });
        expect((await fixture.journal.accept("next", { message: {}, receivedAt: Date.now() })).kind).toBe("full");
        expect(await fixture.raw.listClaims()).toHaveLength(1);
        expect(await fixture.raw.listPending({ limit: "all" })).toHaveLength(248);
      } finally { await fixture.dispose(); }
    });

    it.each(["enqueue", "unknown claim"])("keeps a reaction unclaimed at Full and resumes its owned pending admission across %s failure and restart", async fault => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      state.autoAbort = false;
      state.account.config.reactionTriggers = { enabled: true };
      const fixture = await realIngressFixture();
      await fixture.seed(250);
      const old = (await fixture.raw.listPending({ limit: "all" }))[0].id;
      const reaction = { id: 3, type: "reaction", op: "add", message_id: 98400000, user_id: 123, emoji_name: "fast_forward", reaction_type: "unicode_emoji" };
      state.client.request.mockImplementation(async (path: string) => path === "/users/123"
        ? { result: "success", user: { user_id: 123, email: "user8@zlp.pubnerd.app", full_name: "Ian F", is_bot: false } }
        : { result: "success", message: { ...fixture.message(reaction.message_id), sender_id: 999 } });
      const cursors: number[] = [];
      getZulipEventsWithRetryMock.mockImplementation(async (_client, params) => {
        cursors.push(params.lastEventId);
        return { result: "success", events: params.lastEventId < reaction.id ? [reaction] : [] };
      });
      const enqueue = fixture.raw.enqueue;
      let fail = true;
      if (fault === "enqueue") fixture.raw.enqueue = async (...args: any[]) => {
          if (fail) { fail = false; throw new Error("reaction write unavailable"); }
          return enqueue(...args);
        };
      else {
        const open = state.core.state!.openKeyedStore.getMockImplementation()!;
        state.core.state!.openKeyedStore.mockImplementation(options => {
          const store = open(options);
          if (options.namespace !== "zulip.reaction-triggers.v1") return store;
          return { ...store, update: async (...args: any[]) => {
            const result = await store.update(...args);
            if (fail && result) { fail = false; throw new Error("reaction write unavailable"); }
            return result;
          } };
        });
      }
      state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockRejectedValue(new Error("synthetic retryable delivery"));
      const { monitorZulipProvider } = await import("./monitor.js");
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      let controller = new AbortController();
      let running = monitorZulipProvider({ config: state.core.config, abortSignal: controller.signal, runtime });
      const ledger = state.core.state!.openKeyedStore({ namespace: "zulip.reaction-triggers.v1", maxEntries: 10, overflowPolicy: "reject-new" });
      try {
        await pumpUntil(() => cursors.length >= 2);
        expect(await ledger.entries()).toEqual([]);
        expect(fail).toBe(true);
        await fixture.journal.complete(old);
        await pumpUntil(() => runtime.error.mock.calls.some(([line]) => line.includes("reaction write unavailable")));
        expect((await ledger.entries())[0].value.keys).toHaveLength(1);
        expect((await ledger.entries())[0].value.pendingAdmissions).toHaveLength(1);
        expect(cursors.every(cursor => cursor === 0)).toBe(true);
        if (fault === "unknown claim") {
          controller.abort(); await running;
          controller = new AbortController();
          running = monitorZulipProvider({ config: state.core.config, abortSignal: controller.signal, runtime });
        }
        await pumpUntil(() => cursors.includes(reaction.id));
        expect((await ledger.entries())[0].value.keys).toHaveLength(1);
        expect((await ledger.entries())[0].value.pendingAdmissions).toEqual([]);
        expect(fixture.admissions).toHaveLength(251);
        controller.abort(); await running;
        controller = new AbortController();
        const pollsBeforeRestart = cursors.length;
        running = monitorZulipProvider({ config: state.core.config, abortSignal: controller.signal, runtime });
        await pumpUntil(() => cursors.length > pollsBeforeRestart);
        expect(fixture.admissions).toHaveLength(251);
        expect((await ledger.entries())[0].value.keys).toHaveLength(1);
      } finally {
        controller.abort(); await running; await fixture.dispose();
        getZulipEventsWithRetryMock.mockReset().mockImplementation(async () => ({ result: "success", events: [] }));
        state.client.request.mockReset();
      }
    }, 30000);

    it.each(["pending", "accepted", "successful accepted"])("replays a %s reaction after admission finalization without duplicate dispatch", async admission => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      state.autoAbort = false;
      state.account.config.reactionTriggers = { enabled: true };
      const fixture = await realIngressFixture();
      const reaction = { id: 3, type: "reaction", op: "add", message_id: 98410000, user_id: 123, emoji_name: "fast_forward", reaction_type: "unicode_emoji" };
      state.client.request.mockImplementation(async (path: string) => path === "/users/123"
        ? { result: "success", user: { user_id: 123, email: "user8@zlp.pubnerd.app", full_name: "Ian F", is_bot: false } }
        : { result: "success", message: { ...fixture.message(reaction.message_id), sender_id: 999 } });
      getZulipEventsWithRetryMock.mockImplementation(async (_client, params) => ({ result: "success", events: params.lastEventId < 3 ? [reaction] : [] }));
      const enqueue = fixture.raw.enqueue;
      let enqueueFailed = false;
      if (admission === "pending") fixture.raw.enqueue = async (...args: any[]) => {
        const result = await enqueue(...args);
        if (!enqueueFailed) { enqueueFailed = true; throw new Error("enqueue committed then rejected"); }
        return result;
      };
      const open = state.core.state!.openKeyedStore.getMockImplementation()!;
      let finalized = false;
      state.core.state!.openKeyedStore.mockImplementation(options => {
        const store = open(options);
        if (options.namespace !== "zulip.reaction-triggers.v1") return store;
        return { ...store, update: async (...args: any[]) => {
          const result = await store.update(...args);
          if (!finalized && result && (await store.lookup(args[0]))?.pendingAdmissions?.length === 0) {
            finalized = true;
            if (admission !== "successful accepted") throw new Error("finalization committed then rejected");
          }
          return result;
        } };
      });
      const controller = new AbortController();
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      const running = runMonitorOnce(controller, runtime);
      try {
        await pumpUntil(() => finalized);
        await pumpUntil(async () => (await fixture.raw.listPending({ limit: "all" })).length === 0);
        await vi.advanceTimersByTimeAsync(2000);
        expect(fixture.admissions).toHaveLength(1);
        expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(1);
        if (admission !== "successful accepted") expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("finalization committed then rejected"));
        else expect(runtime.error).not.toHaveBeenCalledWith(expect.stringContaining("finalization committed then rejected"));
      } finally {
        controller.abort(); await running; await fixture.dispose(); state.client.request.mockReset();
      }
    }, 30000);

    it("replays 251 physical pending rows without count pruning and blocks a new reaction before claiming", async () => {
      vi.stubEnv("OPENCLAW_ALLOW_MULTI_GATEWAY", "");
      const fixture = await realIngressFixture();
      try {
        await fixture.seed(251);
        state.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockRejectedValue(new Error("synthetic retryable startup replay"));
        const controller = new AbortController();
        getZulipEventsWithRetryMock.mockImplementationOnce(async () => { controller.abort(); return { result: "success", events: [] }; });
        await runMonitorOnce(controller, { log: vi.fn(), error: vi.fn(), exit: vi.fn() });
        expect(state.core.channel.inbound.dispatch).toHaveBeenCalledTimes(251);
        expect(await fixture.journal.pending()).toHaveLength(251);
        const claim = vi.fn(async () => true);
        expect((await fixture.journal.accept("reaction", { message: {}, receivedAt: Date.now() }, undefined, claim)).kind).toBe("full");
        expect(claim).not.toHaveBeenCalled();
        const rows = await fixture.journal.pending();
        await fixture.journal.release(rows[0].id);
        expect(await fixture.journal.pending()).toHaveLength(251);
        await fixture.journal.complete(rows[0].id);
        expect(await fixture.journal.pending()).toHaveLength(250);
        await fixture.journal.complete(rows[1].id);
        expect((await fixture.journal.accept("reaction", { message: {}, receivedAt: Date.now() }, undefined, claim)).kind).toBe("accepted");
        expect(claim).toHaveBeenCalledTimes(1);
        expect((await fixture.journal.accept("reaction", { message: {}, receivedAt: Date.now() })).kind).toBe("pending");
        expect(await fixture.journal.pending()).toHaveLength(250);
      } finally { await fixture.dispose(); }
    });
  });

});
