import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { zulipChannelConfigSchema } from "./config-schema.js";

type JsonSchema = {
  $defs?: Record<string, JsonSchema>;
  $ref?: string;
  additionalProperties?: boolean | JsonSchema;
  anyOf?: JsonSchema[];
  const?: unknown;
  enum?: unknown[];
  items?: JsonSchema;
  maximum?: number;
  minimum?: number;
  exclusiveMinimum?: number;
  properties?: Record<string, JsonSchema>;
  propertyNames?: JsonSchema;
  required?: string[];
  type?: string;
};

const loadPackagedChannelSchema = (): JsonSchema => {
  const manifest = JSON.parse(
    fs.readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"),
  ) as { channelConfigs: { zulip: { schema: JsonSchema } } };
  return manifest.channelConfigs.zulip.schema;
};

describe("Zulip lifecycle reaction config", () => {
  it("permits exactly one native question widget at top-level and account scope, without changing the default", () => {
    const parse = zulipChannelConfigSchema.runtime.safeParse;
    for (const widget of ["zform", "poll"]) {
      expect(parse({ questions: { widget }, accounts: { work: { questions: { widget } } } }).success).toBe(true);
    }
    for (const widget of ["both", "multi", false, ["zform", "poll"]]) {
      expect(parse({ questions: { widget } }).success).toBe(false);
      expect(parse({ accounts: { work: { questions: { widget } } } }).success).toBe(false);
    }
    expect(parse({}).success).toBe(true);
  });
  it("validates the per-account queue timeout and exposes the same packaged schema", () => {
    const parse = zulipChannelConfigSchema.runtime.safeParse;
    for (const idleTimeoutSeconds of [1, 43200, 604800]) {
      expect(parse({ eventQueue: { idleTimeoutSeconds }, accounts: { work: { eventQueue: { idleTimeoutSeconds } } } }).success).toBe(true);
    }
    for (const idleTimeoutSeconds of [0, -1, 1.5, 604801, "mobile"]) {
      expect(parse({ eventQueue: { idleTimeoutSeconds } }).success).toBe(false);
      expect(parse({ accounts: { work: { eventQueue: { idleTimeoutSeconds } } } }).success).toBe(false);
    }
    const runtime = (zulipChannelConfigSchema.schema as JsonSchema).properties?.eventQueue;
    const manifest = loadPackagedChannelSchema();
    expect(manifest.properties?.eventQueue).toEqual(runtime);
    expect(manifest.$defs?.zulipAccount.properties?.eventQueue).toEqual(runtime);
  });
  it("validates topic-history bounds at account and stream configuration boundaries", () => {
    const parse = zulipChannelConfigSchema.runtime.safeParse;
    const topicHistory = { mode: "always", maxMessages: 20, maxChars: 6000, maxAgeHours: 72, timeoutMs: 2000 };
    expect(parse({ topicHistory, accounts: { work: { topicHistory } }, streamOverrides: { "18": { topicHistory } } }).success).toBe(true);
    for (const invalid of [{ mode: "enabled" }, { maxMessages: 0 }, { maxMessages: 101 }, { maxChars: 255 }, { maxChars: 20001 }, { maxAgeHours: 0 }, { maxAgeHours: 8761 }, { timeoutMs: 0 }, { timeoutMs: 10001 }, { unknown: true }]) {
      expect(parse({ topicHistory: invalid }).success).toBe(false);
      expect(parse({ accounts: { work: { topicHistory: invalid } } }).success).toBe(false);
      expect(parse({ streamOverrides: { "18": { topicHistory: invalid } } }).success).toBe(false);
    }
    const runtime = zulipChannelConfigSchema.schema as JsonSchema;
    const manifest = loadPackagedChannelSchema();
    expect(manifest.properties?.topicHistory).toEqual(runtime.properties?.topicHistory);
    expect(manifest.$defs?.zulipAccount.properties?.topicHistory).toEqual(runtime.properties?.topicHistory);
  });
  it("validates reaction trigger defaults, limits and inherited approval collisions", () => {
    const parse = zulipChannelConfigSchema.runtime.safeParse;
    expect(parse({ reactionTriggers: { enabled: true } }).success).toBe(true);
    expect(parse({ reactionTriggers: { enabled: false, emoji: ":fast_forward:", message: "Go ahead." } }).success).toBe(true);
    for (const emoji of ["✅", "check", ":check:", "❌", "cross_mark"]) {
      expect(parse({ reactionTriggers: { emoji } }).success).toBe(false);
    }
    expect(parse({ approvalReactions: { approve: "fast_forward" }, accounts: { work: { reactionTriggers: { enabled: true } } } }).success).toBe(false);
    expect(parse({ reactionTriggers: { enabled: true }, accounts: { work: { approvalReactions: { deny: "fast_forward" } } } }).success).toBe(false);
    for (const reactionTriggers of [{ emoji: "bad emoji" }, { message: " " }, { message: "a".repeat(501) }]) {
      expect(parse({ reactionTriggers }).success).toBe(false);
    }
  });
  it("validates plain progress-card emoji names in top-level, account and packaged schemas", () => {
    const runtime = zulipChannelConfigSchema.schema as JsonSchema;
    const manifest = loadPackagedChannelSchema();
    expect(manifest.properties?.questions).toEqual(runtime.properties?.questions);
    expect(manifest.$defs?.zulipAccount.properties?.questions).toEqual(runtime.properties?.questions);
    expect(manifest.properties?.progressCard).toEqual(runtime.properties?.progressCard);
    expect(manifest.$defs?.zulipAccount.properties?.progressCard).toEqual(runtime.properties?.progressCard);
    const pattern = (manifest.properties?.progressCard?.properties?.activeEmoji as { pattern: string }).pattern;
    for (const activeEmoji of ["waiting", "dark-waiting", "hourglass_flowing_sand", "custom-spinner", "spinner2"]) {
      const progressCard = { enabled: true, activeEmoji };
      expect(zulipChannelConfigSchema.runtime.safeParse({ progressCard, accounts: { work: { progressCard } } }).success).toBe(true);
      expect(new RegExp(pattern).test(activeEmoji)).toBe(true);
    }
    for (const activeEmoji of ["", ":waiting:", "waiting:", "white space", "waiting\n", "✅", "[waiting]", "a/b", "+1"]) {
      expect(zulipChannelConfigSchema.runtime.safeParse({ progressCard: { activeEmoji } }).success).toBe(false);
      expect(zulipChannelConfigSchema.runtime.safeParse({ accounts: { work: { progressCard: { activeEmoji } } } }).success).toBe(false);
      expect(new RegExp(pattern).test(activeEmoji)).toBe(false);
    }
    expect(zulipChannelConfigSchema.runtime.safeParse({ progressCard: { enabled: true } }).success).toBe(true);
  });
  it("supports account-scoped approval emoji in runtime and packaged schemas", () => {
    expect(zulipChannelConfigSchema.runtime.safeParse({ approvalReactions: { approve: "✅", deny: "cross_mark" }, accounts: { work: { approvalReactions: { approve: "eyes", deny: "❌" } } } }).success).toBe(true);
    for (const approve of ["", "🦄"]) expect(zulipChannelConfigSchema.runtime.safeParse({ approvalReactions: { approve } }).success).toBe(false);
    expect(zulipChannelConfigSchema.runtime.safeParse({ approvalReactions: { allowAlways: "eyes" } }).success).toBe(false);
    const schema = loadPackagedChannelSchema();
    expect(schema.properties?.approvalReactions).toEqual(zulipChannelConfigSchema.schema.properties.approvalReactions);
    expect(schema.$defs?.zulipAccount.properties?.approvalReactions).toEqual(schema.properties?.approvalReactions);
  });
  it("accepts explicit routing diagnostics topics consistently across account and packaged schemas", () => {
    const config = { routingDiagnosticsTarget: "stream:private-ops:openclaw-diagnostics" };
    expect(zulipChannelConfigSchema.runtime.safeParse({ ...config, accounts: { work: config } }).success).toBe(true);
    for (const target of ["", "stream:private-ops", "user:owner@example.test", "channel:42:topic:v2:abc"]) {
      expect(zulipChannelConfigSchema.runtime.safeParse({ routingDiagnosticsTarget: target }).success).toBe(false);
    }
    const runtime = (zulipChannelConfigSchema.schema as JsonSchema).properties?.routingDiagnosticsTarget;
    const manifest = loadPackagedChannelSchema();
    expect(manifest.properties?.routingDiagnosticsTarget).toEqual(runtime);
    expect(manifest.$defs?.zulipAccount?.properties?.routingDiagnosticsTarget).toEqual(runtime);
  });

  it("preserves packaged and runtime legacy placeholder configuration alongside progress", () => {
    const manifest = loadPackagedChannelSchema();
    const runtime = zulipChannelConfigSchema.schema as JsonSchema;
    const legacy = runtime.properties?.thinkingPlaceholder;
    expect(legacy).toBeDefined();
    expect(manifest.properties?.thinkingPlaceholder).toEqual(legacy);
    expect(manifest.$defs?.zulipAccount?.properties?.thinkingPlaceholder).toEqual(legacy);
    const both = { thinkingPlaceholder: { enabled: true, text: "Working", errorText: "Failed" }, streaming: { mode: "progress" } };
    expect(zulipChannelConfigSchema.runtime.safeParse({ ...both, accounts: { work: both } }).success).toBe(true);
    expect(zulipChannelConfigSchema.runtime.safeParse({ ...both, thinkingPlaceholder: { enabled: true, text: "" } }).success).toBe(false);
  });
  it("accepts the conservative handled-read account opt-in", () => {
    for (const config of [{ markHandledRead: true }, { markHandledRead: false }, {}]) {
      expect(zulipChannelConfigSchema.runtime.safeParse(config).success).toBe(true);
    }
  });

  it("validates engagement at account and channel scope and packages matching schemas", () => {
    const engagement = { enabled: true, idleTtlMinutes: 30, scope: "sender" };
    expect(zulipChannelConfigSchema.runtime.safeParse({ engagement, accounts: { work: { engagement } } }).success).toBe(true);
    for (const invalid of [{ enabled: "on" }, { scope: "global" }, { idleTtlMinutes: 0 }, { idleTtlMinutes: 1441 }, { unknown: true }]) {
      expect(zulipChannelConfigSchema.runtime.safeParse({ engagement: invalid }).success).toBe(false);
      expect(zulipChannelConfigSchema.runtime.safeParse({ accounts: { work: { engagement: invalid } } }).success).toBe(false);
    }
    const runtime = (zulipChannelConfigSchema.schema as JsonSchema).properties?.engagement;
    const manifest = loadPackagedChannelSchema();
    expect(manifest.properties?.engagement).toEqual(runtime);
    expect(manifest.$defs?.zulipAccount?.properties?.engagement).toEqual(runtime);
  });

  it("accepts action tier values at top level and per account, and rejects unknown tiers or values", () => {
    const actionTiers = { messages: "on", moderation: "off", streamAdmin: "on" };
    expect(zulipChannelConfigSchema.runtime.safeParse({ actionTiers }).success).toBe(true);
    expect(zulipChannelConfigSchema.runtime.safeParse({ accounts: { work: { actionTiers } } }).success).toBe(true);
    expect(zulipChannelConfigSchema.runtime.safeParse({ actionTiers: {} }).success).toBe(true);
    for (const invalid of [
      { actionTiers: { messages: true } },
      { actionTiers: { moderation: "enabled" } },
      { actionTiers: { streamAdmin: 1 } },
      { actionTiers: { unknownTier: "on" } },
    ]) {
      expect(zulipChannelConfigSchema.runtime.safeParse(invalid).success).toBe(false);
      expect(zulipChannelConfigSchema.runtime.safeParse({ accounts: { work: invalid } }).success).toBe(false);
    }
    const runtime = (zulipChannelConfigSchema.schema as JsonSchema).properties?.actionTiers;
    const manifest = loadPackagedChannelSchema();
    expect(manifest.properties?.actionTiers).toEqual(runtime);
    expect(manifest.$defs?.zulipAccount.properties?.actionTiers).toEqual(runtime);
  });

  it("packages every runtime config key at top level and per account, with matching stream rule fields", () => {
    const manifest = loadPackagedChannelSchema();
    const runtime = zulipChannelConfigSchema.schema as JsonSchema;
    const runtimeKeys = Object.keys(runtime.properties ?? {}).sort();
    expect(Object.keys(manifest.properties ?? {}).sort()).toEqual(runtimeKeys);
    expect(Object.keys(manifest.$defs?.zulipAccount?.properties ?? {}).sort())
      .toEqual(runtimeKeys.filter((key) => key !== "accounts" && key !== "defaultAccount"));
    const runtimeRule = (runtime.properties?.streamOverrides?.additionalProperties as JsonSchema).properties;
    expect(manifest.$defs?.zulipStreamRule?.properties).toEqual(runtimeRule);
  });

  it("keeps packaged top-level and account streaming schemas identical to runtime", () => {
    const manifestSchema = loadPackagedChannelSchema();
    const runtimeSchema = zulipChannelConfigSchema.schema as JsonSchema;
    const runtimeStreaming = runtimeSchema.properties?.streaming;
    const runtimeAccountStreaming = runtimeSchema.properties?.accounts?.additionalProperties;
    const manifestStreaming = manifestSchema.properties?.streaming;
    const manifestAccountStreaming = manifestSchema.properties?.accounts?.additionalProperties;

    expect(runtimeStreaming).toBeDefined();
    expect(runtimeAccountStreaming).toMatchObject({ properties: { streaming: runtimeStreaming } });
    expect(manifestStreaming).toEqual(runtimeStreaming);
    expect(manifestSchema.properties?.accounts).toEqual({
      type: "object",
      additionalProperties: { $ref: "#/$defs/zulipAccount" },
    });
    expect(manifestSchema.properties?.streaming).toEqual(runtimeStreaming);
    expect(
      manifestSchema.$defs?.zulipAccount?.properties?.streaming,
    ).toEqual(runtimeStreaming);
  });

  it("declares progress mode and representative progress options in the packaged manifest", () => {
    const manifestSchema = loadPackagedChannelSchema();
    const defs = manifestSchema.$defs;
    const streamingSchemas = [
      manifestSchema.properties?.streaming,
      defs?.zulipAccount?.properties?.streaming,
    ];

    for (const streaming of streamingSchemas) {
      expect(streaming?.additionalProperties).toBe(false);
      expect(streaming?.properties?.mode?.enum).toContain("progress");
      expect(streaming?.properties?.progress).toMatchObject({
        additionalProperties: false,
        properties: {
          commentary: { type: "boolean" },
          narration: { type: "boolean" },
          toolProgress: { type: "boolean" },
          commandText: { type: "string", enum: ["raw", "status"] },
        },
      });
    }

    const fixture = {
      streaming: {
        mode: "progress",
        progress: {
          commentary: true,
          narration: false,
          toolProgress: true,
          commandText: "status",
        },
      },
      accounts: {
        work: {
          streaming: {
            mode: "progress",
            progress: {
              commentary: false,
              narration: true,
              toolProgress: false,
              commandText: "raw",
            },
          },
        },
      },
    };
    expect(zulipChannelConfigSchema.runtime.safeParse(fixture).success).toBe(true);
  });

  it("accepts strict per-stream inbound policy fields and rejects unknown ones", () => {
    const result = zulipChannelConfigSchema.runtime.safeParse({
      streamOverrides: {
        General: {
          enabled: false,
          requireMention: true,
          allowedTopics: ["support"],
          excludedTopics: ["private"],
        },
        "42": { enabled: true },
      },
    });

    expect(result.success).toBe(true);
    expect(
      zulipChannelConfigSchema.runtime.safeParse({
        streamOverrides: { general: { outboundEnabled: false } },
      }).success,
    ).toBe(false);
  });

  it.each([
    { " ": { enabled: true } },
    { General: { enabled: true }, " general ": { enabled: false } },
    { "17": { enabled: true }, "017": { enabled: false } },
  ])("rejects empty or canonically duplicate stream selectors", (streamOverrides) => {
    expect(zulipChannelConfigSchema.runtime.safeParse({ streamOverrides }).success).toBe(false);
  });

  it("accepts lifecycle emoji, timing, subagent overrides, named emoji, built-in Unicode mappings, and explicit suppression", () => {
    for (const reactions of [
      {
        enabled: true,
        clearOnFinish: true,
        emojis: { thinking: "brain", coding: "computer" },
        timing: { debounceMs: 25, stallSoftMs: 10_000, stallHardMs: 30_000 },
        subagent: "🤖",
      },
      {
        onStart: "",
        onSuccess: "✅",
        onError: ":warning:",
        emojis: { thinking: "🧠", done: "" },
        subagent: "🤖",
      },
    ]) {
      expect(zulipChannelConfigSchema.runtime.safeParse({ reactions }).success).toBe(true);
    }
  });

  it.each(["+1", "-1", ":+1:", ":-1:"])(
    "accepts leading-sign named emoji %s",
    (emoji) => {
      expect(
        zulipChannelConfigSchema.runtime.safeParse({
          reactions: { onStart: emoji, emojis: { thinking: emoji }, subagent: emoji },
        }).success,
      ).toBe(true);
    },
  );

  it.each(["+", "-", ":+:", ":-:", ":+1", "+1:", "white space"])(
    "rejects invalid named emoji %s",
    (emoji) => {
      expect(
        zulipChannelConfigSchema.runtime.safeParse({
          reactions: { onStart: emoji },
        }).success,
      ).toBe(false);
    },
  );

  it("keeps manifest named-emoji validation aligned with runtime validation", () => {
    const manifest = JSON.parse(
      fs.readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"),
    ) as {
      channelConfigs: {
        zulip: {
          schema: {
            $defs: {
              zulipReactionEmoji: {
                anyOf: Array<{ pattern?: string; enum?: string[] }>;
              };
            };
          };
        };
      };
    };
    const variants = manifest.channelConfigs.zulip.schema.$defs.zulipReactionEmoji.anyOf;
    const accepts = (value: string) =>
      variants.some(
        (variant) =>
          variant.enum?.includes(value) ||
          (variant.pattern !== undefined && new RegExp(variant.pattern).test(value)),
      );

    for (const value of ["+1", "-1", ":+1:", ":-1:"]) {
      expect(accepts(value)).toBe(true);
    }
    for (const value of ["+", "-", ":+:", ":-:", ":+1", "+1:", "white space", "🦄"]) {
      expect(accepts(value)).toBe(false);
    }
  });

  it("rejects arbitrary Unicode reaction values", () => {
    expect(
      zulipChannelConfigSchema.runtime.safeParse({
        reactions: { emojis: { thinking: "🦄" } },
      }).success,
    ).toBe(false);
    expect(
      zulipChannelConfigSchema.runtime.safeParse({
        reactions: { subagent: "🦄" },
      }).success,
    ).toBe(false);
  });

  it("rejects unknown lifecycle reaction keys", () => {
    const result = zulipChannelConfigSchema.runtime.safeParse({
      reactions: { frozenPlaceholder: true },
    });

    expect(result.success).toBe(false);
  });
});
