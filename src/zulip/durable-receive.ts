import { createHash } from "node:crypto";
import { createDurableInboundReceiveJournalFromQueue } from "openclaw/plugin-sdk/channel-outbound";
import type { PluginJsonValue } from "openclaw/plugin-sdk/plugin-entry";

import { getZulipRuntime } from "../runtime.js";
import { hasAtomicMutations, openCompatibleKeyedStore, updateKeyedStore } from "./keyed-store.js";

const ZULIP_DURABLE_INBOUND_PENDING_MAX_ENTRIES = 250;
const ZULIP_DURABLE_INBOUND_COMPLETED_MAX_ENTRIES = 700;
const ZULIP_DURABLE_INBOUND_PENDING_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ZULIP_DURABLE_INBOUND_COMPLETED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type SerializedZulipDurableInboundMessage = PluginJsonValue;

export type ZulipDurableInboundPayload = {
  message: SerializedZulipDurableInboundMessage;
  receivedAt: number;
  identityFingerprint?: string;
};

export type ZulipDurableInboundMetadata = {
  queueEventId?: number;
};

export type ZulipDurableInboundCompletedMetadata = {
  queueEventId?: number;
};

type LegacyPendingRecord = {
  id: string;
  payload: ZulipDurableInboundPayload;
  metadata?: ZulipDurableInboundMetadata;
  receivedAt: number;
  updatedAt: number;
  attempts: number;
  lastAttemptAt?: number;
  lastError?: string;
};

type LegacyCompletedRecord = {
  id: string;
  completedAt: number;
  metadata?: ZulipDurableInboundCompletedMetadata;
};

function hashNamespacePart(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

export type ZulipDurableInboundIdentity = { realmUrl: string; botUserId: string | number };

export function fingerprintZulipDurableInboundIdentity(identity: ZulipDurableInboundIdentity): string {
  const origin = new URL(identity.realmUrl).origin;
  const botUserId = Number(identity.botUserId);
  if (origin === "null" || !Number.isSafeInteger(botUserId) || botUserId <= 0) {
    throw new Error("Durable inbound receive requires a verified realm and bot user ID");
  }
  return createHash("sha256").update(JSON.stringify([origin, botUserId])).digest("hex");
}

export function createZulipDurableInboundMessageId(params: {
  identity: ZulipDurableInboundIdentity;
  accountId: string;
  messageId: string;
}): string {
  return createHash("sha256")
    .update(JSON.stringify([params.accountId, fingerprintZulipDurableInboundIdentity(params.identity), params.messageId]))
    .digest("hex");
}

export function serializeZulipDurableInboundMessage<T>(
  message: T,
): SerializedZulipDurableInboundMessage {
  return JSON.parse(JSON.stringify(message)) as PluginJsonValue;
}

export function deserializeZulipDurableInboundMessage<T>(
  message: SerializedZulipDurableInboundMessage,
): T {
  return JSON.parse(JSON.stringify(message)) as T;
}

export function createZulipDurableInboundReceiveJournal(
  accountId: string,
  identity: ZulipDurableInboundIdentity,
  log?: (message: string) => void,
) {
  const identityFingerprint = fingerprintZulipDurableInboundIdentity(identity);
  let loggedIdentityDrop = false;
  const runtime = getZulipRuntime();
  if (typeof runtime.state?.openChannelIngressQueue !== "function") {
    throw new Error("durable plugin state is not available");
  }
  const accountPart = hashNamespacePart(accountId);
  const legacyPendingStore = openCompatibleKeyedStore<LegacyPendingRecord>(runtime.state, {
    namespace: `inbound.v1.pending.${accountPart}`,
    maxEntries: ZULIP_DURABLE_INBOUND_PENDING_MAX_ENTRIES,
    defaultTtlMs: ZULIP_DURABLE_INBOUND_PENDING_TTL_MS,
  });
  const legacyCompletedStore = openCompatibleKeyedStore<LegacyCompletedRecord>(runtime.state, {
    namespace: `inbound.v1.completed.${accountPart}`,
    maxEntries: ZULIP_DURABLE_INBOUND_COMPLETED_MAX_ENTRIES,
    defaultTtlMs: ZULIP_DURABLE_INBOUND_COMPLETED_TTL_MS,
  });
  if (!legacyPendingStore || !legacyCompletedStore) throw new Error("durable plugin state is not available");
  const queue = runtime.state.openChannelIngressQueue<ZulipDurableInboundPayload, ZulipDurableInboundMetadata, ZulipDurableInboundCompletedMetadata>({ accountId });
  const rawReadsAvailable = typeof queue?.listPending === "function" && typeof queue?.listClaims === "function";
  if (!rawReadsAvailable) throw new Error("durable ingress requires raw non-pruning pending and claim reads");
  let tail = Promise.resolve();
  const exclusive = async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = tail;
    let unlock!: () => void;
    tail = new Promise<void>(resolve => { unlock = resolve; });
    await previous;
    try { return await operation(); } finally { unlock(); }
  };
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of listeners) listener(); };
  const reservations = new Set<string>();
  let wasFull = false;
  const occupancy = async () => {
    const [pending, claims, legacy] = await Promise.all([
      queue.listPending({ limit: "all" }), queue.listClaims(), legacyPendingStore.entries(),
    ]);
    const ids = new Set([...pending, ...claims].map(row => row.id));
    for (const row of legacy) ids.add(row.key);
    for (const id of reservations) ids.add(id);
    const full = ids.size >= ZULIP_DURABLE_INBOUND_PENDING_MAX_ENTRIES;
    if (full && !wasFull) log?.(`zulip: durable ingress full (${ids.size}/250); retaining unacknowledged queue suffix`);
    wasFull = full;
    return { ids, pending };
  };
  const queueJournal = createDurableInboundReceiveJournalFromQueue<
    ZulipDurableInboundPayload,
    ZulipDurableInboundMetadata,
    ZulipDurableInboundCompletedMetadata
  >({
    queue: {
      ...queue,
      // An already-overfull store must drain, not lose acknowledged rows to count pruning.
      prune: async options => queue.prune({ ...options,
        pendingMaxEntries: Math.max(250, (await queue.listPending({ limit: "all" })).length) }),
    },
    retention: {
      pendingTtlMs: ZULIP_DURABLE_INBOUND_PENDING_TTL_MS,
      completedTtlMs: ZULIP_DURABLE_INBOUND_COMPLETED_TTL_MS,
      pendingMaxEntries: ZULIP_DURABLE_INBOUND_PENDING_MAX_ENTRIES,
      completedMaxEntries: ZULIP_DURABLE_INBOUND_COMPLETED_MAX_ENTRIES,
    },
  });

  const normalizeId = (id: string) => {
    const normalized = id.trim();
    if (!normalized) {
      throw new Error("Durable inbound receive id cannot be empty");
    }
    return normalized;
  };

  const reconcileLegacyCompletion = async (
    id: string,
    completed: LegacyCompletedRecord,
  ): Promise<void> => {
    try {
      await queueJournal.complete(id, {
        metadata: completed.metadata,
        completedAt: completed.completedAt,
      });
      return;
    } catch {
      let tombstoneExtended = false;
      try {
        await legacyCompletedStore.register(id, completed, {
          ttlMs: ZULIP_DURABLE_INBOUND_PENDING_TTL_MS,
        });
        tombstoneExtended = true;
      } catch {}
      if (tombstoneExtended) {
        try {
          await queueJournal.deletePending(id);
        } catch {}
      }
    }
  };

  const journal = {
    accept: async (
      id: string,
      payload: ZulipDurableInboundPayload,
      options?: { metadata?: ZulipDurableInboundMetadata; receivedAt?: number },
    ) => {
      const key = normalizeId(id);
      const completed = await legacyCompletedStore.lookup(key);
      if (completed) {
        try {
          await reconcileLegacyCompletion(key, completed);
        } catch {}
        return { kind: "completed" as const, duplicate: true as const, record: completed };
      }
      const pending = await legacyPendingStore.lookup(key);
      if (pending) {
        return { kind: "pending" as const, duplicate: true as const, record: pending };
      }
      const result = await queueJournal.accept(key, { ...payload, identityFingerprint }, options);
      let completedAfterAccept: LegacyCompletedRecord | undefined;
      try {
        completedAfterAccept = await legacyCompletedStore.lookup(key);
      } catch {
        if (result.kind === "accepted") {
          return {
            kind: "pending" as const,
            duplicate: true as const,
            record: result.record,
            retryInProcess: true as const,
          };
        }
        return result;
      }
      if (!completedAfterAccept) {
        return result;
      }
      try {
        await reconcileLegacyCompletion(key, completedAfterAccept);
      } catch {}
      return {
        kind: "completed" as const,
        duplicate: true as const,
        record: completedAfterAccept,
      };
    },
    pending: async () => {
      const legacyEntries = await legacyPendingStore.entries();
      const legacyPending: LegacyPendingRecord[] = [];
      for (const entry of legacyEntries) {
        if (await legacyCompletedStore.lookup(entry.key)) {
          await legacyPendingStore.delete(entry.key);
        } else {
          legacyPending.push(entry.value);
        }
      }
      const queuePending = (await occupancy()).pending;
      const records = new Map<string, LegacyPendingRecord>();
      for (const record of legacyPending) {
        records.set(record.id, record);
      }
      for (const record of queuePending) {
        const completed = await legacyCompletedStore.lookup(record.id);
        if (completed) {
          await reconcileLegacyCompletion(record.id, completed);
        } else {
          records.set(record.id, record);
        }
      }
      const matching: LegacyPendingRecord[] = [];
      for (const record of records.values()) {
        if (record.payload.identityFingerprint === identityFingerprint) {
          matching.push(record);
          continue;
        }
        // Older payloads contain no trustworthy receiving realm/bot identity.
        // Sender addresses and recipient IDs cannot establish that identity.
        if (!loggedIdentityDrop) {
          loggedIdentityDrop = true;
          log?.("zulip: dropping durable inbound entries with missing or mismatched realm/bot identity; old entries cannot be safely attributed");
        }
        await legacyPendingStore.delete(record.id);
        await queueJournal.deletePending(record.id);
      }
      return matching.sort(
        (left, right) => left.receivedAt - right.receivedAt || left.id.localeCompare(right.id),
      );
    },
    complete: async (
      id: string,
      options?: { metadata?: ZulipDurableInboundCompletedMetadata; completedAt?: number },
    ) => {
      const key = normalizeId(id);
      const legacyPending = await legacyPendingStore.lookup(key);
      const completedAt = options?.completedAt ?? Date.now();
      if (legacyPending) {
        const record: LegacyCompletedRecord = {
          id: key,
          completedAt,
          ...(options?.metadata === undefined ? {} : { metadata: options.metadata }),
        };
        await legacyCompletedStore.register(key, record, {
          ttlMs: ZULIP_DURABLE_INBOUND_COMPLETED_TTL_MS,
        });
      }
      await queueJournal.complete(key, { ...options, completedAt });
      if (legacyPending) {
        await legacyPendingStore.delete(key);
      }
    },
    release: async (
      id: string,
      options?: { lastError?: string; releasedAt?: number },
    ) => {
      const key = normalizeId(id);
      const pending = await legacyPendingStore.lookup(key);
      if (!pending) {
        return await queueJournal.release(key, options);
      }
      const releasedAt = options?.releasedAt ?? Date.now();
      if (hasAtomicMutations(legacyPendingStore)) {
        await updateKeyedStore(
          legacyPendingStore,
          key,
          (current) => current ? {
            ...current,
            updatedAt: releasedAt,
            attempts: current.attempts + 1,
            lastAttemptAt: releasedAt,
            ...(options?.lastError === undefined ? {} : { lastError: options.lastError }),
          } : undefined,
          { ttlMs: ZULIP_DURABLE_INBOUND_PENDING_TTL_MS },
        );
      } else {
        const next: LegacyPendingRecord = {
          ...pending,
          updatedAt: releasedAt,
          attempts: pending.attempts + 1,
          lastAttemptAt: releasedAt,
          ...(options?.lastError === undefined ? {} : { lastError: options.lastError }),
        };
        await legacyPendingStore.register(key, next, {
          ttlMs: ZULIP_DURABLE_INBOUND_PENDING_TTL_MS,
        });
      }
      return true;
    },
    deletePending: async (id: string) => {
      const key = normalizeId(id);
      const [legacyDeleted, queueDeleted] = await Promise.all([
        legacyPendingStore.delete(key),
        queueJournal.deletePending(key),
      ]);
      return legacyDeleted || queueDeleted;
    },
  };
  return {
    rawReadsAvailable,
    waitForCapacityChange: (signal?: AbortSignal, timeoutMs = 30000) => new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); listeners.delete(done); signal?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, timeoutMs);
      listeners.add(done);
      signal?.addEventListener("abort", done, { once: true });
      if (signal?.aborted) done();
    }),
    accept: (id: string, payload: ZulipDurableInboundPayload,
      options?: { metadata?: ZulipDurableInboundMetadata; receivedAt?: number },
      beforeAccept?: () => Promise<boolean>) => exclusive(async () => {
      const key = normalizeId(id);
      const { ids } = await occupancy();
      if (!ids.has(key) && ids.size >= 250) return { kind: "full" as const };
      reservations.add(key);
      try {
        if (beforeAccept && !await beforeAccept()) return { kind: "completed" as const, duplicate: true as const };
        return await journal.accept(key, payload, options);
      } finally { reservations.delete(key); }
    }),
    pending: () => exclusive(journal.pending),
    complete: (id: string, options?: { metadata?: ZulipDurableInboundCompletedMetadata; completedAt?: number }) =>
      exclusive(async () => { try { return await journal.complete(id, options); } finally { changed(); } }),
    release: (id: string, options?: { lastError?: string; releasedAt?: number }) =>
      exclusive(async () => { try { return await journal.release(id, options); } finally { changed(); } }),
    deletePending: (id: string) => exclusive(async () => { try { return await journal.deletePending(id); } finally { changed(); } }),
  };
}
