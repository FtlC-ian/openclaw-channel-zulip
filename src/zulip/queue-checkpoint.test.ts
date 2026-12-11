import { describe, expect, it } from "vitest";
import { openZulipQueueCheckpoint, type ZulipQueueCheckpoint } from "./queue-checkpoint.js";

describe("queue checkpoint state", () => {
  const initial: ZulipQueueCheckpoint = { version: 1, realmOrigin: "https://zulip.example", botUserId: "17", registrationFingerprint: "parameters", queueId: "old", lastEventId: 700 };
  function fixture(seed?: unknown) {
    let value = seed;
    const store = {
      lookup: async () => value,
      update: async (_key: string, update: (current: unknown) => unknown) => { value = update(value); return true; },
      delete: async () => { value = undefined; return true; },
    };
    return openZulipQueueCheckpoint({ openKeyedStore: () => store }, "default")!;
  }
  it("keeps a same-generation cursor monotonic, resets only the expected generation, and refuses stale writers", async () => {
    const state = fixture();
    await state.save(initial);
    await state.save({ ...initial, lastEventId: 2 });
    expect((await state.load())?.lastEventId).toBe(700);
    await state.save({ ...initial, queueId: "replacement", lastEventId: -1 }, "old");
    expect((await state.load())?.lastEventId).toBe(-1);
    await expect(state.save({ ...initial, lastEventId: 800 }, "old")).rejects.toThrow("Stale queue");
    expect((await state.load())?.queueId).toBe("replacement");
  });
  it.each([{ ...initial, version: 2 }, { ...initial, lastEventId: Infinity }, { ...initial, lastEventId: 1.1 }, { ...initial, botUserId: 17 }, { ...initial, queueId: "" }])("rejects incompatible stored fields %#", async value => {
    expect(await fixture(value).load()).toBeUndefined();
  });
  it("does not advertise continuity without atomic updates or after an unconfirmed save", async () => {
    expect(openZulipQueueCheckpoint({ openKeyedStore: () => ({}) }, "default")).toBeUndefined();
    const state = openZulipQueueCheckpoint({ openKeyedStore: () => ({ update: async () => false }) }, "default")!;
    await expect(state.save(initial)).rejects.toThrow("not saved");
  });
});
