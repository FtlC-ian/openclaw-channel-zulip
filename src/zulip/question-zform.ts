import { AsyncLocalStorage } from "node:async_hooks";
import { neutralizeUntrustedZulipWildcards } from "./outbound-guard.js";
import { resolveZulipDirectConversation } from "./direct-message.js";
import { randomBytes } from "node:crypto";
import { bindingHash, bindingScope, durableBindings, type DurableRecord } from "./durable-bindings.js";
import { questionGatewayRuntime } from "openclaw/plugin-sdk/question-gateway-runtime";
import type { MessagePresentation } from "../sdk.js";
import type { OpenClawConfig, ReplyPayload } from "../sdk.js";
import {
  deleteZulipMessage,
  fetchZulipUser,
  sendZulipPrivateMessage,
  sendZulipStreamMessage,
  type ZulipClient,
  type ZulipEvent,
  type ZulipMessage,
} from "./client.js";

const CONTROL_PREFIX = "ocq1:";
const NONCE_PATTERN = /^[A-Za-z0-9_-]{22}$/u;
const QUESTION_ID_PATTERN = /^ask_[a-f0-9]{32}$/u;
const ACTIVE_TTL_MS = 60 * 60 * 1_000;
const TERMINAL_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_TERMINAL_SUFFIX = 512;
const MAX_BINDINGS = 2_000;
const MAX_POLL_OPTION_LENGTH = 512;
const MAX_ADDED_OPTIONS = 64;
const MAX_ADDED_OPTION_LENGTH = 4096;

type ZulipQuestionConversation =
  | { kind: "dm"; recipient: string }
  | { kind: "stream"; stream: string; topic: string };

type ZulipQuestionBinding = {
  nonce: string;
  questionId: string;
  optionValues: string[];
  accountId: string;
  conversation: ZulipQuestionConversation;
  authorizedSenderId: string;
  sourceMessageId: string;
  sourceText: string;
  expiresAt: number;
  terminal: boolean;
  coreFinalized?: boolean;
  lastHeldNoticeAt?: number;
  resolving: boolean;
  poll?: { client: ZulipClient; displayOptions: string[]; customInput: boolean; addedOptions: Map<string, string>; logWarn?: (message: string) => void; expired?: boolean; editQueue?: Promise<void>; pendingHeading?: string };
  restored?: boolean;
  durable?: DurableRecord;
  durableReady?: Promise<void>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
};

type QuestionButton = {
  label: string;
  optionValue: string;
};

export type ZulipQuestionZformPreparation = {
  pollContent?: string;
  pollContext?: string;
  pollCustomInput?: boolean;
  nonce: string;
  questionId: string;
  optionValues: string[];
  widgetContent: {
    widget_type: "zform";
    extra_data: {
      type: "choices";
      heading: string;
      choices: Array<{
        type: "multiple_choice";
        short_name: string;
        long_name: string;
        reply: string;
      }>;
    };
  };
};

export type ZulipQuestionControlMessage = {
  accountId: string;
  conversation: ZulipQuestionConversation;
  senderId: string;
  senderName?: string;
  text: string;
  coreText?: string;
  html?: string;
  expectedBotMention?: string;
};

export type ZulipQuestionControlResult =
  | { recognized: false }
  | { recognized: true; status: "answered"; optionValue: string }
  | { recognized: true; status: "rejected"; feedback: string; suppressFeedback?: boolean }
  | { recognized: true; status: "stale"; feedback: string };

export type ZulipQuestionDeliveryContext = {
  authorizedSenderId: string;
  conversation: ZulipQuestionConversation;
};

const questionDeliveryContext = new AsyncLocalStorage<ZulipQuestionDeliveryContext>();

export function runWithZulipQuestionDeliveryContext<T>(
  context: ZulipQuestionDeliveryContext,
  fn: () => T,
): T {
  return questionDeliveryContext.run(context, fn);
}

export function getZulipQuestionDeliveryContext(): ZulipQuestionDeliveryContext | undefined {
  return questionDeliveryContext.getStore();
}

function normalizeIdentity(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeConversation(conversation: ZulipQuestionConversation): ZulipQuestionConversation {
  return conversation.kind === "dm"
    ? { kind: "dm", recipient: normalizeIdentity(conversation.recipient) }
    : {
        kind: "stream",
        stream: conversation.stream.trim(),
        topic: conversation.topic.trim(),
      };
}

function conversationsMatch(
  left: ZulipQuestionConversation,
  right: ZulipQuestionConversation,
): boolean {
  const normalizedLeft = normalizeConversation(left);
  const normalizedRight = normalizeConversation(right);
  if (normalizedLeft.kind !== normalizedRight.kind) {
    return false;
  }
  return normalizedLeft.kind === "dm"
    ? normalizedLeft.recipient === (normalizedRight as { kind: "dm"; recipient: string }).recipient
    : normalizedLeft.stream ===
        (normalizedRight as { kind: "stream"; stream: string; topic: string }).stream &&
        normalizedLeft.topic ===
          (normalizedRight as { kind: "stream"; stream: string; topic: string }).topic;
}

function readAskUserBinding(payload: Pick<ReplyPayload, "channelData">):
  | { questionId: string; optionValues: string[] }
  | undefined {
  const questionId = questionGatewayRuntime.readAskUserQuestionId(payload);
  const askUser = payload.channelData?.askUser;
  if (
    !questionId ||
    !QUESTION_ID_PATTERN.test(questionId) ||
    !askUser ||
    typeof askUser !== "object" ||
    Array.isArray(askUser)
  ) {
    return undefined;
  }
  const optionValues = (askUser as { optionValues?: unknown }).optionValues;
  if (
    !Array.isArray(optionValues) ||
    optionValues.length < 2 ||
    optionValues.length > 4 ||
    !optionValues.every((value) => typeof value === "string" && value.trim())
  ) {
    return undefined;
  }
  const normalized = optionValues.map((value) => value.trim().toLowerCase());
  if (new Set(normalized).size !== optionValues.length) {
    return undefined;
  }
  return { questionId, optionValues: [...optionValues] };
}

function readQuestionButtons(params: {
  presentation?: MessagePresentation;
  questionId: string;
  optionValues: readonly string[];
}): { buttons: QuestionButton[]; customInput: boolean } | undefined {
  const buttonBlocks = params.presentation?.blocks.filter((block) => block.type === "buttons") ?? [];
  if (buttonBlocks.length !== 1) {
    return undefined;
  }
  const buttons = new Map<string, QuestionButton>();
  let customInput = false;
  for (const button of buttonBlocks[0]?.buttons ?? []) {
    const action = button.action;
    if (action?.type !== "question" || action.questionId !== params.questionId) {
      return undefined;
    }
    if ("intent" in action) {
      customInput ||= action.intent === "custom-input";
      continue;
    }
    const optionIndex = params.optionValues.findIndex(
      (value) => value.trim().toLowerCase() === action.optionValue.trim().toLowerCase(),
    );
    if (optionIndex < 0 || !button.label.trim()) {
      return undefined;
    }
    const optionValue = params.optionValues[optionIndex]!;
    const key = optionValue.trim().toLowerCase();
    if (buttons.has(key)) {
      return undefined;
    }
    buttons.set(key, { label: button.label.trim(), optionValue });
  }
  if (buttons.size !== params.optionValues.length) {
    return undefined;
  }
  return { buttons: params.optionValues.map((optionValue) => buttons.get(optionValue.trim().toLowerCase())!), customInput };
}

function resolveHeading(presentation: MessagePresentation | undefined): string {
  return (
    presentation?.title?.trim() ||
    presentation?.blocks.find((block) => block.type === "text")?.text.trim() ||
    "Choose an option"
  );
}

function pollLine(value: string): string {
  return neutralizeUntrustedZulipWildcards(value).replace(/[\s\x1c-\x1e\x85]+/gu, " ").trim();
}

function pollAnswerHeading(value: string, sender: string): string {
  // Zulip inserts poll question updates as text, not as Markdown or HTML.
  const suffix = ` by ${pollLine(sender).slice(0, 100)}`;
  const answer = pollLine(value);
  const limit = MAX_TERMINAL_SUFFIX - "Answered: ".length - suffix.length;
  return `Answered: ${answer.length > limit ? `${answer.slice(0, limit - 1)}…` : answer}${suffix}`;
}

function isPermanentAddedAnswerRejection(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== "GatewayClientRequestError") return false;
  const { gatewayCode, details, retryable } = error as Error & {
    gatewayCode?: string;
    details?: { reason?: string };
    retryable?: boolean;
  };
  return gatewayCode === "INVALID_REQUEST" && !retryable &&
    (details?.reason === "QUESTION_INVALID_ANSWER" || error.message.startsWith("invalid question.resolve params:"));
}

function pollPresentation(presentation: MessagePresentation | undefined, buttons: QuestionButton[], customInput: boolean): { pollHeading: string; pollContext: string; pollOptions: string[] } {
  const guidance = new Set([
    "Reply with the number or option text.",
    "Reply with the number, the option text, or your own answer.",
    "Other: reply with your own answer.",
  ]);
  let optionText = buttons.map(button => button.label);
  const prose = (presentation?.blocks ?? []).flatMap(block => {
    if (block.type !== "text") return [];
    const text = block.text.trim();
    // Core exposes descriptions only in this presentation block, not in buttons
    // or channelData. Match its canonical-order labels before extracting prose.
    if (text.startsWith("- ") && guidance.has(text.split("\n").at(-1)!.trim())) {
      const options = text.slice(0, text.lastIndexOf("\n\n"));
      let offset = 0;
      const rendered: string[] = [];
      for (const [index, button] of buttons.entries()) {
        const prefix = `- ${button.label}`;
        if (!options.startsWith(prefix, offset)) break;
        const start = offset + prefix.length;
        const end = index + 1 < buttons.length ? options.indexOf(`\n- ${buttons[index + 1]!.label}`, start) : options.length;
        if (end < 0) break;
        const suffix = options.slice(start, end);
        if (suffix && !suffix.startsWith(": ")) break;
        rendered.push(`${button.label}${suffix}`);
        offset = end + 1;
      }
      if (rendered.length === buttons.length) optionText = rendered;
      return [];
    }
    const clean = text.split("\n").filter(line => !guidance.has(line.trim())).join("\n").trim();
    return clean ? [clean] : [];
  });
  const prompt = prose.shift();
  const title = presentation?.title?.trim();
  const heading = pollLine(title && prompt && pollLine(title) !== pollLine(prompt)
    ? `${title}: ${prompt}` : prompt || title || "Choose an option");
  const hint = " (tap one, or reply with your own answer)";
  return {
    pollHeading: customInput && heading.length + hint.length <= MAX_TERMINAL_SUFFIX
      ? `${heading}${hint}` : heading.length > MAX_TERMINAL_SUFFIX
        ? `${heading.slice(0, MAX_TERMINAL_SUFFIX - 1)}…` : heading,
    pollContext: neutralizeUntrustedZulipWildcards(prose.join("\n\n")),
    pollOptions: optionText.map(pollOption),
  };
}

async function boundedPollOperation<T>(signal: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(() => controller.abort(new DOMException("Poll operation timed out", "TimeoutError")), 10_000);
  timer.unref?.();
  let onAbort!: () => void;
  try {
    controller.signal.throwIfAborted();
    return await Promise.race([operation(controller.signal), new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
    })]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    if (onAbort) controller.signal.removeEventListener("abort", onAbort);
  }
}

function permanentVoteLookupFailure(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 429;
}

function pollOption(value: string, index: number): string {
  const line = pollLine(value);
  const capped = line.length > MAX_POLL_OPTION_LENGTH ? `${line.slice(0, MAX_POLL_OPTION_LENGTH - 1)}…` : line;
  return `(${index + 1}) ${capped}`;
}

function buildControlToken(nonce: string, optionIndex: number): string {
  return `${CONTROL_PREFIX}${nonce}:${optionIndex}`;
}

function stripExpectedBotMention(text: string, expectedBotMention: string | undefined): string {
  const trimmed = text.trim();
  const mention = expectedBotMention?.trim();
  if (!mention) {
    return trimmed;
  }
  const prefix = `@${mention}`;
  if (!trimmed.startsWith(prefix)) {
    return trimmed;
  }
  const remainder = trimmed.slice(prefix.length);
  return /^\s/u.test(remainder) ? remainder.trim() : trimmed;
}

function parseControlToken(text: string, expectedBotMention?: string):
  | { recognized: false }
  | { recognized: true; nonce?: string; optionIndex?: number; addedKey?: string } {
  const trimmed = stripExpectedBotMention(text, expectedBotMention);
  if (!trimmed.startsWith(CONTROL_PREFIX)) {
    return { recognized: false };
  }
  const match = trimmed.match(/^ocq1:([A-Za-z0-9_-]{22}):(?:([0-3])|a(\d+,\d+))$/u);
  if (!match || !NONCE_PATTERN.test(match[1] ?? "")) {
    return { recognized: true };
  }
  return { recognized: true, nonce: match[1], ...(match[3] ? { addedKey: match[3] } : { optionIndex: Number(match[2]) }) };
}

type FallbackSelection = (
  | { kind: "index"; optionIndex: number; optionText?: string }
  | { kind: "text"; optionText: string }
  | { kind: "invalid" }) & { wholeText?: string };

function decodeZulipText(text: string): string {
  return text
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&amp;/giu, "&")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .trim();
}

function parseFallbackSelection(params: {
  text: string;
  html?: string;
  expectedBotMention?: string;
}): FallbackSelection | undefined {
  const selection = parseFallbackSyntax(params);
  // Ordered-list HTML carries an explicit index even when Zulip's plain text
  // has lost it. Otherwise preserve the whole reply before numeric parsing.
  return selection && !/<\/?(?:ol|li)\b/iu.test(params.html ?? "")
    ? { ...selection, wholeText: stripExpectedBotMention(params.text, params.expectedBotMention).trim() }
    : selection;
}

function parseFallbackSyntax(params: {
  text: string;
  html?: string;
  expectedBotMention?: string;
}): FallbackSelection | undefined {
  const html = params.html?.trim();
  if (html) {
    const match = html.match(
      /^<ol\s+start=["']([1-4])["']\s*>\s*<li>([^<>]*)<\/li>\s*<\/ol>$/iu,
    );
    if (match) {
      return {
        kind: "index",
        optionIndex: Number(match[1]) - 1,
        optionText: decodeZulipText(match[2] ?? "") || undefined,
      };
    }
    if (/<\/?(?:ol|li)\b/iu.test(html)) {
      return { kind: "invalid" };
    }
  }

  const text = stripExpectedBotMention(params.text, params.expectedBotMention);
  const numbered = text.match(/^(\d+)(?:\.|\))?(?:\s+(.+))?$/u);
  if (numbered) {
    const optionNumber = Number(numbered[1]);
    if (!Number.isSafeInteger(optionNumber) || optionNumber < 1 || optionNumber > 4) {
      return { kind: "invalid" };
    }
    return {
      kind: "index",
      optionIndex: optionNumber - 1,
      optionText: numbered[2]?.trim() || undefined,
    };
  }
  if (!text) {
    return undefined;
  }
  return { kind: "text", optionText: text.trim() };
}

function resolveFallbackOption(
  binding: ZulipQuestionBinding,
  selection: FallbackSelection,
): { kind: "match"; optionValue: string } | { kind: "invalid" } | { kind: "none" } | { kind: "ambiguous"; allowText: boolean } {
  if (selection.wholeText) {
    const text = selection.wholeText.toLowerCase();
    const canonicalText = binding.restored ? bindingHash(text) : text;
    const candidates = binding.optionValues.filter((value, i) =>
      value.trim().toLowerCase() === canonicalText || binding.poll?.displayOptions[i]?.toLowerCase() === text);
    if (candidates.length > 1) {
      // Core canonicalizes labels before Other. Only display-only collisions
      // can safely pass through; a canonical collision must be rephrased.
      return { kind: "ambiguous", allowText: !candidates.some(value => value.trim().toLowerCase() === canonicalText) };
    }
    if (candidates.length === 1) return { kind: "match", optionValue: candidates[0]! };
  }
  if (binding.poll) {
    if (selection.kind === "invalid") return { kind: "none" };
    const { optionValues, poll } = binding;
    const normalized = selection.optionText?.trim().toLowerCase();
    const displayPrefix = selection.kind === "text" ? normalized?.match(/^\((\d+)\)\s+(.+)$/u) : undefined;
    const index = displayPrefix ? Number(displayPrefix[1]) - 1 : selection.kind === "index" ? selection.optionIndex : undefined;
    const text = displayPrefix ? displayPrefix[2] : normalized;
    const isCanonical = (value: string) => value.trim().toLowerCase() === text;
    const matches = (value: string, i: number) => isCanonical(value) || poll.displayOptions[i]?.toLowerCase() === text;
    if (index !== undefined) {
      const value = optionValues[index];
      if (value && (!text || matches(value, index))) return { kind: "match", optionValue: value };
      // HTML can hide an index from core's plain-text parser. Do not forward
      // a mismatched canonical label that core would silently reinterpret.
      return { kind: !selection.wholeText && optionValues.some(isCanonical) ? "invalid" : "none" };
    }
    const candidates = optionValues.filter(matches);
    if (candidates.length > 1) {
      // Core canonicalizes plain-text answers too. A collision with a canonical
      // label must be rephrased or numbered rather than handed to that parser.
      return { kind: "ambiguous", allowText: !candidates.some(isCanonical) };
    }
    return candidates.length === 1 ? { kind: "match", optionValue: candidates[0]! } : { kind: "none" };
  }
  if (selection.kind === "invalid") return { kind: "invalid" };
  if (selection.kind === "text") {
    const optionValue = binding.optionValues.find(
      (value) => value.trim().toLowerCase() === (binding.restored ? bindingHash(selection.optionText.trim().toLowerCase()) : selection.optionText.trim().toLowerCase()),
    );
    return optionValue ? { kind: "match", optionValue } : { kind: "none" };
  }
  const optionValue = binding.optionValues[selection.optionIndex];
  if (!optionValue) {
    return { kind: "invalid" };
  }
  if (!selection.optionText) {
    return { kind: "match", optionValue };
  }
  const selectedText = binding.restored ? bindingHash(selection.optionText.trim().toLowerCase()) : selection.optionText.trim().toLowerCase();
  const namedOption = binding.optionValues.find(
    (value) => value.trim().toLowerCase() === selectedText,
  );
  if (namedOption) {
    return namedOption === optionValue ? { kind: "match", optionValue } : { kind: "invalid" };
  }
  return { kind: "none" };
}

function terminalText(sourceText: string, statusLine: string): string {
  const status = statusLine.trim();
  const icon = /^answered\b/iu.test(status)
    ? "✅"
    : /^(?:expired|timed out)\b/iu.test(status)
      ? "⏳"
      : /^(?:cancelled|canceled)\b/iu.test(status)
        ? "❌"
        : "ℹ️";
  const prefix = `> ${icon} `;
  const suffix = status
    ? `${prefix}${status.slice(0, Math.max(0, MAX_TERMINAL_SUFFIX - prefix.length))}`
    : "";
  return suffix ? `${sourceText.trim()}\n\n${suffix}` : sourceText.trim();
}

async function sendTerminalReplacement(params: {
  client: ZulipClient;
  conversation: ZulipQuestionConversation;
  content: string;
  maxRetries?: number;
}): Promise<string | undefined> {
  const response =
    params.conversation.kind === "dm"
      ? await sendZulipPrivateMessage(params.client, {
          to: params.conversation.recipient,
          content: params.content,
          maxRetries: params.maxRetries,
        })
      : await sendZulipStreamMessage(params.client, {
          stream: params.conversation.stream,
          topic: params.conversation.topic,
          content: params.content,
          maxRetries: params.maxRetries,
        });
  return response.id === undefined ? undefined : String(response.id);
}

export class ZulipQuestionZformStore {
  private readonly bindings = new Map<string, ZulipQuestionBinding>();

  constructor(private readonly maxBindings = MAX_BINDINGS) {}

  hasOpenQuestion(params: { accountId: string; conversation: ZulipQuestionConversation }): boolean {
    return [...this.bindings.values()].some(binding =>
      binding.accountId === params.accountId.trim() &&
      conversationsMatch(binding.conversation, params.conversation) &&
      !binding.terminal && binding.expiresAt > Date.now());
  }

  async restore(params: { cfg: OpenClawConfig; accountId: string; client: ZulipClient; hostVersion?: string }): Promise<void> {
    for (const { key, record } of await durableBindings.records(params.accountId, params.client)) {
      if (record.kind !== "question" || !record.id || !record.nonce || !record.conversation || !record.senderHash || !record.optionHashes || this.bindings.has(record.nonce)) continue;
      // The public authorizer runs after the read and before any write. A denied
      // probe detects pending state without replaying an answer.
      // 9.3 ignores authorize and would submit the probe as a real answer. Its
      // recovery is deliberately inert rather than risking duplicate resolution.
      const version = params.hostVersion?.match(/^(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number);
      const safeProbe = version && (version[0] > 2026 || version[0] === 2026 && (version[1] > 9 || version[1] === 9 && version[2] >= 6));
      const state = safeProbe && !record.terminalState ? await questionGatewayRuntime.resolveOption({ cfg: params.cfg, questionId: record.id, optionIndex: 0, authorize: () => false }) : { status: "already-terminal" as const };
      if (record.terminalState || record.expiresAt <= Date.now() || state.status === "already-terminal") {
        const claimed = await durableBindings.claim(key, record);
        if (!claimed) continue;
        if (!claimed.terminalState) {
          claimed.terminalState = "reserved";
          if (!await durableBindings.save(key, claimed)) continue;
          // Reserve before POST: an interrupted or ambiguous send is never replayed.
          try {
            await sendTerminalReplacement({ client: params.client, conversation: record.conversation, content: record.expiresAt <= Date.now() ? "⌛ Question expired" : "Question already resolved or unavailable", maxRetries: 0 });
          } catch { /* Terminal controls must still be removed after a failed notice. */ }
        }
        if (!await durableBindings.current(key, claimed)) continue;
        if (claimed.terminalState !== "source-deleted") {
          try { await deleteZulipMessage(params.client, { messageId: record.messageId }); }
          catch (error) {
            const failure = error as { status?: number; message?: string };
            if (failure.status !== 400 || !/Invalid message\(s\)/u.test(failure.message ?? "")) throw error;
          }
          claimed.terminalState = "source-deleted";
          if (!await durableBindings.save(key, claimed)) continue;
        }
        await durableBindings.remove(key, claimed);
        continue;
      }
      if (state.status !== "denied") continue;
      this.register({ preparation: { nonce: record.nonce, questionId: record.id, optionValues: record.optionHashes, widgetContent: { widget_type: "zform", extra_data: { type: "choices", heading: "", choices: [] } } }, accountId: params.accountId, conversation: record.conversation, authorizedSenderId: record.senderHash, sourceMessageId: record.messageId, sourceText: "", client: params.client, restoredRecord: record });
      const binding = this.bindings.get(record.nonce);
      if (binding) {
        await binding.durableReady;
        if (!binding.durable) this.deleteBinding(binding);
      }
    }
  }

  prepare(payload: Pick<ReplyPayload, "channelData" | "presentation">, widget: "zform" | "poll" = "zform"):
    | ZulipQuestionZformPreparation
    | undefined {
    const binding = readAskUserBinding(payload);
    if (!binding) {
      return undefined;
    }
    const choices = readQuestionButtons({
      presentation: payload.presentation,
      questionId: binding.questionId,
      optionValues: binding.optionValues,
    });
    if (!choices) {
      return undefined;
    }
    const { buttons, customInput } = choices;
    const nonce = randomBytes(16).toString("base64url");
    const poll = widget === "poll" ? pollPresentation(payload.presentation, buttons, customInput) : undefined;
    return {
      ...(poll ? { pollContent: `/poll ${poll.pollHeading}\n${poll.pollOptions.join("\n")}`, pollContext: poll.pollContext, pollCustomInput: customInput } : {}),
      nonce,
      questionId: binding.questionId,
      optionValues: binding.optionValues,
      widgetContent: {
        widget_type: "zform",
        extra_data: {
          type: "choices",
          heading: resolveHeading(payload.presentation),
          choices: buttons.map((button) => {
            const optionIndex = binding.optionValues.indexOf(button.optionValue);
            return {
              type: "multiple_choice" as const,
              short_name: button.label,
              long_name: button.label,
              reply: buildControlToken(nonce, optionIndex),
            };
          }),
        },
      },
    };
  }

  register(params: {
    preparation: ZulipQuestionZformPreparation;
    accountId: string;
    conversation: ZulipQuestionConversation;
    deliveryConversation?: ZulipQuestionConversation;
    authorizedSenderId: string;
    sourceMessageId: string;
    sourceText: string;
    client: ZulipClient;
    logDebug?: (message: string) => void;
    restoredRecord?: DurableRecord;
    logWarn?: (message: string) => void;
  }): boolean {
    const accountId = params.accountId.trim();
    const senderId = normalizeIdentity(params.authorizedSenderId);
    const sourceMessageId = params.sourceMessageId.trim();
    if (
      !QUESTION_ID_PATTERN.test(params.preparation.questionId) ||
      !accountId ||
      !senderId ||
      !sourceMessageId ||
      sourceMessageId === "unknown"
    ) {
      return false;
    }
    this.pruneForRegistration();
    const existing = this.bindings.get(params.preparation.nonce);
    if (existing || this.bindings.size >= this.maxBindings) {
      return false;
    }
    const binding: ZulipQuestionBinding = {
      nonce: params.preparation.nonce,
      questionId: params.preparation.questionId,
      optionValues: [...params.preparation.optionValues],
      accountId,
      conversation: normalizeConversation(params.conversation),
      authorizedSenderId: senderId,
      sourceMessageId,
      sourceText: params.sourceText,
      expiresAt: params.restoredRecord?.expiresAt ?? Date.now() + ACTIVE_TTL_MS,
      terminal: false,
      resolving: false,
      restored: Boolean(params.restoredRecord),
      ...(params.preparation.pollContent ? { poll: { client: params.client, logWarn: params.logWarn, customInput: params.preparation.pollCustomInput === true,
        displayOptions: params.preparation.pollContent.split("\n").slice(1).map(line => line.replace(/^\([1-4]\) /u, "")), addedOptions: new Map<string, string>() } } : {}),
    };
    this.bindings.set(binding.nonce, binding);
    if (!binding.poll) binding.durableReady = durableBindings.claim(`question:${accountId}:${binding.nonce}`, { kind: "question", accountId, scope: bindingScope(params.client), messageId: sourceMessageId, id: binding.questionId, nonce: binding.nonce, conversation: binding.conversation, senderHash: params.restoredRecord?.senderHash ?? bindingHash(senderId), optionHashes: params.restoredRecord?.optionHashes ?? binding.optionValues.map(value => bindingHash(value.trim().toLowerCase())), expiresAt: binding.expiresAt }, params.restoredRecord?.generation).then(record => { binding.durable = record; });
    const expire = () => {
      if (binding.terminal) return;
      if (binding.resolving) {
        binding.cleanupTimer = setTimeout(expire, 1_000);
        binding.cleanupTimer.unref?.();
        return;
      }
      this.expireBinding(binding);
    };
    binding.cleanupTimer = setTimeout(expire, Math.max(0, binding.expiresAt - Date.now()));
    binding.cleanupTimer.unref?.();
    try {
      questionGatewayRuntime.registerChannelDelivery({
        questionId: binding.questionId,
        deliveryId: `zulip-${binding.poll ? "poll" : "zform"}:${accountId}:${sourceMessageId}`,
        finalize: async (statusLine) => {
          binding.coreFinalized = true;
          if (binding.poll) {
            if (binding.terminal || binding.resolving) return;
            if (/^(?:expired|timed out)\b/iu.test(statusLine)) {
              this.expireBinding(binding);
              return;
            }
            this.markTerminal(binding);
            void this.updatePoll(binding, statusLine);
            return;
          }
          await binding.durableReady;
          if (binding.restored && !binding.durable || binding.durable && !await durableBindings.current(`question:${binding.accountId}:${binding.nonce}`, binding.durable)) return;
          this.markTerminal(binding);
          let replacementMessageId: string | undefined;
          try {
            replacementMessageId = await sendTerminalReplacement({
              client: params.client,
              conversation: params.deliveryConversation ?? binding.conversation,
              content: terminalText(binding.sourceText, statusLine),
            });
          } catch (error) {
            params.logDebug?.(
              `zulip: unable to send terminal replacement for ask_user message ${sourceMessageId}: ${String(error)}`,
            );
            return;
          }
          if (!replacementMessageId) {
            params.logDebug?.(
              `zulip: terminal replacement for ask_user message ${sourceMessageId} returned no message id; retaining source widget`,
            );
            return;
          }
          try {
            await deleteZulipMessage(params.client, { messageId: sourceMessageId });
            await binding.durableReady;
            if (binding.durable) await durableBindings.remove(`question:${binding.accountId}:${binding.nonce}`, binding.durable);
          } catch (sourceDeleteError) {
            params.logDebug?.(
              `zulip: unable to delete finalized ask_user source message ${sourceMessageId}: ${String(sourceDeleteError)}`,
            );
            try {
              await deleteZulipMessage(params.client, { messageId: replacementMessageId });
            } catch (cleanupError) {
              params.logDebug?.(
                `zulip: unable to clean up terminal replacement message ${replacementMessageId} after source deletion failed: ${String(cleanupError)}`,
              );
            }
          }
        },
      });
    } catch (error) {
      this.deleteBinding(binding);
      params.logDebug?.(`zulip: unable to register ask_user delivery: ${String(error)}`);
      return false;
    }
    return true;
  }

  recognizes(message: ZulipQuestionControlMessage): boolean {
    if (parseControlToken(message.text, message.expectedBotMention).recognized) {
      return true;
    }
    const selection = parseFallbackSelection(message);
    if (!selection) return Boolean(this.coreCouldSelect(message));
    const { activeMatches: active, terminalMatches } = this.fallbackMatches(message, selection);
    if (active.length === 0) return terminalMatches.length === 1 || Boolean(this.coreCouldSelect(message));
    return !(active.length > 1 && active.every(({ binding, resolution }) => binding.poll && resolution.kind === "match")) || Boolean(this.coreCouldSelect(message));
  }

  async readVote(params: { event: ZulipEvent; accountId: string; client: ZulipClient; botUserId: string; abortSignal?: AbortSignal }): Promise<ZulipMessage | undefined> {
    const { event } = params;
    if (event.type !== "submessage" || event.msg_type !== "widget" ||
        !Number.isSafeInteger(event.sender_id) || event.sender_id! <= 0 ||
        !Number.isSafeInteger(event.message_id) || event.message_id! <= 0) return;
    const binding = [...this.bindings.values()].find(candidate => candidate.poll &&
      candidate.accountId === params.accountId && candidate.sourceMessageId === String(event.message_id) &&
      bindingScope(candidate.poll.client) === bindingScope(params.client));
    const poll = binding?.poll;
    if (!binding || !poll || binding.terminal || binding.resolving || binding.expiresAt <= Date.now()) return;
    let data: unknown;
    try { data = JSON.parse(event.content ?? ""); } catch { return; }
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const vote = data as { type?: unknown; key?: unknown; vote?: unknown; idx?: unknown; option?: unknown };
    const isAdded = vote.type === "new_option";
    if (isAdded) {
      if (!poll.customInput || !Number.isSafeInteger(vote.idx) || (vote.idx as number) < 0 || typeof vote.option !== "string" ||
          !pollLine(vote.option) || vote.option.length > MAX_ADDED_OPTION_LENGTH) return;
    } else if (vote.type !== "vote" || vote.vote !== 1 || typeof vote.key !== "string") return;
    const match = !isAdded && typeof vote.key === "string" ? /^canned,([0-3])$/u.exec(vote.key) : null;
    const addedKey = isAdded ? `${event.sender_id},${vote.idx}` : vote.key as string;
    if (!isAdded && !(match && binding.optionValues[Number(match[1])]) &&
        !(poll.customInput && addedKey.startsWith(`${event.sender_id},`) && poll.addedOptions.has(addedKey))) return;
    try {
      return await boundedPollOperation(params.abortSignal, async signal => {
        const user = await fetchZulipUser(params.client, String(event.sender_id), { signal });
        if (user.is_bot || user.is_active === false ||
            normalizeIdentity(user.email || user.id) !== binding.authorizedSenderId) return;
        const response = await params.client.request<{ result: string; msg?: string; message?: ZulipMessage }>(
          `/messages/${event.message_id}?allow_empty_topic_name=true`, { signal },
        );
        if (response.result !== "success") {
          if (/(?:no such|not found|invalid message|does not exist|deleted)/iu.test(response.msg ?? "")) return;
          throw new Error(response.msg || "Poll source lookup failed");
        }
        const message = response.message;
        if (!message || String(message.id) !== binding.sourceMessageId || String(message.sender_id) !== params.botUserId) return;
        const conversation: ZulipQuestionConversation | undefined = message.type === "stream"
          ? { kind: "stream", stream: String(message.stream_id), topic: message.subject ?? "" }
          : message.type === "private" && Array.isArray(message.display_recipient) &&
              message.display_recipient.length >= 2 && message.display_recipient.some(recipient => String(recipient.id) === user.id)
            ? { kind: "dm", recipient: resolveZulipDirectConversation(
                { ...message, sender_email: user.email, sender_id: user.id },
                { id: params.botUserId },
              ).recipient } : undefined;
        if (!conversation || !conversationsMatch(binding.conversation, conversation)) return;
        if (binding.terminal || binding.resolving || binding.expiresAt <= Date.now()) return;
        if (isAdded) {
          if (!poll.addedOptions.has(addedKey) && poll.addedOptions.size < MAX_ADDED_OPTIONS)
            poll.addedOptions.set(addedKey, (vote.option as string).trim());
          if (!poll.addedOptions.has(addedKey)) return;
        }
        return { ...message, sender_id: user.id, sender_email: user.email,
          sender_full_name: user.full_name,
          content: match ? buildControlToken(binding.nonce, Number(match[1])) : `${CONTROL_PREFIX}${binding.nonce}:a${addedKey}` };
      });
    } catch (error) {
      if (permanentVoteLookupFailure(error)) return;
      throw error;
    }
  }

  private updatePoll(binding: ZulipQuestionBinding, question: string): Promise<void> {
    const poll = binding.poll;
    if (!poll) return Promise.resolve();
    if (poll.editQueue) {
      poll.pendingHeading = question;
      return poll.editQueue;
    }
    const drain = async () => {
      let heading: string | undefined = question;
      while (heading !== undefined) {
        await this.sendPollEdit(binding, heading);
        heading = poll.pendingHeading;
        poll.pendingHeading = undefined;
      }
      poll.editQueue = undefined;
    };
    poll.editQueue = drain();
    return poll.editQueue;
  }

  private async sendPollEdit(binding: ZulipQuestionBinding, question: string): Promise<void> {
    if (!binding.poll) return;
    try {
      const body = new URLSearchParams({ message_id: binding.sourceMessageId, msg_type: "widget",
        content: JSON.stringify({ type: "question", question: pollLine(question) }) });
      const response = await boundedPollOperation(undefined, signal => binding.poll!.client.request<{ result: string; msg?: string }>("/submessage", { method: "POST", body, signal }));
      if (response.result !== "success") throw new Error(response.msg || "Poll question edit failed");
    } catch (error) {
      binding.poll.logWarn?.(`zulip: unable to edit poll question ${binding.sourceMessageId}: ${String(error)}`);
    }
  }

  private identityBindings(message: ZulipQuestionControlMessage): ZulipQuestionBinding[] {
    return [...this.bindings.values()].filter((binding) =>
      binding.accountId === message.accountId.trim() &&
      binding.authorizedSenderId === (binding.restored ? bindingHash(normalizeIdentity(message.senderId)) : normalizeIdentity(message.senderId)) &&
      conversationsMatch(binding.conversation, message.conversation),
    );
  }

  private coreCouldSelect(message: ZulipQuestionControlMessage): ZulipQuestionBinding | undefined {
    const text = (message.coreText ?? stripExpectedBotMention(message.text, message.expectedBotMention)).trim();
    const index = /^\d+$/u.test(text) ? Number(text) - 1 : -1;
    return this.identityBindings(message).find(binding =>
      !binding.coreFinalized &&
      ((index >= 0 && Boolean(binding.optionValues[index])) || binding.optionValues.some(value =>
        value.trim().toLowerCase() === (binding.restored ? bindingHash(text.toLowerCase()) : text.toLowerCase()))));
  }

  private fallbackBindings(message: ZulipQuestionControlMessage): ZulipQuestionBinding[] {
    return this.identityBindings(message).filter(binding => !binding.poll ||
      (!binding.poll.expired && (binding.terminal || binding.expiresAt > Date.now())));
  }

  private expireBinding(binding: ZulipQuestionBinding, editHeading = true): void {
    if (binding.terminal) return;
    if (binding.poll) binding.poll.expired = true;
    this.markTerminal(binding);
    if (editHeading) void this.updatePoll(binding, "Expired: reply in text to answer");
  }

  private failedSettlement(binding: ZulipQuestionBinding): void {
    if (binding.terminal) return;
    binding.resolving = false;
    if (binding.poll) {
      if (binding.expiresAt <= Date.now()) this.expireBinding(binding);
      else void this.updatePoll(binding, "Couldn't submit - tap again or reply in text");
    }
  }

  async intercept(params: {
    message: ZulipQuestionControlMessage;
    cfg: OpenClawConfig;
    gatewayUrl?: string;
    logDebug?: (message: string) => void;
    abortSignal?: AbortSignal;
    questionVote?: boolean;
  }): Promise<ZulipQuestionControlResult> {
    const parsed = parseControlToken(
      params.message.text,
      params.message.expectedBotMention,
    );
    if (!parsed.recognized) {
      const result = await this.interceptFallback(params);
      const heldBinding = !result.recognized ? this.coreCouldSelect(params.message) : undefined;
      if (heldBinding) {
        const now = Date.now();
        const suppressFeedback = heldBinding.lastHeldNoticeAt !== undefined && now - heldBinding.lastHeldNoticeAt < 60_000;
        if (!suppressFeedback) heldBinding.lastHeldNoticeAt = now;
        return { recognized: true, status: "rejected",
          suppressFeedback,
          feedback: "That reply could select a different question option. Please rephrase, pick by number, or tap the question controls." };
      }
      return result;
    }
    if (!parsed.nonce || (parsed.optionIndex === undefined && !parsed.addedKey)) {
      return { recognized: true, status: "rejected", feedback: "That question control is invalid." };
    }
    const binding = this.bindings.get(parsed.nonce);
    await binding?.durableReady;
    if (!binding || binding.terminal || binding.expiresAt <= Date.now()) {
      if (binding) {
        this.expireBinding(binding);
      }
      return { recognized: true, status: "stale", feedback: "That question is no longer active." };
    }
    if (binding.resolving) {
      return { recognized: true, status: "stale", feedback: "That question answer is already being submitted." };
    }
    if (
      binding.accountId !== params.message.accountId.trim() ||
      binding.authorizedSenderId !== (binding.restored ? bindingHash(normalizeIdentity(params.message.senderId)) : normalizeIdentity(params.message.senderId)) ||
      !conversationsMatch(binding.conversation, params.message.conversation)
    ) {
      return { recognized: true, status: "rejected", feedback: "That question control is not valid here." };
    }
    const poll = binding.poll;
    const optionValue = parsed.addedKey
      ? params.questionVote && poll?.customInput && poll.addedOptions.get(parsed.addedKey)
      : binding.optionValues[parsed.optionIndex!];
    if (!optionValue) {
      return { recognized: true, status: "rejected", feedback: "That question option is invalid." };
    }
    binding.resolving = true;
    try {
      const resolve = (signal?: AbortSignal) => questionGatewayRuntime.resolveOption({
        cfg: params.cfg,
        questionId: binding.questionId,
        ...(binding.restored ? { optionIndex: parsed.optionIndex! } : { optionValue }),
        authorize: async () => !signal?.aborted && !binding.terminal && (!binding.durable || await durableBindings.current(`question:${binding.accountId}:${binding.nonce}`, binding.durable)),
        senderId: params.message.senderId,
        gatewayUrl: params.gatewayUrl,
        clientDisplayName: `Zulip question (${params.message.senderId})`,
      });
      const result = await (binding.poll ? boundedPollOperation(params.abortSignal, resolve) : resolve());
      if (result.status === "already-terminal" || (result.status === "answered" && (binding.restored || result.optionValue === optionValue))) binding.coreFinalized = true;
      if (result.status === "already-terminal") {
        this.markTerminal(binding);
        void this.updatePoll(binding, "That question is no longer active.");
        return { recognized: true, status: "stale", feedback: "That question is no longer active." };
      }
      if (result.status !== "answered" || (!binding.restored && result.optionValue !== optionValue)) {
        this.markTerminal(binding);
        void this.updatePoll(binding, "That question answer was not accepted.");
        return { recognized: true, status: "rejected", feedback: "That question answer was not accepted." };
      }
      this.markTerminal(binding);
      void this.updatePoll(binding, pollAnswerHeading(optionValue, params.message.senderName || params.message.senderId));
      return { recognized: true, status: "answered", optionValue: result.optionValue };
    } catch (error) {
      if (poll && parsed.addedKey && isPermanentAddedAnswerRejection(error)) {
        binding.resolving = false;
        if (binding.expiresAt <= Date.now()) this.expireBinding(binding, false);
        poll.logWarn?.(`zulip: Gateway rejected an added answer for poll ${binding.sourceMessageId}`);
        return { recognized: true, status: "rejected", feedback: "That question answer was not accepted." };
      }
      this.failedSettlement(binding);
      params.logDebug?.(`zulip: ask_user option resolution failed: ${String(error)}`);
      if (binding.poll && params.questionVote) throw error;
      return { recognized: true, status: "rejected", feedback: "That question answer could not be submitted." };
    }
  }

  private async interceptFallback(params: {
    message: ZulipQuestionControlMessage;
    cfg: OpenClawConfig;
    gatewayUrl?: string;
    logDebug?: (message: string) => void;
    abortSignal?: AbortSignal;
  }): Promise<ZulipQuestionControlResult> {
    const selection = parseFallbackSelection({
      text: params.message.text,
      html: params.message.html,
      expectedBotMention: params.message.expectedBotMention,
    });
    if (!selection) {
      return { recognized: false };
    }

    const { activeMatches, terminalMatches } = this.fallbackMatches(params.message, selection);
    if (activeMatches.length > 1) {
      if (activeMatches.every(({ binding, resolution }) => binding.poll && resolution.kind === "match")) return { recognized: false };
      return {
        recognized: true,
        status: "rejected",
        feedback: "That question answer is ambiguous. Please use the question controls.",
      };
    }
    if (activeMatches.length === 0) {
      if (terminalMatches.length === 1) {
        this.markTerminal(terminalMatches[0]!.binding);
        return { recognized: true, status: "stale", feedback: "That question is no longer active." };
      }
      return { recognized: false };
    }

    const { binding, resolution } = activeMatches[0]!;
    if (resolution.kind === "ambiguous") {
      return resolution.allowText ? { recognized: false } : {
        recognized: true,
        status: "rejected",
        feedback: binding.poll?.customInput
          ? "That question answer is ambiguous. Use a numbered choice or rephrase your own answer."
          : "That question answer is ambiguous. Please use a numbered choice.",
      };
    }
    if (binding.resolving) {
      return {
        recognized: true,
        status: "stale",
        feedback: "That question answer is already being submitted.",
      };
    }
    if (resolution.kind !== "match") {
      return { recognized: true, status: "rejected", feedback: "That question option is invalid." };
    }
    const optionValue = resolution.optionValue;

    await binding.durableReady;
    if (binding.poll && (binding.poll.expired || (!binding.terminal && binding.expiresAt <= Date.now()))) {
      this.expireBinding(binding);
      return { recognized: false };
    }
    if (binding.poll && (binding.resolving || binding.terminal || binding.expiresAt <= Date.now())) {
      return { recognized: true, status: "stale", feedback: "That question is no longer active." };
    }
    binding.resolving = true;
    try {
      const resolve = (signal?: AbortSignal) => questionGatewayRuntime.resolveOption({
        cfg: params.cfg,
        questionId: binding.questionId,
        ...(binding.restored ? { optionIndex: binding.optionValues.indexOf(optionValue) } : { optionValue }),
        authorize: async () => !signal?.aborted && !binding.terminal && (!binding.durable || await durableBindings.current(`question:${binding.accountId}:${binding.nonce}`, binding.durable)),
        senderId: params.message.senderId,
        gatewayUrl: params.gatewayUrl,
        clientDisplayName: `Zulip question (${params.message.senderId})`,
      });
      const result = await (binding.poll ? boundedPollOperation(params.abortSignal, resolve) : resolve());
      if (result.status === "already-terminal" || (result.status === "answered" && (binding.restored || result.optionValue === optionValue))) binding.coreFinalized = true;
      if (result.status === "already-terminal") {
        this.markTerminal(binding);
        void this.updatePoll(binding, "That question is no longer active.");
        return { recognized: true, status: "stale", feedback: "That question is no longer active." };
      }
      if (result.status !== "answered" || (!binding.restored && result.optionValue !== optionValue)) {
        this.markTerminal(binding);
        void this.updatePoll(binding, "That question answer was not accepted.");
        return { recognized: true, status: "rejected", feedback: "That question answer was not accepted." };
      }
      this.markTerminal(binding);
      void this.updatePoll(binding, pollAnswerHeading(optionValue, params.message.senderName || params.message.senderId));
      return { recognized: true, status: "answered", optionValue: result.optionValue };
    } catch (error) {
      this.failedSettlement(binding);
      params.logDebug?.(`zulip: ask_user fallback resolution failed: ${String(error)}`);
      return { recognized: true, status: "rejected", feedback: "That question answer could not be submitted." };
    }
  }

  private fallbackMatches(message: ZulipQuestionControlMessage, selection: FallbackSelection) {
    const now = Date.now();
    const matches = this.fallbackBindings(message)
      .map(binding => ({ binding, resolution: resolveFallbackOption(binding, selection) }));
    const active = matches.filter(({ binding }) => !binding.terminal && binding.expiresAt > now);
    return {
      activeMatches: active.filter(({ resolution }) => resolution.kind !== "none" && !(resolution.kind === "ambiguous" && resolution.allowText)),
      terminalMatches: active.some(({ resolution }) => resolution.kind !== "none") ? [] : matches.filter(
        ({ binding, resolution }) => (binding.terminal || binding.expiresAt <= now) && resolution.kind === "match",
      ),
    };
  }

  clear(): void {
    for (const binding of [...this.bindings.values()]) {
      this.deleteBinding(binding);
    }
  }

  private pruneForRegistration(): void {
    const now = Date.now();
    for (const binding of [...this.bindings.values()]) {
      if (binding.expiresAt <= now && !binding.resolving) {
        this.deleteBinding(binding);
      }
    }
    while (this.bindings.size >= this.maxBindings) {
      const oldestTerminal = [...this.bindings.values()].find((binding) => binding.terminal);
      if (!oldestTerminal) {
        return;
      }
      this.deleteBinding(oldestTerminal);
    }
  }

  private deleteBinding(binding: ZulipQuestionBinding): void {
    if (binding.poll) {
      binding.terminal = true;
      binding.poll.addedOptions.clear();
    }
    if (binding.cleanupTimer) {
      clearTimeout(binding.cleanupTimer);
      binding.cleanupTimer = undefined;
    }
    if (this.bindings.get(binding.nonce) === binding) {
      this.bindings.delete(binding.nonce);
    }
  }

  private markTerminal(binding: ZulipQuestionBinding): void {
    if (binding.terminal) {
      return;
    }
    binding.terminal = true;
    binding.resolving = false;
    binding.poll?.addedOptions.clear();
    binding.expiresAt = Date.now() + TERMINAL_TTL_MS;
    if (binding.cleanupTimer) {
      clearTimeout(binding.cleanupTimer);
      binding.cleanupTimer = undefined;
    }
    if (this.bindings.get(binding.nonce) !== binding) {
      return;
    }
    binding.cleanupTimer = setTimeout(() => {
      this.deleteBinding(binding);
    }, TERMINAL_TTL_MS);
    binding.cleanupTimer.unref?.();
  }
}

export const zulipQuestionZformStore = new ZulipQuestionZformStore();

export type { ZulipQuestionConversation };
