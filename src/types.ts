import type { ChannelSetupInput, DmPolicy, GroupPolicy } from "./sdk.js";
import type { SecretInput } from "openclaw/plugin-sdk/secret-input";
import type { ChannelPreviewStreamingConfig } from "openclaw/plugin-sdk/channel-outbound";
import type {
  StatusReactionEmojis,
  StatusReactionTiming,
} from "openclaw/plugin-sdk/channel-feedback";

export type ZulipSetupInput = ChannelSetupInput & {
  apiKey?: string;
  email?: string;
  botToken?: string;
  httpUrl?: string;
};

type BlockStreamingCoalesceConfig = {
  minChars?: number;
  maxChars?: number;
  idleMs?: number;
};

export type ZulipChatMode = "oncall" | "onmessage" | "onchar";
export type ZulipAgentReactionGuidance = "off" | "minimal" | "extensive";

export type ZulipTopicHistoryConfig = {
  mode?: "off" | "on-demand" | "always";
  maxMessages?: number;
  maxChars?: number;
  maxAgeHours?: number;
  timeoutMs?: number;
};

/** Per-account action capability tier: "on" (default) or "off". */
export type ZulipActionTierValue = "on" | "off";

/** Per-account message-tool action tier keys. */
export type ZulipActionTierKey = "messages" | "moderation" | "streamAdmin";

/** Fully resolved message-tool tier map for one account. */
export type ZulipResolvedActionTiers = Required<
  Record<ZulipActionTierKey, ZulipActionTierValue>
>;

export type ZulipActionTierConfig = {
  /** Message actions: send, read, search, react, channel-list, polls. Default: "on". */
  messages?: ZulipActionTierValue;
  /** Elevated moderation on potentially others' content: edit, delete/unsend, member lookup. Default: "off". */
  moderation?: ZulipActionTierValue;
  /** Stream administration: channel-create, channel-edit, channel-delete. Default: "off". */
  streamAdmin?: ZulipActionTierValue;
};

export type ZulipStreamRule = {
  chatmode?: ZulipChatMode;
  oncharPrefixes?: string[];
  topicHistory?: ZulipTopicHistoryConfig;
  /** Enable or disable inbound processing for the selected stream. */
  enabled?: boolean;
  /** Override the account-level mention requirement for this stream. */
  requireMention?: boolean;
  /** Allow only these topics. Empty or "*" means all topics. */
  allowedTopics?: string[];
  /** Reject these topics. "*" rejects every topic. */
  excludedTopics?: string[];
};

export type ZulipAccountConfig = {
  engagement?: {
    enabled?: boolean;
    idleTtlMinutes?: number;
    scope?: "topic" | "sender";
  };
  eventQueue?: { idleTimeoutSeconds?: number };
  topicHistory?: ZulipTopicHistoryConfig;
  /** Optional display name for this account (used in CLI/UI lists). */
  name?: string;
  /** Optional provider capability tags used for agent/runtime guidance. */
  capabilities?: string[];
  /** Allow channel-initiated config writes (default: true). */
  configWrites?: boolean;
  /** Legacy strict-safety opt-out for message tier actions; accepted but intentionally inert (default: false). */
  enableAdminActions?: boolean;
  /** Per-account message-tool action tiers (defaults: messages "on", moderation "off", streamAdmin "off"). */
  actionTiers?: ZulipActionTierConfig;
  /** If false, do not start this Zulip account. Default: true. */
  enabled?: boolean;
  /** Base URL for the Zulip server (e.g., https://chat.example.com). */
  url?: string;
  /** Alias for base URL (site). */
  site?: string;
  /** Alias for base URL (realm). */
  realm?: string;
  /** Zulip bot email address. */
  email?: string;
  /** Zulip API key for the bot. */
  apiKey?: SecretInput;
  /** Default topic for messages without a topic. Empty string = Zulip's "general chat". */
  defaultTopic?: string;
  /** Explicit stream/topic used if an unroutable message's bot owner cannot be resolved. */
  routingDiagnosticsTarget?: string;
  /** Restrict monitored streams ("*" = all streams). */
  streams?: string[];
  /** Restrict monitored stream topics globally ("*" or empty = all topics). Case-insensitive after trimming. */
  topics?: string[];
  /** Restrict monitored topics per stream name or stream id. Case-insensitive after trimming. */
  streamTopics?: Record<string, string[]>;
  /** Per-stream inbound policy overrides keyed by normalized stream name or decimal stream id. */
  streamOverrides?: Record<string, ZulipStreamRule>;
  /**
   * Controls when channel messages trigger replies.
   * - "oncall": only respond when mentioned
   * - "onmessage": respond to every channel message
   * - "onchar": respond when a trigger character prefixes the message
   */
  chatmode?: ZulipChatMode;
  /** Prefix characters that trigger onchar mode (default: [">", "!"]). */
  oncharPrefixes?: string[];
  /** Require @mention to respond in channels. Default: true. */
  requireMention?: boolean;
  /** Direct message policy (pairing/allowlist/open/disabled). */
  dmPolicy?: DmPolicy;
  /** Allowlist for direct messages (user ids or @usernames). */
  allowFrom?: Array<string | number>;
  /** Allowlist for group messages (user ids or @usernames). */
  groupAllowFrom?: Array<string | number>;
  /** Group message policy (allowlist/open/disabled). */
  groupPolicy?: GroupPolicy;
  /** Inbound and local outbound media max size (MB). Default: 5. */
  mediaMaxMb?: number;
  /** Local uploads require host roots or this explicit allowlist. */
  media?: { localUploads?: boolean; localRoots?: string[] };
  /** Mark successfully handled inbound messages read after durable completion. Default: false. */
  markHandledRead?: boolean;
  /** Approval message controls. Defaults: ✅ allow-once, ❌ deny. */
  approvalReactions?: { approve?: string; deny?: string };
  /** Opt-in continuation turns from human reactions; normal inbound policies still apply. */
  reactionTriggers?: { enabled?: boolean; emoji?: string; message?: string };
  /** Automatic lifecycle reactions on the inbound Zulip message. */
  reactions?: {
    enabled?: boolean;
    clearOnFinish?: boolean;
    /** Legacy queued-state override. Empty string suppresses the state. */
    onStart?: string;
    /** Legacy done-state override. Empty string suppresses the state. */
    onSuccess?: string;
    /** Legacy error-state override. Empty string suppresses the state. */
    onError?: string;
    /** Lifecycle overrides. Accepts named Zulip emoji, empty string, or supported built-in Unicode values. */
    emojis?: StatusReactionEmojis;
    /** Debounce, stall, and terminal timing overrides. */
    timing?: StatusReactionTiming;
    /** Dedicated indicator while spawned children are active. Empty string suppresses it. */
    subagent?: string;
  };
  /** Optional edit-in-place progress message. Disabled unless enabled is true. */
  thinkingPlaceholder?: {
    enabled?: boolean;
    /** Initial placeholder text. Default: "Thinking…". */
    text?: string;
    /** Text retained when the turn fails before delivering a reply. */
    errorText?: string;
  };
  /** Model prompt guidance for agent-controlled reactions. Does not enable automatic status reactions. Default: "minimal". */
  agentReactionGuidance?: ZulipAgentReactionGuidance;
  /** Outbound text chunk size (chars). Default: 4000. */
  textChunkLimit?: number;
  /** Chunking mode: "length" (default) splits by size; "newline" splits on every newline. */
  chunkMode?: "length" | "newline";
  /** Disable block streaming for this account. */
  blockStreaming?: boolean;
  /** Opt-in task-progress draft; explicit progress mode takes precedence over thinkingPlaceholder. */
  streaming?: ChannelPreviewStreamingConfig;
  questions?: { widget?: "zform" | "poll" };
  progressCard?: { enabled?: boolean; activeEmoji?: string };
  /** Merge streamed block replies before sending. */
  blockStreamingCoalesce?: BlockStreamingCoalesceConfig;
  /** Outbound response prefix override for this channel/account. */
  responsePrefix?: string;
};

export type ZulipConfig = {
  /** Optional per-account Zulip configuration (multi-account). */
  accounts?: Record<string, ZulipAccountConfig>;
  /** Optional default account id when multiple accounts are configured. */
  defaultAccount?: string;
} & ZulipAccountConfig;
