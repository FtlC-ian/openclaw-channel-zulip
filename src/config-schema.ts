import { z } from "zod";
import { buildJsonChannelConfigSchema } from "openclaw/plugin-sdk/channel-config-schema";
import { buildOptionalSecretInputSchema } from "openclaw/plugin-sdk/secret-input";
import { isSupportedZulipReactionValue } from "./zulip/status-reactions.js";
import { reactionTriggerApprovalCollision } from "./zulip/reaction-triggers.js";
import {
  normalizeZulipStreamIdSelector,
  normalizeZulipStreamName,
} from "./zulip/stream-policy.js";

// Inlined from openclaw/plugin-sdk to avoid module resolution issues
// when installed via npm to ~/.openclaw/extensions/. These are stable
// definitions that rarely change. Can revert to SDK imports once the
// new plugin-sdk ships with proper external resolution support.

const GroupPolicySchema = z.enum(["open", "disabled", "allowlist"]);

const DmPolicySchema = z.enum(["pairing", "allowlist", "open", "disabled"]);

const BlockStreamingCoalesceSchema = z
  .object({
    minChars: z.number().int().positive().optional(),
    maxChars: z.number().int().positive().optional(),
    idleMs: z.number().int().nonnegative().optional(),
  })
  .strict();

const ChannelStreamingSchema = z
  .object({
    mode: z.enum(["off", "partial", "block", "progress"]).optional(),
    chunkMode: z.enum(["length", "newline"]).optional(),
    preview: z
      .object({
        chunk: z
          .object({
            minChars: z.number().int().positive().optional(),
            maxChars: z.number().int().positive().optional(),
            breakPreference: z.enum(["paragraph", "newline", "sentence"]).optional(),
          })
          .strict()
          .optional(),
        toolProgress: z.boolean().optional(),
        commandText: z.enum(["raw", "status"]).optional(),
      })
      .strict()
      .optional(),
    progress: z
      .object({
        label: z.union([z.string(), z.literal(false)]).optional(),
        labels: z.array(z.string()).optional(),
        maxLines: z.number().int().positive().optional(),
        maxLineChars: z.number().int().positive().optional(),
        toolProgress: z.boolean().optional(),
        commandText: z.enum(["raw", "status"]).optional(),
        commentary: z.boolean().optional(),
        narration: z.boolean().optional(),
      })
      .strict()
      .optional(),
    block: z
      .object({
        enabled: z.boolean().optional(),
        coalesce: BlockStreamingCoalesceSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const MarkdownTableModeSchema = z.enum(["native", "codeblock", "disabled"]);
const AgentReactionGuidanceSchema = z.enum(["off", "minimal", "extensive"]);
const ZulipReactionEmojiSchema = z.string().refine(isSupportedZulipReactionValue, {
  message: "Use a named Zulip emoji, an explicitly supported built-in Unicode value, or empty string",
});
const StatusReactionEmojisSchema = z
  .object({
    queued: ZulipReactionEmojiSchema.optional(),
    thinking: ZulipReactionEmojiSchema.optional(),
    tool: ZulipReactionEmojiSchema.optional(),
    coding: ZulipReactionEmojiSchema.optional(),
    web: ZulipReactionEmojiSchema.optional(),
    deploy: ZulipReactionEmojiSchema.optional(),
    build: ZulipReactionEmojiSchema.optional(),
    concierge: ZulipReactionEmojiSchema.optional(),
    done: ZulipReactionEmojiSchema.optional(),
    error: ZulipReactionEmojiSchema.optional(),
    stallSoft: ZulipReactionEmojiSchema.optional(),
    stallHard: ZulipReactionEmojiSchema.optional(),
    compacting: ZulipReactionEmojiSchema.optional(),
  })
  .strict();
const StatusReactionTimingSchema = z
  .object({
    debounceMs: z.number().int().nonnegative().optional(),
    stallSoftMs: z.number().int().nonnegative().optional(),
    stallHardMs: z.number().int().nonnegative().optional(),
    doneHoldMs: z.number().int().nonnegative().optional(),
    errorHoldMs: z.number().int().nonnegative().optional(),
  })
  .strict();
const TopicHistorySchema = z.object({
  mode: z.enum(["off", "on-demand", "always"]).optional(),
  maxMessages: z.number().int().min(1).max(100).optional(),
  maxChars: z.number().int().min(256).max(20000).optional(),
  maxAgeHours: z.number().min(0.01).max(8760).optional(),
  timeoutMs: z.number().int().min(1).max(10000).optional(),
}).strict();
const ZulipStreamRuleSchema = z
  .object({
    chatmode: z.enum(["oncall", "onmessage", "onchar"]).optional(),
    oncharPrefixes: z.array(z.string()).optional(),
    enabled: z.boolean().optional(),
    requireMention: z.boolean().optional(),
    allowedTopics: z.array(z.string()).optional(),
    topicHistory: TopicHistorySchema.optional(),
    excludedTopics: z.array(z.string()).optional(),
  })
  .strict();
const ZulipStreamOverridesSchema = z
  .record(z.string(), ZulipStreamRuleSchema)
  .superRefine((overrides, ctx) => {
    const selectors = new Map<string, string>();
    for (const key of Object.keys(overrides)) {
      const normalizedId = normalizeZulipStreamIdSelector(key);
      const normalizedName = normalizeZulipStreamName(key);
      if (!normalizedName) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "Stream override selectors cannot be empty",
        });
        continue;
      }
      const selector = normalizedId !== undefined
        ? `id:${normalizedId}`
        : `name:${normalizedName}`;
      const existing = selectors.get(selector);
      if (existing !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `Stream override selector duplicates ${JSON.stringify(existing)} after normalization`,
        });
      } else {
        selectors.set(selector, key);
      }
    }
  });

const ThinkingPlaceholderSchema = z
  .object({
    enabled: z.boolean().optional(),
    text: z.string().min(1).optional(),
    errorText: z.string().min(1).optional(),
  })
  .strict();

const OptionalSecretInputSchema = buildOptionalSecretInputSchema();
const ZulipActionTierValueSchema = z.enum(["on", "off"]);
const ZulipActionTiersSchema = z
  .object({
    messages: ZulipActionTierValueSchema.optional(),
    moderation: ZulipActionTierValueSchema.optional(),
    streamAdmin: ZulipActionTierValueSchema.optional(),
  })
  .strict();
const ReactionTriggersSchema = z.object({
  enabled: z.boolean().optional(),
  emoji: ZulipReactionEmojiSchema.min(1).optional(),
  message: z.string().trim().min(1).max(500).optional(),
}).strict();

function validateReactionTriggers(value: { reactionTriggers?: { emoji?: string }; approvalReactions?: { approve?: string; deny?: string } }, ctx: z.RefinementCtx, path: Array<string | number> = []) {
  if (!value.reactionTriggers) return;
  if (![value.reactionTriggers.emoji ?? "fast_forward", value.approvalReactions?.approve ?? "✅", value.approvalReactions?.deny ?? "❌"].every(isSupportedZulipReactionValue)) return;
  if (reactionTriggerApprovalCollision(value)) {
    ctx.addIssue({ code: "custom", path: [...path, "reactionTriggers", "emoji"], message: "Reaction trigger emoji must differ from both approval emojis" });
  }
}

const MarkdownConfigSchema = z
  .object({
    tables: MarkdownTableModeSchema.optional(),
  })
  .strict()
  .optional();

const normalizeAllowFrom = (
  allowFrom?: Array<string | number>,
): string[] => (allowFrom ?? []).map((v) => String(v).toLowerCase());

const requireOpenAllowFrom = (params: {
  policy?: string;
  allowFrom?: Array<string | number>;
  ctx: z.RefinementCtx;
  path: Array<string | number>;
  message: string;
}) => {
  if (params.policy !== "open") {
    return;
  }
  const allow = normalizeAllowFrom(params.allowFrom);
  if (allow.includes("*")) {
    return;
  }
  params.ctx.addIssue({
    code: "custom",
    path: params.path,
    message: params.message,
  });
};

const ZulipAccountSchemaBase = z
  .object({
    engagement: z.object({
      enabled: z.boolean().optional(),
      idleTtlMinutes: z.number().min(1).max(1440).optional(),
      scope: z.enum(["topic", "sender"]).optional(),
    }).strict().optional(),
    name: z.string().optional(),
    eventQueue: z.object({ idleTimeoutSeconds: z.number().int().min(1).max(604800).optional() }).strict().optional(),
    capabilities: z.array(z.string()).optional(),
    topicHistory: TopicHistorySchema.optional(),
    markdown: MarkdownConfigSchema.optional(),
    enabled: z.boolean().optional(),
    configWrites: z.boolean().optional(),
    url: z.string().optional(),
    site: z.string().optional(),
    realm: z.string().optional(),
    email: z.string().optional(),
    apiKey: OptionalSecretInputSchema,
    streams: z.array(z.string()).optional(),
    topics: z.array(z.string()).optional(),
    streamTopics: z.record(z.string(), z.array(z.string())).optional(),
    streamOverrides: ZulipStreamOverridesSchema.optional(),
    defaultTopic: z.string().optional(),
    routingDiagnosticsTarget: z.string().trim().regex(/^stream:[^:\/#]+[:\/#].*$/).optional(),
    chatmode: z.enum(["oncall", "onmessage", "onchar"]).optional(),
    oncharPrefixes: z.array(z.string()).optional(),
    requireMention: z.boolean().optional(),
    dmPolicy: DmPolicySchema.optional(),
    allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    groupAllowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    groupPolicy: GroupPolicySchema.optional(),
    mediaMaxMb: z.number().int().positive().optional(),
    media: z.object({
      localUploads: z.boolean().optional(),
      localRoots: z.array(z.string().trim().min(1)).optional(),
    }).strict().optional(),
    markHandledRead: z.boolean().optional(),
    reactionTriggers: ReactionTriggersSchema.optional(),
    approvalReactions: z.object({ approve: ZulipReactionEmojiSchema.min(1).optional(), deny: ZulipReactionEmojiSchema.min(1).optional() }).strict().optional(),
    reactions: z
      .object({
        enabled: z.boolean().optional(),
        clearOnFinish: z.boolean().optional(),
        onStart: ZulipReactionEmojiSchema.optional(),
        onSuccess: ZulipReactionEmojiSchema.optional(),
        onError: ZulipReactionEmojiSchema.optional(),
        emojis: StatusReactionEmojisSchema.optional(),
        timing: StatusReactionTimingSchema.optional(),
        subagent: ZulipReactionEmojiSchema.optional(),
      })
      .strict()
      .optional(),
    thinkingPlaceholder: ThinkingPlaceholderSchema.optional(),
    agentReactionGuidance: AgentReactionGuidanceSchema.optional(),
    textChunkLimit: z.number().int().positive().optional(),
    chunkMode: z.enum(["length", "newline"]).optional(),
    streaming: ChannelStreamingSchema.optional(),
    questions: z.object({ widget: z.enum(["zform", "poll"]).optional() }).strict().optional(),
    progressCard: z.object({ enabled: z.boolean().optional(), activeEmoji: z.string().regex(/^[a-zA-Z0-9_-]+$(?![\s\S])/, "Use a simple Zulip emoji name without colons").optional() }).strict().optional(),
    blockStreaming: z.boolean().optional(),
    blockStreamingCoalesce: BlockStreamingCoalesceSchema.optional(),
    responsePrefix: z.string().optional(),
    actionTiers: ZulipActionTiersSchema.optional(),
    enableAdminActions: z.boolean().optional(),
  })
  .strict();

const ZulipAccountSchema = ZulipAccountSchemaBase.superRefine((value, ctx) => {
  validateReactionTriggers(value, ctx);
  requireOpenAllowFrom({
    policy: value.dmPolicy,
    allowFrom: value.allowFrom,
    ctx,
    path: ["allowFrom"],
    message: 'channels.zulip.dmPolicy="open" requires channels.zulip.allowFrom to include "*"',
  });
});

const ZulipConfigSchema = ZulipAccountSchemaBase.extend({
  accounts: z.record(z.string(), ZulipAccountSchema.optional()).optional(),
  defaultAccount: z.string().optional(),
}).superRefine((value, ctx) => {
  validateReactionTriggers(value, ctx);
  for (const [accountId, account] of Object.entries(value.accounts ?? {})) {
    if (account) validateReactionTriggers({ ...value, ...account }, ctx, ["accounts", accountId]);
  }
  requireOpenAllowFrom({
    policy: value.dmPolicy,
    allowFrom: value.allowFrom,
    ctx,
    path: ["allowFrom"],
    message: 'channels.zulip.dmPolicy="open" requires channels.zulip.allowFrom to include "*"',
  });
});

// Cross the SDK boundary as JSON Schema; retain this plugin's Zod refinements at runtime.
export const zulipChannelConfigSchema: ReturnType<typeof buildJsonChannelConfigSchema> = buildJsonChannelConfigSchema(
  ZulipConfigSchema.toJSONSchema({ target: "draft-07", unrepresentable: "any" }),
  {
    runtime: {
      safeParse(value) {
        const result = ZulipConfigSchema.safeParse(value);
        return result.success ? result : {
          success: false,
          issues: result.error.issues.map((issue) => ({
            ...issue,
            path: issue.path.filter((part): part is string | number => typeof part !== "symbol"),
          })),
        };
      },
    },
  },
);
