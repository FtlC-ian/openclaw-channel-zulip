import { hasAtomicMutations, openCompatibleKeyedStore, updateKeyedStore } from "./keyed-store.js";

export type ZulipQueueCheckpoint = {
  version: 1;
  realmOrigin: string;
  botUserId: string;
  registrationFingerprint: string;
  queueId: string;
  lastEventId: number;
  realmMessageContentEditLimitSeconds?: number | null;
};

export function openZulipQueueCheckpoint(state: unknown, accountId: string) {
  const store = openCompatibleKeyedStore<ZulipQueueCheckpoint>(state, {
    namespace: "zulip.queue-checkpoint.v1", maxEntries: 10, overflowPolicy: "reject-new",
  });
  if (!store || !hasAtomicMutations(store)) return undefined;
  const valid = (value: ZulipQueueCheckpoint | undefined): value is ZulipQueueCheckpoint => !!value &&
    value.version === 1 && typeof value.realmOrigin === "string" && typeof value.botUserId === "string" &&
    typeof value.registrationFingerprint === "string" && typeof value.queueId === "string" && !!value.queueId &&
    Number.isSafeInteger(value.lastEventId) && value.lastEventId >= -1;
  return {
    disable: () => store.delete(accountId),
    load: async () => { const value = await store.lookup(accountId); return valid(value) ? value : undefined; },
    save: async (value: ZulipQueueCheckpoint, expectedQueueId?: string) => {
      const applied = await updateKeyedStore(store, accountId, current => {
        if (current && current.queueId !== expectedQueueId && current.queueId !== value.queueId) {
          throw new Error("Stale queue checkpoint generation");
        }
        return current?.queueId === value.queueId && current.realmOrigin === value.realmOrigin &&
          current.botUserId === value.botUserId && current.registrationFingerprint === value.registrationFingerprint
          ? { ...value, lastEventId: Math.max(current.lastEventId, value.lastEventId) } : value;
      });
      if (!applied) throw new Error("Queue checkpoint was not saved");
    },
  };
}
