import { describe, expect, it } from "vitest";
import { ZulipTopicEngagement } from "./engagement.js";

describe("engagement memory bounds", () => {
  it("evicts the least recently refreshed entry at capacity", () => {
    const store = new ZulipTopicEngagement();
    for (let index = 0; index < 1000; index++) store.refresh(String(index), 100, 0, 0);
    store.refresh("0", 100, 1, 1);
    store.refresh("new", 100, 2, 2);
    expect(store.has("0", 2)).toBe(true);
    expect(store.has("1", 2)).toBe(false);
    expect(store.has("new", 2)).toBe(true);
  });
  it("prunes expired entries before evicting an active entry", () => {
    const store = new ZulipTopicEngagement();
    store.refresh("active", 100, 0, 0);
    for (let index = 0; index < 999; index++) store.refresh(String(index), 1, 0, 0);
    store.refresh("new", 100, 1, 1);
    expect(store.has("active", 1)).toBe(true);
    expect(store.has("0", 1)).toBe(false);
    expect(store.has("new", 1)).toBe(true);
  });
});
