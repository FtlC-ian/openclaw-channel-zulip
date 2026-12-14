import {
  applyAccountNameToChannelSection,
  DEFAULT_ACCOUNT_ID,
  deleteAccountFromConfigSection,
  formatPairingApproveHint,
  migrateBaseNameToDefaultAccount,
  normalizeAccountId,
  setAccountEnabledInConfigSection,
  createChannelMessageAdapterFromOutbound,
  type ChannelAccountSnapshot,
  type ChannelOutboundAdapter,
  type OpenClawConfig,
  type ChannelPlugin,
  type ReplyPayload,
} from "./sdk.js";
import { requireZulipActionTier, zulipMessageActions } from "./actions.js";
import { zulipChannelConfigSchema } from "./config-schema.js";
import { resolveZulipGroupRequireMention } from "./group-mentions.js";
import { looksLikeZulipTargetId, normalizeZulipMessagingTarget } from "./normalize.js";
import { getZulipRuntime } from "./runtime.js";
import type { ZulipAccountConfig, ZulipAgentReactionGuidance, ZulipConfig, ZulipSetupInput } from "./types.js";
import {
  isZulipAccountConfigured,
  listZulipAccountIds,
  resolveDefaultZulipAccountId,
  resolveZulipAccount,
  resolveZulipRuntimeAccount,
  type ResolvedZulipAccount,
} from "./zulip/accounts.js";
import { zulipApprovalAuth } from "./approval-auth.js";
import { approvalSetupPath, collectZulipApprovalSetupWarnings } from "./approval-setup.js";
import { renderZulipApprovalPresentation } from "./zulip/approval-presentation.js";
import { normalizeZulipBaseUrl } from "./zulip/client.js";
import { sendMessageZulip, sendPollZulip, type ZulipSendResult } from "./zulip/send.js";
import type { ZulipRoutingFallback } from "./zulip/routing-fallback.js";
import {
  resolveZulipOutboundSessionRoute,
  resolveZulipSessionConversation,
} from "./session-conversation.js";
import { zulipSecrets } from "./secret-contract.js";
import { runZulipAccount, stopZulipAccount, zulipLifecycle } from "./lifecycle.js";
import { zulipHeartbeat } from "./heartbeat.js";
import { zulipThreading } from "./threading.js";
import { zulipDirectory, zulipResolver } from "./directory.js";
import { zulipDoctor } from "./doctor.js";
import { zulipAllowlist } from "./allowlist.js";
import { normalizeZulipAllowEntry as normalizeAllowEntry } from "./policy-config.js";

const meta = {
  id: "zulip",
  label: "Zulip",
  selectionLabel: "Zulip (plugin)",
  detailLabel: "Zulip Bot",
  docsPath: "/channels/zulip",
  docsLabel: "zulip",
  blurb: "self-hosted Slack-style chat; install the plugin to enable.",
  systemImage: "bubble.left.and.bubble.right",
  order: 65,
  quickstartAllowFrom: true,
  preferSessionLookupForAnnounceTarget: true,
} as const;

function zulipSendReceipt(
  results: ZulipSendResult[],
  kind: "text" | "media" | "poll",
) {
  const threadIds = new Set(results.map((result) => result.threadId));
  const threadId = threadIds.size === 1 ? results[0]?.threadId : undefined;
  const platformMessageIds = results.map((result) => result.messageId).filter(Boolean);
  return {
    primaryPlatformMessageId: platformMessageIds[0],
    platformMessageIds,
    parts: results.map((result, index) => ({
      platformMessageId: result.messageId,
      kind,
      index,
      ...(result.threadId === undefined ? {} : { threadId: result.threadId }),
      raw: { channel: "zulip", ...result },
    })),
    ...(threadId === undefined ? {} : { threadId }),
    sentAt: Date.now(),
    raw: results.map((result) => ({ channel: "zulip", ...result })),
  };
}

export const zulipOutboundAdapter: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  presentationCapabilities: { buttons: true, selects: false },
  renderPresentation: renderZulipApprovalPresentation,
  chunker: (text, limit) => getZulipRuntime().channel.text.chunkMarkdownText(text, limit),
  chunkerMode: "markdown",
  textChunkLimit: 4000,
  pollMaxOptions: 25,
  deliveryCapabilities: {
    durableFinal: {
      text: true,
      media: true,
      payload: true,
      poll: true,
      messageSendingHooks: true,
    },
  },
  resolveTarget: ({ to }) => {
    const target = to?.trimStart();
    if (!target?.trim()) {
      return {
        ok: false,
        error: new Error(
          "Delivering to Zulip requires --to <stream:NAME[:topic]|user:email|user:group:ID,ID|#stream[:topic]|@email>",
        ),
      };
    }
    return { ok: true, to: target };
  },
  sendText: async ({ cfg, to, text, accountId, threadId }) => {
    requireZulipActionTier({ action: "send", cfg, accountId });
    const result = await sendMessageZulip(to, text, {
      cfg,
      accountId: accountId ?? undefined,
      topic: threadId == null ? undefined : String(threadId),
    });
    return { channel: "zulip", ...result, receipt: zulipSendReceipt([result], "text") };
  },
  sendMedia: async ({
    cfg,
    to,
    text,
    mediaUrl,
    accountId,
    threadId,
    mediaAccess,
    mediaLocalRoots,
    mediaReadFile,
  }) => {
    requireZulipActionTier({ action: "send", cfg, accountId });
    const result = await sendMessageZulip(to, text, {
      cfg,
      accountId: accountId ?? undefined,
      mediaUrl,
      topic: threadId == null ? undefined : String(threadId),
      mediaAccess,
      mediaLocalRoots,
      mediaReadFile,
    });
    return { channel: "zulip", ...result, receipt: zulipSendReceipt([result], "media") };
  },
  sendPayload: async (ctx) => {
    requireZulipActionTier({ action: "send", cfg: ctx.cfg, accountId: ctx.accountId });
    const logger = getZulipRuntime().logging.getChildLogger({ module: "zulip" });
    const text = ctx.payload.text ?? "";
    const mediaUrls = ctx.payload.mediaUrls?.length
      ? ctx.payload.mediaUrls
      : ctx.payload.mediaUrl
        ? [ctx.payload.mediaUrl]
        : [];
    logger.debug?.("zulip outbound payload accepted", {
      to: ctx.to,
      accountId: ctx.accountId ?? "default",
      textLength: text.length,
      mediaCount: mediaUrls.length,
      hasPresentation: Boolean(ctx.payload.presentation?.blocks?.length),
      channelDataKeys: Object.keys(ctx.payload.channelData ?? {}),
    });
    if (mediaUrls.length > 0) {
      const results: ZulipSendResult[] = [];
      let routingFallback: ZulipRoutingFallback | undefined;
      for (let i = 0; i < mediaUrls.length; i++) {
        const result = await sendMessageZulip(ctx.to, i === 0 ? text : "", {
          cfg: ctx.cfg,
          accountId: ctx.accountId ?? undefined,
          mediaUrl: mediaUrls[i],
          topic: ctx.threadId == null ? undefined : String(ctx.threadId),
          mediaAccess: ctx.mediaAccess,
          mediaLocalRoots: ctx.mediaLocalRoots,
          mediaReadFile: ctx.mediaReadFile,
          presentation: i === 0 ? ctx.payload.presentation : undefined,
          channelData: i === 0 ? (ctx.payload.channelData as ReplyPayload["channelData"] | undefined) : undefined,
          routingFallback,
        });
        routingFallback ??= result.meta?.routingFallback;
        results.push(result);
      }
      const primary = results[0];
      if (!primary) {
        throw new Error("Zulip media payload produced no send results");
      }
      return {
        channel: "zulip",
        ...primary,
        receipt: zulipSendReceipt(results, "media"),
      };
    }
    const result = await sendMessageZulip(ctx.to, text, {
      cfg: ctx.cfg,
      accountId: ctx.accountId ?? undefined,
      topic: ctx.threadId == null ? undefined : String(ctx.threadId),
      presentation: ctx.payload.presentation,
      channelData: ctx.payload.channelData as ReplyPayload["channelData"] | undefined,
    });
    return { channel: "zulip", ...result, receipt: zulipSendReceipt([result], "text") };
  },
  sendPoll: async ({ cfg, to, poll, accountId, threadId }) => {
    requireZulipActionTier({ action: "poll", cfg, accountId });
    const result = await sendPollZulip(to, poll, {
      cfg,
      accountId: accountId ?? undefined,
      topic: threadId == null ? undefined : String(threadId),
    });
    return { channel: "zulip", pollId: result.messageId, ...result, receipt: zulipSendReceipt([result], "poll") };
  },
};

export const zulipMessageAdapter = createChannelMessageAdapterFromOutbound({
  id: "zulip",
  outbound: zulipOutboundAdapter,
});

function formatAllowEntry(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.startsWith("@")) {
    const username = trimmed.slice(1).trim();
    return username ? `@${username.toLowerCase()}` : "";
  }
  return trimmed.replace(/^(zulip|user):/i, "").toLowerCase();
}

function resolveAgentReactionGuidance(
  cfg: OpenClawConfig,
  accountId?: string | null,
): Exclude<ZulipAgentReactionGuidance, "off"> | undefined {
  const level = resolveZulipAccount({ cfg, accountId }).config.agentReactionGuidance ?? "extensive";
  return level === "off" ? undefined : level;
}

export const zulipPlugin = {
  id: "zulip",
  doctor: zulipDoctor,
  allowlist: zulipAllowlist,
  meta: {
    ...meta,
  },
  pairing: {
    idLabel: "zulipUserId",
    normalizeAllowEntry: (entry) => normalizeAllowEntry(entry),
    notifyApproval: async ({ id }) => {
      console.log(`[zulip] User ${id} approved for pairing`);
    },
  },
  capabilities: {
    chatTypes: ["direct", "channel", "group", "thread"],
    threads: true,
    media: true,
    polls: true,
  },
  streaming: {
    blockStreamingCoalesceDefaults: { minChars: 1500, idleMs: 1000 },
  },
  reload: {
    configPrefixes: ["channels.zulip"],
    noopPrefixes: [
      "name", "dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom",
      "chatmode", "oncharPrefixes", "requireMention", "topics", "streamTopics",
      "mediaMaxMb", "markHandledRead", "approvalReactions", "reactions", "thinkingPlaceholder",
      "streaming", "textChunkLimit", "chunkMode", "blockStreaming",
      "blockStreamingCoalesce", "responsePrefix", "agentReactionGuidance",
      "defaultTopic", "routingDiagnosticsTarget", "enableAdminActions", "actionTiers",
      "streamOverrides",
    ].flatMap((key) => [`channels.zulip.${key}`, `channels.zulip.accounts.*.${key}`]),
  },
  configSchema: zulipChannelConfigSchema,
  secrets: zulipSecrets,
  config: {
    listAccountIds: (cfg) => listZulipAccountIds(cfg),
    resolveAccount: (cfg, accountId) => resolveZulipAccount({ cfg, accountId }),
    defaultAccountId: (cfg) => resolveDefaultZulipAccountId(cfg),
    setAccountEnabled: ({ cfg, accountId, enabled }) =>
      setAccountEnabledInConfigSection({
        cfg,
        sectionKey: "zulip",
        accountId,
        enabled,
        allowTopLevel: true,
      }),
    deleteAccount: ({ cfg, accountId }) =>
      deleteAccountFromConfigSection({
        cfg,
        sectionKey: "zulip",
        accountId,
        clearBaseFields: ["apiKey", "email", "url", "name"] as const,
      }),
    isConfigured: (account) => isZulipAccountConfigured(account),
    describeAccount: (account) => ({
      accountId: account.accountId,
      name: account.name,
      enabled: account.enabled,
      configured: isZulipAccountConfigured(account),
      // tokenSource for OpenClaw status display (maps apiKey → token)
      tokenSource: account.apiKeySource,
      apiKeySource: account.apiKeySource,
      ...(account.apiKeyRef ? { apiKeyRef: `${account.apiKeyRef.source}:${account.apiKeyRef.provider}:${account.apiKeyRef.id}` } : {}),
      emailSource: account.emailSource,
      baseUrl: account.baseUrl,
    }),
    resolveAllowFrom: ({ cfg, accountId }) =>
      (resolveZulipAccount({ cfg, accountId }).config.allowFrom ?? []).map((entry) =>
        String(entry),
      ),
    formatAllowFrom: ({ allowFrom }) =>
      allowFrom.map((entry) => formatAllowEntry(String(entry))).filter(Boolean),
  },
  security: {
    resolveDmPolicy: ({ cfg, accountId, account }) => {
      const resolvedAccountId = accountId ?? account.accountId ?? DEFAULT_ACCOUNT_ID;
      const zulipSection = cfg.channels?.zulip as ZulipConfig | undefined;
      const useAccountPath = Boolean(zulipSection?.accounts?.[resolvedAccountId]);
      const basePath = useAccountPath
        ? `channels.zulip.accounts.${resolvedAccountId}.`
        : "channels.zulip.";
      return {
        policy: account.config.dmPolicy ?? "pairing",
        allowFrom: account.config.allowFrom ?? [],
        policyPath: `${basePath}dmPolicy`,
        allowFromPath: basePath,
        approveHint: formatPairingApproveHint("zulip"),
        normalizeEntry: (raw) => normalizeAllowEntry(raw),
      };
    },
    collectWarnings: ({ account, cfg }) => {
      const defaultGroupPolicy = cfg.channels?.defaults?.groupPolicy;
      const groupPolicy = account.config.groupPolicy ?? defaultGroupPolicy ?? "allowlist";
      if (groupPolicy !== "open") {
        return [];
      }
      return [
        `- Zulip streams: groupPolicy="open" allows any member to trigger (mention-gated). Set channels.zulip.groupPolicy="allowlist" + channels.zulip.groupAllowFrom to restrict senders.`,
      ];
    },
  },
  approvalCapability: zulipApprovalAuth,
  groups: {
    resolveRequireMention: resolveZulipGroupRequireMention,
  },
  agentPrompt: {
    questionInputMode: "buttons",
    messageToolHints: ({ cfg, accountId }) => {
      const level = resolveAgentReactionGuidance(cfg, accountId);
      if (!level) {
        return [];
      }
      if (level === "extensive") {
        return [
          "- Zulip reactions are available with `message(action=\"react\", emoji=\"...\")`. Use them for natural sentiment, acknowledgment, or personality; do not use them as progress, typing, or status indicators, and use at most one reaction per message.",
        ];
      }
      return [
        "- Zulip reactions are available with `message(action=\"react\", emoji=\"...\")`, but keep them optional and sparse. React when sentiment or acknowledgment helps and a text reply would be noisy; do not use reactions as progress, typing, or status indicators, and use at most one reaction per message.",
      ];
    },
    reactionGuidance: ({ cfg, accountId }) => {
      const level = resolveAgentReactionGuidance(cfg, accountId);
      return level ? { level, channelLabel: "Zulip" } : undefined;
    },
  },
  actions: zulipMessageActions,
  threading: zulipThreading,
  directory: zulipDirectory,
  resolver: zulipResolver,
  messaging: {
    normalizeTarget: normalizeZulipMessagingTarget,
    resolveSessionConversation: resolveZulipSessionConversation,
    resolveSessionTarget: ({ kind, id }) => {
      const trimmedId = id.trim();
      if (kind === "group" && /^[^\s@:]+@[^\s@:]+$/.test(trimmedId)) {
        return `user:${trimmedId}`;
      }
      return undefined;
    },
    resolveOutboundSessionRoute: resolveZulipOutboundSessionRoute,
    targetResolver: {
      looksLikeId: looksLikeZulipTargetId,
      hint: "<stream:NAME[:topic]|user:email|user:group:ID,ID|#stream[:topic]|@email>",
    },
  },
  outbound: zulipOutboundAdapter,
  message: zulipMessageAdapter,
  status: {
    defaultRuntime: {
      accountId: DEFAULT_ACCOUNT_ID,
      running: false,
      connected: false,
      lastConnectedAt: null,
      lastDisconnect: null,
      lastStartAt: null,
      lastStopAt: null,
      lastError: null,
    },
    buildChannelSummary: ({ snapshot }) => {
      const zulipSnapshot = snapshot as ChannelAccountSnapshot & {
        apiKeySource?: string;
        emailSource?: string;
        baseUrl?: string | null;
      };
      return {
        configured: zulipSnapshot.configured ?? false,
        apiKeySource: zulipSnapshot.apiKeySource ?? "none",
        emailSource: zulipSnapshot.emailSource ?? "none",
        running: zulipSnapshot.running ?? false,
        connected: zulipSnapshot.connected ?? false,
        lastStartAt: zulipSnapshot.lastStartAt ?? null,
        lastStopAt: zulipSnapshot.lastStopAt ?? null,
        lastError: zulipSnapshot.lastError ?? null,
        baseUrl: zulipSnapshot.baseUrl ?? null,
        probe: zulipSnapshot.probe,
        lastProbeAt: zulipSnapshot.lastProbeAt ?? null,
      };
    },
    probeAccount: async ({ account, timeoutMs, cfg }) => {
      const approvalSetupWarnings = collectZulipApprovalSetupWarnings(cfg, account.accountId, approvalSetupPath(cfg, account.accountId)).map((warning) => warning.message);
      const runtimeAccount = await resolveZulipRuntimeAccount({ cfg, accountId: account.accountId });
      const apiKey = runtimeAccount.apiKey?.trim();
      const email = runtimeAccount.email?.trim();
      const baseUrl = runtimeAccount.baseUrl?.trim();
      if (!apiKey || !email || !baseUrl) {
        return { ok: false, error: "apiKey, email, or url missing", approvalSetupWarnings };
      }
      const { probeZulip } = await import("./zulip/probe.js");
      return { ...await probeZulip(baseUrl, email, apiKey, timeoutMs), approvalSetupWarnings };
    },
    buildAccountSnapshot: ({ account, runtime, probe }) =>
      ({
        accountId: account.accountId,
        name: account.name,
        enabled: account.enabled,
        configured: isZulipAccountConfigured(account),
        // Expose token/tokenSource for status display (maps to apiKey)
        tokenSource: account.apiKeySource,
        apiKeySource: account.apiKeySource,
        ...(account.apiKeyRef ? { apiKeyRef: `${account.apiKeyRef.source}:${account.apiKeyRef.provider}:${account.apiKeyRef.id}` } : {}),
        emailSource: account.emailSource,
        baseUrl: account.baseUrl,
        running: runtime?.running ?? false,
        connected: runtime?.connected ?? false,
        lastConnectedAt: runtime?.lastConnectedAt ?? null,
        lastDisconnect: runtime?.lastDisconnect ?? null,
        lastStartAt: runtime?.lastStartAt ?? null,
        lastStopAt: runtime?.lastStopAt ?? null,
        lastError: runtime?.lastError ?? null,
        probe,
        lastInboundAt: runtime?.lastInboundAt ?? null,
        lastOutboundAt: runtime?.lastOutboundAt ?? null,
      }) as ChannelAccountSnapshot,
  },
  setup: {
    resolveAccountId: ({ accountId }) => normalizeAccountId(accountId),
    applyAccountName: ({ cfg, accountId, name }) =>
      applyAccountNameToChannelSection({
        cfg,
        channelKey: "zulip",
        accountId,
        name,
      }),
    validateInput: ({ accountId, input }) => {
      const zulipInput = input as ZulipSetupInput;
      if (input.useEnv && accountId !== DEFAULT_ACCOUNT_ID) {
        return "Zulip env vars can only be used for the default account.";
      }
      const apiKey = zulipInput.apiKey ?? zulipInput.botToken ?? input.token;
      const email = zulipInput.email;
      const baseUrl = zulipInput.httpUrl;
      if (!input.useEnv && (!apiKey || !email || !baseUrl)) {
        return "Zulip requires --api-key, --email, and --http-url (or --use-env).";
      }
      if (baseUrl && !normalizeZulipBaseUrl(baseUrl)) {
        return "Zulip --http-url must include a valid base URL.";
      }
      return null;
    },
    applyAccountConfig: ({ cfg, accountId, input }) => {
      const zulipInput = input as ZulipSetupInput;
      const apiKey = zulipInput.apiKey ?? zulipInput.botToken ?? input.token;
      const email = zulipInput.email;
      const baseUrl = zulipInput.httpUrl?.trim();
      const existingAccounts = ((cfg.channels?.zulip as ZulipConfig | undefined)?.accounts ?? {}) as Record<string, ZulipAccountConfig>;
      const namedConfig = applyAccountNameToChannelSection({
        cfg,
        channelKey: "zulip",
        accountId,
        name: input.name,
      });
      const next =
        accountId !== DEFAULT_ACCOUNT_ID
          ? migrateBaseNameToDefaultAccount({
              cfg: namedConfig,
              channelKey: "zulip",
            })
          : namedConfig;
      const zulipSection = (next.channels?.zulip ?? {}) as ZulipConfig;
      const zulipAccounts = (zulipSection.accounts ?? {}) as Record<string, ZulipAccountConfig>;
      if (accountId === DEFAULT_ACCOUNT_ID) {
        return {
          ...next,
          channels: {
            ...next.channels,
            zulip: {
              ...zulipSection,
              enabled: zulipSection.enabled ?? true,
              ...(input.useEnv
                ? {}
                : {
                    ...(apiKey ? { apiKey } : {}),
                    ...(email ? { email } : {}),
                    ...(baseUrl ? { url: baseUrl } : {}),
                  }),
            },
          },
        };
      }
      return {
        ...next,
        channels: {
          ...next.channels,
          zulip: {
            ...zulipSection,
            enabled: zulipSection.enabled ?? true,
            accounts: {
              ...zulipAccounts,
              [accountId]: {
                ...zulipAccounts[accountId],
                ...(existingAccounts[accountId] ? {} : { enabled: true }),
                ...(apiKey ? { apiKey } : {}),
                ...(email ? { email } : {}),
                ...(baseUrl ? { url: baseUrl } : {}),
              },
            },
          },
        },
      };
    },
  },
  lifecycle: zulipLifecycle,
  heartbeat: zulipHeartbeat,
  gateway: {
    stopAccount: async (ctx) => stopZulipAccount(ctx.accountId),
    startAccount: async (ctx) => {
      const account = await resolveZulipRuntimeAccount({ cfg: ctx.cfg, accountId: ctx.account.accountId });
      ctx.setStatus({
        accountId: account.accountId,
        baseUrl: account.baseUrl,
        apiKeySource: account.apiKeySource,
        emailSource: account.emailSource,
      } as ChannelAccountSnapshot);
      ctx.log?.info(`[${account.accountId}] starting channel`);
      const setupWarnings = collectZulipApprovalSetupWarnings(ctx.cfg, account.accountId, approvalSetupPath(ctx.cfg, account.accountId));
      if (setupWarnings.length) ctx.log?.warn("[" + account.accountId + "] approval setup: " + setupWarnings.map((warning) => warning.message).join(" "));
      return runZulipAccount({
        email: account.email ?? undefined,
        baseUrl: account.baseUrl ?? undefined,
        accountId: account.accountId,
        config: ctx.cfg,
        getConfig: () => getZulipRuntime().config.current() as OpenClawConfig,
        runtime: ctx.runtime,
        abortSignal: ctx.abortSignal,
        statusSink: (patch) => ctx.setStatus({ accountId: ctx.accountId, ...patch }),
      });
    },
  },
} as ChannelPlugin<ResolvedZulipAccount> & {
  approvalCapability: typeof zulipApprovalAuth;
  agentPrompt: NonNullable<ChannelPlugin<ResolvedZulipAccount>["agentPrompt"]> & {
    questionInputMode: "buttons";
  };
};
