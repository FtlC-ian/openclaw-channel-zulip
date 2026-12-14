import { readApprovalBinding } from "./approval-sdk.js";
import { resolveZulipApprovers } from "../approval-auth.js";
import { resolveZulipApprovalReactionControls, zulipApprovalReactions } from "./approval-reactions.js";
import fsPromises from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadOutboundMediaFromUrl,
  resolveMessagePresentationActionValue,
  resolvePreferredOpenClawTmpDir,
} from "../sdk.js";
import type { MessagePresentation, OpenClawConfig } from "../sdk.js";
import { getZulipRuntime } from "../runtime.js";
import { resolveZulipRuntimeAccount } from "./accounts.js";
import { neutralizeUntrustedZulipWildcards } from "./outbound-guard.js";
import { isZulipSessionTarget, normalizeLegacyZulipTarget, resolveZulipDestination } from "./destination.js";
import { prependZulipRoutingNotice, resolveZulipSendDestination, type ZulipRoutingFallback } from "./routing-fallback.js";
import {
  createZulipClient,
  normalizeZulipBaseUrl,
  resolveZulipPrivateRecipient,
  resolveZulipStreamId,
  sendZulipPrivateMessage,
  sendZulipStreamMessage,
  uploadZulipFile,
} from "./client.js";
import {
  getZulipQuestionDeliveryContext,
  zulipQuestionZformStore,
} from "./question-zform.js";

type ZulipChannelData = {
  zulip?: {
    widgetContent?: unknown;
  };
  execApproval?: {
    approvalId?: string;
    approvalSlug?: string;
    allowedDecisions?: unknown;
  };
  [key: string]: unknown;
};

type OutboundMediaAccess = {
  localRoots?: readonly string[];
  readFile?: (filePath: string) => Promise<Buffer>;
  workspaceDir?: string;
};

type ZulipWidgetChoice = {
  type: "multiple_choice";
  short_name: string;
  long_name: string;
  reply: string;
};

type ZulipWidgetContent = {
  widget_type: "zform";
  extra_data: {
    type: "choices";
    heading: string;
    choices: ZulipWidgetChoice[];
    max_selections?: number;
    poll?: true;
  };
};

type PollInput = {
  question: string;
  options: string[];
  maxSelections?: number;
};

export type ZulipSendOpts = {
  cfg: OpenClawConfig;
  apiKey?: string;
  email?: string;
  baseUrl?: string;
  accountId?: string;
  mediaUrl?: string;
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  topic?: string;
  presentation?: MessagePresentation;
  channelData?: ZulipChannelData;
  /** Reuse one recovery choice across all parts of a logical payload. */
  routingFallback?: ZulipRoutingFallback;
  credentialNotice?: boolean;
};

export type ZulipSendResult = {
  messageId: string;
  channelId: string;
  target: { kind: "chat" | "channel"; id: string };
  threadId?: string;
  meta?: { routingFallback: ZulipRoutingFallback };
};

const getCore = () => getZulipRuntime();

function presentationToZulipWidgetContent(
  presentation?: MessagePresentation,
): ZulipWidgetContent | undefined {
  const choices: ZulipWidgetChoice[] = [];
  for (const block of presentation?.blocks ?? []) {
    if (block.type !== "buttons") {
      continue;
    }
    for (const button of block.buttons ?? []) {
      const label = button.label?.trim();
      const reply = resolveMessagePresentationActionValue(button.action)?.trim();
      if (!label || !reply) {
        continue;
      }
      choices.push({
        type: "multiple_choice",
        short_name: label,
        long_name: label,
        reply,
      });
    }
  }
  if (choices.length === 0) {
    return undefined;
  }
  const heading =
    presentation?.title?.trim() ||
    presentation?.blocks.find((block) => block.type === "text")?.text?.trim() || "Choose an action";
  return {
    widget_type: "zform",
    extra_data: {
      type: "choices",
      heading,
      choices,
    },
  };
}

export { presentationToZulipWidgetContent };

export function pollToZulipWidgetContent(poll: PollInput): ZulipWidgetContent {
  const heading = neutralizeUntrustedZulipWildcards(poll.question.trim());
  const choices = poll.options
    .map((option) => neutralizeUntrustedZulipWildcards(option.trim()))
    .filter(Boolean)
    .map((option) => ({
      type: "multiple_choice" as const,
      short_name: option,
      long_name: option,
      reply: option,
    }));

  return {
    widget_type: "zform",
    extra_data: {
      type: "choices",
      heading,
      choices,
      poll: true,
      ...(poll.maxSelections && poll.maxSelections > 1
        ? { max_selections: poll.maxSelections }
        : {}),
    },
  };
}

export function resolveZulipWidgetContent(params: {
  presentation?: MessagePresentation;
  channelData?: ZulipChannelData;
}): unknown {
  const presentationWidget = presentationToZulipWidgetContent(params.presentation);
  if (presentationWidget) {
    return presentationWidget;
  }
  const explicitWidget = params.channelData?.zulip?.widgetContent;
  if (explicitWidget && typeof explicitWidget === "object" && !Array.isArray(explicitWidget)) {
    return explicitWidget;
  }
  return undefined;
}

/**
 * Escape triple backticks in text to prevent breaking Zulip code fences.
 * Uses zero-width space (\u200b) between backticks.
 */
function sanitizeBackticks(text: string): string {
  return text.replace(/```/g, "`\u200b`\u200b`");
}

function normalizeMessage(text: string, mediaUrl?: string): string {
  const trimmed = sanitizeBackticks(text.trim());
  const media = mediaUrl?.trim();
  return [trimmed, media].filter(Boolean).join("\n");
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function resolveZulipLocalPath(value: string): string | null {
  if (value.startsWith("file://")) {
    return fileURLToPath(value);
  }
  if (!isHttpUrl(value)) {
    return value;
  }
  return null;
}

function hasHostMediaAccess(opts: ZulipSendOpts): boolean {
  return Boolean(opts.mediaAccess || opts.mediaLocalRoots?.length || opts.mediaReadFile);
}

async function writeTempFile(
  buffer: Buffer,
  filename: string,
): Promise<{ filePath: string; dir: string }> {
  const dir = await fsPromises.mkdtemp(
    path.join(resolvePreferredOpenClawTmpDir(), "zulip-upload-"),
  );
  const filePath = path.join(dir, filename);
  await fsPromises.writeFile(filePath, buffer);
  return { filePath, dir };
}

export async function sendMessageZulip(
  to: string,
  text: string,
  opts: ZulipSendOpts,
): Promise<ZulipSendResult> {
  const core = getCore();
  const logger = core.logging.getChildLogger({ module: "zulip" });
  const account = await resolveZulipRuntimeAccount({
    cfg: opts.cfg,
    accountId: opts.accountId,
  });
  const apiKey = opts.apiKey?.trim() || account.apiKey?.trim();
  const email = opts.email?.trim() || account.email?.trim();
  if (!apiKey || !email) {
    throw new Error(
      `Zulip apiKey/email missing for account "${account.accountId}" (set channels.zulip.accounts.${account.accountId}.apiKey/email or ZULIP_API_KEY/ZULIP_EMAIL for default).`,
    );
  }
  const baseUrl = normalizeZulipBaseUrl(opts.baseUrl ?? account.baseUrl);
  if (!baseUrl) {
    throw new Error(
      `Zulip url missing for account "${account.accountId}" (set channels.zulip.accounts.${account.accountId}.url or ZULIP_URL for default).`,
    );
  }

  const client = createZulipClient({
    baseUrl,
    email,
    apiKey,
    cfg: opts.cfg,
    log: {
      retry: (event) => logger.warn?.("zulip api request retry", event),
      failure: (event) => logger.error?.("zulip api request failed", event),
    },
  });
  const normalizedTarget = isZulipSessionTarget(to)
    ? { normalized: to.trim(), convertedFromLegacy: false }
    : normalizeLegacyZulipTarget(to);
  if (normalizedTarget.convertedFromLegacy) {
    logger.warn?.("zulip send received legacy session-key target, auto-converting", {
      originalTo: to,
      normalizedTo: normalizedTarget.normalized,
    });
  }
  if (opts.routingFallback && (opts.routingFallback.selectedAccountId !== account.accountId
    || opts.routingFallback.requestedTarget !== normalizedTarget.normalized)) {
    throw new Error("Zulip routing fallback belongs to a different payload target or account");
  }
  const { target, fallback } = opts.routingFallback
    ? { target: resolveZulipDestination(opts.routingFallback.destination), fallback: opts.routingFallback }
    : await resolveZulipSendDestination({
        client, to: normalizedTarget.normalized, topic: opts.topic, accountId: account.accountId, config: account.config,
      });
  if (fallback) logger.warn?.("zulip routing fallback", fallback);
  if (target.kind === "user" && target.email.startsWith("group:")) {
    target.email = await resolveZulipPrivateRecipient(client, target.email);
  }
  const questionDeliveryContext = getZulipQuestionDeliveryContext();
  const questionPreparation = questionDeliveryContext
    ? zulipQuestionZformStore.prepare({
        presentation: opts.presentation,
        channelData: opts.channelData,
      }, account.config.questions?.widget)
    : undefined;
  let message = questionPreparation?.pollContent
    ? questionPreparation.pollContext ?? ""
    : text?.trim() ?? "";
  const rawMediaUrl = opts.mediaUrl?.trim();
  let mediaUrl = rawMediaUrl;
  let tempFilePath: string | undefined;
  let tempDir: string | undefined;
  let tempFileCleanup = false;

  if (mediaUrl) {
    const localPath = resolveZulipLocalPath(mediaUrl);
    const isZulipHosted = isHttpUrl(mediaUrl) && mediaUrl.startsWith(baseUrl);
    if (localPath) {
      if (account.config.media?.localUploads === false) {
        throw new Error("Zulip local-file uploads are disabled by media.localUploads");
      }
      const roots = [...(opts.mediaAccess?.localRoots ?? []), ...(opts.mediaLocalRoots ?? []),
        ...(account.config.media?.localRoots ?? [])];
      if (roots.length === 0) {
        throw new Error("Zulip local-file upload requires host media roots or media.localRoots");
      }
      const resolved = await fsPromises.realpath(localPath);
      const realRoots = await Promise.all(roots.map(async (root) => {
        if (!path.isAbsolute(root)) throw new Error("Zulip media.localRoots must be absolute paths");
        return fsPromises.realpath(root);
      }));
      if (!realRoots.some((root) => {
        const relative = path.relative(root, resolved);
        return relative !== "" && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
      })) {
        throw new Error("Zulip local-file upload is outside allowed media roots");
      }
      const maxBytes = (account.config.mediaMaxMb ?? opts.cfg.agents?.defaults?.mediaMaxMb ?? 5) * 1024 * 1024;
      const stat = await fsPromises.stat(resolved);
      if (!stat.isFile() || stat.size > maxBytes) throw new Error("Zulip local-file upload exceeds mediaMaxMb or is not a regular file");
      const handle = await fsPromises.open(resolved, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      let buffer: Buffer;
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > maxBytes) {
          throw new Error("Zulip local-file upload changed during validation or exceeds mediaMaxMb");
        }
        const bytes = Buffer.alloc(maxBytes + 1);
        let length = 0;
        while (length < bytes.length) {
          const result = await handle.read(bytes, length, bytes.length - length, null);
          if (result.bytesRead === 0) break;
          length += result.bytesRead;
        }
        if (length > maxBytes) throw new Error("Zulip local-file upload exceeds mediaMaxMb");
        buffer = bytes.subarray(0, length);
      } finally {
        await handle.close();
      }
      const temp = await writeTempFile(buffer, path.basename(resolved));
      try {
        mediaUrl = (await uploadZulipFile(client, temp.filePath)).url;
      } finally {
        await fsPromises.rm(temp.dir, { recursive: true, force: true });
      }
    } else if (hasHostMediaAccess(opts) && !isZulipHosted) {
      const maxBytes = (opts.cfg.agents?.defaults?.mediaMaxMb ?? 5) * 1024 * 1024;
      const loaded = await loadOutboundMediaFromUrl(mediaUrl, {
        maxBytes,
        mediaAccess: opts.mediaAccess,
        mediaLocalRoots: opts.mediaLocalRoots,
        mediaReadFile: opts.mediaReadFile,
      });
      const filename =
        loaded.fileName ||
        (() => {
          try {
            return path.basename(new URL(mediaUrl).pathname) || "upload.bin";
          } catch {
            return path.basename(localPath ?? "") || "upload.bin";
          }
        })();
      const temp = await writeTempFile(loaded.buffer, filename);
      tempFilePath = temp.filePath;
      tempDir = temp.dir;
      tempFileCleanup = true;
      try {
        const upload = await uploadZulipFile(client, tempFilePath);
        mediaUrl = upload.url;
      } finally {
        await fsPromises.unlink(tempFilePath).catch(() => undefined);
        await fsPromises.rmdir(tempDir).catch(() => undefined);
      }
    } else if (isHttpUrl(mediaUrl) && !isZulipHosted) {
      const maxBytes = (opts.cfg.agents?.defaults?.mediaMaxMb ?? 5) * 1024 * 1024;
      const fetched = await core.channel.media.readRemoteMediaBuffer({
        url: mediaUrl,
        maxBytes,
      });
      const filename = (() => {
        try {
          return path.basename(new URL(mediaUrl).pathname) || "upload.bin";
        } catch {
          return "upload.bin";
        }
      })();
      if (core.channel.media?.saveMediaBuffer) {
        const saved = await core.channel.media.saveMediaBuffer(
          fetched.buffer,
          fetched.contentType ?? "application/octet-stream",
          "outbound",
          maxBytes,
          filename,
        );
        tempFilePath = saved.path;
      } else {
        const temp = await writeTempFile(fetched.buffer, filename);
        tempFilePath = temp.filePath;
        tempDir = temp.dir;
        tempFileCleanup = true;
      }
      try {
        const upload = await uploadZulipFile(client, tempFilePath);
        mediaUrl = upload.url;
      } finally {
        if (tempFileCleanup && tempFilePath) {
          await fsPromises.unlink(tempFilePath).catch(() => undefined);
          if (tempDir) {
            await fsPromises.rmdir(tempDir).catch(() => undefined);
          }
        }
      }
    }
    message = normalizeMessage(message, mediaUrl);
  }

  if (message) {
    const tableMode = core.channel.text.resolveMarkdownTableMode({
      cfg: opts.cfg,
      channel: "zulip",
      accountId: account.accountId,
    });
    message = core.channel.text.convertMarkdownTables(message, tableMode);
  }

  message = prependZulipRoutingNotice(message, fallback);
  const approvalBinding = readApprovalBinding({ payload: { presentation: opts.presentation, channelData: opts.channelData } });
  if (approvalBinding && resolveZulipApprovers(opts.cfg, account.accountId).length > 0) {
    const controls = resolveZulipApprovalReactionControls(approvalBinding.allowedDecisions, account.config.approvalReactions);
    if (controls.length > 0) {
      message += `\n\nAuthorized approvers can also react: ${controls.map(({ emoji, label }) => `${emoji} = ${label}`).join("; ")}.`;
    }
  }

  const preflightTargetSummary = (() => {
    if (target.kind === "user") {
      return { targetKind: target.kind, to: target.email };
    }
    return {
      targetKind: target.kind,
      stream: target.stream,
      topic: target.topic,
    };
  })();

  const presentationWidget = questionPreparation
    ? undefined
    : presentationToZulipWidgetContent(opts.presentation);
  const questionStreamId = questionPreparation && target.kind !== "user"
    ? await resolveZulipStreamId(client, target.stream)
    : undefined;
  const widgetContent = questionPreparation?.pollContent ? undefined : questionPreparation?.widgetContent ?? presentationWidget ?? resolveZulipWidgetContent({
    presentation: undefined,
    channelData: opts.channelData,
  });
  if (questionPreparation?.pollContent) {
    if (message) {
      if (target.kind === "user") await sendZulipPrivateMessage(client, { to: target.email, content: message, credentialNotice: false });
      else await sendZulipStreamMessage(client, { stream: target.stream, topic: target.topic, content: message, credentialNotice: false });
    }
    message = questionPreparation.pollContent;
  }

  if (!message && !widgetContent) {
    throw new Error("Zulip message is empty");
  }

  const widgetContentSource = questionPreparation
    ? "ask_user"
    : presentationWidget
      ? "presentation"
    : opts.channelData?.zulip?.widgetContent
      ? "channelData"
      : "none";
  logger.debug?.("zulip outbound send start", {
    ...preflightTargetSummary,
    accountId: account.accountId,
    hasMedia: Boolean(rawMediaUrl),
    hasPresentation: Boolean(opts.presentation?.blocks?.length),
    channelDataKeys: Object.keys(opts.channelData ?? {}),
    hasExecApprovalChannelData: Boolean(opts.channelData?.execApproval),
    hasExplicitWidgetContent: Boolean(opts.channelData?.zulip?.widgetContent),
    hasWidgetContent: Boolean(widgetContent),
    widgetContentSource,
    widgetType:
      widgetContent && typeof widgetContent === "object" && "widget_type" in widgetContent
        ? (widgetContent as { widget_type?: unknown }).widget_type
        : undefined,
    messageLength: message.length,
  });

  // Zulip refuses content edits on any widget message. Keep the canonical
  // approval prompt editable and deliver its zform as a disposable companion.
  const splitApprovalWidget = Boolean(approvalBinding && widgetContent && resolveZulipApprovers(opts.cfg, account.accountId).length);
  const promptWidget = splitApprovalWidget ? undefined : widgetContent;
  let widgetMessageId: string | undefined;
  let messageId = "unknown";
  if (target.kind === "user") {
    const response = await sendZulipPrivateMessage(client, {
      to: target.email,
      content: message,
      widgetContent: promptWidget,
      credentialNotice: questionPreparation?.pollContent ? false : opts.credentialNotice,
    });
    messageId = response.id ? String(response.id) : "unknown";
  } else {
    const response = await sendZulipStreamMessage(client, {
      stream: target.stream,
      topic: target.topic,
      content: message,
      widgetContent: promptWidget,
      credentialNotice: questionPreparation?.pollContent ? false : opts.credentialNotice,
    });
    messageId = response.id ? String(response.id) : "unknown";
  }

  logger.debug?.("zulip outbound send success", {
    ...preflightTargetSummary,
    accountId: account.accountId,
    messageId,
    hadWidget: Boolean(widgetContent),
    widgetContentSource,
  });

  if (splitApprovalWidget) {
    const content = `Approval controls for ${approvalBinding!.approvalId}`;
    try {
      const response = target.kind === "user"
        ? await sendZulipPrivateMessage(client, { to: target.email, content, widgetContent })
        : await sendZulipStreamMessage(client, { stream: target.stream, topic: target.topic, content, widgetContent });
      widgetMessageId = response.id ? String(response.id) : undefined;
    } catch (error) {
      // The canonical prompt is already visible. Do not report a failed delivery
      // or leave its fallback commands unbound merely because desktop controls
      // failed; reactions/manual approval remain available on the prompt.
      logger.warn?.("zulip approval companion delivery failed; retaining canonical prompt", {
        accountId: account.accountId, messageId, error: String(error),
      });
    }
  }

  if (questionPreparation) {
    const conversation =
      target.kind === "user"
        ? { kind: "dm" as const, recipient: target.email }
        : {
            kind: "stream" as const,
            stream: target.stream,
            topic: target.topic,
          };
    if (!zulipQuestionZformStore.register({
      preparation: questionPreparation,
      accountId: account.accountId,
      conversation: conversation.kind === "stream"
        ? { ...conversation, stream: questionStreamId! }
        : conversation,
      deliveryConversation: conversation,
      authorizedSenderId: questionDeliveryContext!.authorizedSenderId,
      sourceMessageId: messageId,
      sourceText: message,
      client,
      logDebug: (detail) => logger.debug?.(detail),
      logWarn: (detail) => logger.warn?.(detail),
    })) {
      logger.debug?.("zulip ask_user widget sent without native resolution binding", {
        accountId: account.accountId,
        messageId,
      });
    }
  }

  await zulipApprovalReactions.register({ cfg: opts.cfg, accountId: account.accountId, messageId, widgetMessageId, client, sourceText: message, payload: { presentation: opts.presentation, channelData: opts.channelData } });

  core.channel.activity.record({
    channel: "zulip",
    accountId: account.accountId,
    direction: "outbound",
  });

  return {
    messageId,
    channelId: target.kind === "stream" ? target.stream : target.email,
    target: { kind: target.kind === "stream" ? "channel" : "chat", id: target.kind === "stream" ? target.stream : target.email },
    ...(target.kind === "stream" ? { threadId: target.topic } : {}),
    ...(fallback ? { meta: { routingFallback: fallback } } : {}),
  };
}

export async function sendPollZulip(
  to: string,
  poll: PollInput,
  opts: Omit<ZulipSendOpts, "presentation" | "channelData">,
): Promise<ZulipSendResult> {
  return await sendMessageZulip(to, neutralizeUntrustedZulipWildcards(poll.question), {
    ...opts,
    credentialNotice: false,
    channelData: {
      zulip: {
        widgetContent: pollToZulipWidgetContent(poll),
      },
    },
  });
}
