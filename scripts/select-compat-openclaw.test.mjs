import assert from "node:assert/strict";
import test from "node:test";
import { selectCompatOpenClaw } from "./select-compat-openclaw.mjs";

const now = Date.parse("2026-12-28T03:27:00Z");
const registry = {
  "dist-tags": { latest: "2026.12.22", "extended-stable": "2026.11.35" },
  versions: Object.fromEntries(["2026.12.16", "2026.12.22", "2026.12.23", "2026.12.24-beta.1", "2026.11.35"].map(v => [v, {}])),
  time: {
    "2026.12.16": "2026-12-20T00:00:00Z",
    "2026.12.22": "2026-12-27T20:00:00Z",
    "2026.12.23": "2026-12-20T00:00:00Z",
    "2026.12.24-beta.1": "2026-12-20T00:00:00Z",
    "2026.11.35": "2026-12-20T00:00:00Z",
  },
};

test("a young latest stays on its own release line instead of switching to extended-stable", () => {
  assert.equal(selectCompatOpenClaw(registry, "latest", now), "2026.12.16");
  assert.equal(selectCompatOpenClaw(registry, "extended-stable", now), "2026.11.35");
});
test("selects the tagged head once it is at least 24 hours old", () => {
  assert.equal(selectCompatOpenClaw(registry, "latest", now + 24 * 60 * 60 * 1000), "2026.12.22");
});
test("fails explicitly rather than crossing lines when none is eligible", () => {
  assert.throws(() => selectCompatOpenClaw({ ...registry, versions: { "2026.11.35": {} } }, "latest", now), /No eligible/);
  assert.throws(() => selectCompatOpenClaw(registry, "missing", now), /Missing stable/);
});
