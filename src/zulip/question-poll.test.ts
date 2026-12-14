import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdir } from "node:fs/promises";
import type { MessagePresentation } from "../sdk.js";
import { createZulipClient, type ZulipEvent, type ZulipMessage } from "./client.js";
import { durableBindings } from "./durable-bindings.js";
import { ZulipQuestionZformStore } from "./question-zform.js";

const gateway = vi.hoisted(() => ({ resolveOption: vi.fn(), registerChannelDelivery: vi.fn() }));
vi.mock("openclaw/plugin-sdk/question-gateway-runtime", () => ({ questionGatewayRuntime: {
  ...gateway, readAskUserQuestionId: (payload: any) => payload.channelData?.askUser?.questionId,
} }));

const questionId = "ask_0123456789abcdef0123456789abcdef";
const values = ["Staging", "Production"];
const conversation = { kind: "stream" as const, stream: "4", topic: "deploys" };
const payload = (labels = values, optionValues = values, id = questionId) => ({ channelData: { askUser: { questionId: id, optionValues } },
  presentation: { title: "Where\n now?", blocks: [{ type: "buttons" as const,
    buttons: [1, 0].map(index => ({ label: labels[index],
      action: { type: "question" as const, questionId: id, optionValue: optionValues[index] } })),
  }] as MessagePresentation["blocks"] } });

let store: ZulipQuestionZformStore;
let target: ZulipMessage;
let identity: { user_id: number; email: string; full_name: string; is_bot?: boolean; is_active?: boolean };
let edits: Array<{ type: string; question: string }>;
let editFailure: boolean;
let log: ReturnType<typeof vi.fn>;
let fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>;
let client: ReturnType<typeof createZulipClient>;

beforeEach(() => {
  vi.clearAllMocks();
  store = new ZulipQuestionZformStore();
  target = { id: "9001", sender_id: "999", type: "stream", stream_id: "4", subject: "deploys" };
  identity = { user_id: 8, email: "alice@example.test", full_name: "Alice" };
  edits = [];
  editFailure = false;
  log = vi.fn();
  fetchImpl = vi.fn(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/v1/users/8" || path === "/api/v1/users/9") return Response.json({ result: "success", user: identity });
    if (path === "/api/v1/messages/9001") return Response.json({ result: "success", message: target });
    if (path === "/api/v1/submessage") {
      const body = new URLSearchParams(init?.body as URLSearchParams);
      expect(init?.method).toBe("POST");
      expect(body.get("message_id")).toBe("9001");
      expect(body.get("msg_type")).toBe("widget");
      edits.push(JSON.parse(body.get("content")!));
      return Response.json(editFailure ? { result: "error", msg: "Not author" } : { result: "success" });
    }
    throw new Error(`Unexpected request ${path}`);
  });
  client = createZulipClient({ baseUrl: "https://zulip.example.test", email: "bot@example.test", apiKey: "test", fetchImpl });
  gateway.resolveOption.mockImplementation(async (request) => {
    expect(await request.authorize()).toBe(true);
    return { status: "answered", questionId, optionValue: request.optionValue };
  });
});
afterEach(() => { store.clear(); vi.useRealTimers(); vi.restoreAllMocks(); });

function allowCustomInput(input: ReturnType<typeof payload>) {
  const block = input.presentation.blocks.find(block => block.type === "buttons")!;
  block.buttons.push({ label: "Other…", action: { type: "question", questionId: input.channelData.askUser.questionId, intent: "custom-input" } });
  return input;
}

function register(input = allowCustomInput(payload()), sourceMessageId = "9001") {
  const preparation = store.prepare(input, "poll")!;
  expect(store.register({ preparation, accountId: "default", conversation, authorizedSenderId: "alice@example.test",
    sourceMessageId, sourceText: preparation.pollContent!, client, logWarn: log })).toBe(true);
  return preparation;
}
const event = (overrides: Partial<ZulipEvent> = {}): ZulipEvent => ({ id: 1, type: "submessage", msg_type: "widget",
  message_id: 9001, sender_id: 8, content: JSON.stringify({ type: "vote", key: "canned,1", vote: 1 }), ...overrides });
async function answer(vote = event(), accountId = "default") {
  const message = await store.readVote({ event: vote, accountId, client, botUserId: "999" });
  if (!message) return;
  return store.intercept({ cfg: {}, questionVote: true, message: { accountId, conversation, senderId: message.sender_email!,
    senderName: message.sender_full_name!, text: message.content! } });
}

describe("native poll question bindings", () => {
  it.each(["control", "typed"])("holds a core choice after a mismatched answered %s settlement", async path => {
    const preparation = register();
    gateway.resolveOption.mockResolvedValueOnce({ status: "answered", questionId, optionValue: "wrong" });
    const base = { accountId: "default", conversation, senderId: identity.email };
    expect(await store.intercept({ cfg: {}, message: { ...base, text: path === "control" ? `ocq1:${preparation.nonce}:0` : "Staging" } })).toMatchObject({ status: "rejected" });
    const dist = new URL("../../node_modules/openclaw/dist/", import.meta.url);
    const bundle = (await readdir(dist)).find(name => /^gateway-question-[A-Za-z0-9_-]+\.mjs$/u.test(name) && !name.includes("dispatch"))!;
    const core = await import(/* @vite-ignore */ new URL(bundle, dist).href);
    expect(core.c([{ id: "q", options: values.map(label => ({ label })), isOther: true }], "Staging"))
      .toEqual({ answers: { q: { answers: ["Staging"] } } });
    const message = { ...base, text: "Staging", html: '<ol start="10"><li>Staging</li></ol>' };
    expect(store.recognizes(message)).toBe(true);
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({ status: "rejected", feedback: expect.stringMatching(/rephrase/iu) });
    await gateway.registerChannelDelivery.mock.calls[0][0].finalize("Answered");
    expect(store.recognizes(message)).toBe(false);
  });

  it("holds a core choice across expiry while resolution is pending and reschedules expiry", async () => {
    vi.useFakeTimers();
    register();
    let finish!: () => void;
    gateway.resolveOption.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ status: "denied" }); }));
    const pending = answer();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    const dist = new URL("../../node_modules/openclaw/dist/", import.meta.url);
    const bundle = (await readdir(dist)).find(name => /^gateway-question-[A-Za-z0-9_-]+\.mjs$/u.test(name) && !name.includes("dispatch"))!;
    const core = await import(/* @vite-ignore */ new URL(bundle, dist).href);
    expect(core.c([{ id: "q", options: values.map(label => ({ label })), isOther: true }], "2"))
      .toEqual({ answers: { q: { answers: ["Production"] } } });
    const message = { accountId: "default", conversation, senderId: identity.email, text: "2" };
    expect(store.recognizes(message)).toBe(true);
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({ status: "rejected" });
    const timersBefore = vi.getTimerCount();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(timersBefore);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(timersBefore);
    finish();
    await pending;
  });
  it.each(["multiple", "ordered", "expired", "terminal-zform", "expired-ordered", "expired-disagreement"])("holds unsafe core-parser pass-through: %s", async mode => {
    const input = payload();
    if (mode === "terminal-zform") {
      const preparation = store.prepare(input, "zform")!;
      store.register({ preparation, accountId: "default", conversation, authorizedSenderId: identity.email,
        sourceMessageId: "9002", sourceText: "Question", client });
      // Core can still own the pending question after a refused channel answer.
      gateway.resolveOption.mockResolvedValueOnce({ status: "denied" });
      await store.intercept({ cfg: {}, message: { accountId: "default", conversation, senderId: identity.email,
        text: `ocq1:${preparation.nonce}:0` } });
      register(payload(["Staging", "Staging"], ["One", "Two"], "ask_1123456789abcdef0123456789abcdef"));
    } else {
      if (mode.startsWith("expired")) vi.useFakeTimers();
      register(input);
      if (mode.startsWith("expired")) {
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      }
      if (mode === "multiple") register(payload(values, values, "ask_1123456789abcdef0123456789abcdef"), "9002");
    }
    const text = mode === "multiple" || mode === "expired" ? "2" : "Staging";
    const message = { accountId: "default", conversation, senderId: identity.email, text,
      ...(mode.includes("ordered") || mode === "expired-disagreement"
        ? { html: `<ol start="${mode === "expired-disagreement" ? 2 : 10}"><li>Staging</li></ol>` } : {}) };
    const dist = new URL("../../node_modules/openclaw/dist/", import.meta.url);
    const bundle = (await readdir(dist)).find(name => /^gateway-question-[A-Za-z0-9_-]+\.mjs$/u.test(name) && !name.includes("dispatch"))!;
    const core = await import(/* @vite-ignore */ new URL(bundle, dist).href);
    expect(core.c([{ id: "q", options: values.map(label => ({ label })), isOther: true }], text))
      .toEqual({ answers: { q: { answers: [text === "2" ? "Production" : "Staging"] } } });
    gateway.resolveOption.mockClear();
    expect(store.recognizes(message)).toBe(true);
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({ recognized: true, feedback: expect.stringMatching(/rephrase|number|tap/iu) });
    expect(gateway.resolveOption).not.toHaveBeenCalled();
  });

  it.each([" Staging", "Staging "])("holds a whitespace-padded canonical choice accepted by the real SDK: %j", async label => {
    vi.useFakeTimers();
    register(payload([label, "Production"], [label, "Production"]));
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    const dist = new URL("../../node_modules/openclaw/dist/", import.meta.url);
    const bundles = await readdir(dist);
    const parserBundle = bundles.find(name => /^gateway-question-[A-Za-z0-9_-]+\.mjs$/u.test(name) && !name.includes("dispatch"))!;
    const managerBundle = bundles.find(name => /^question-manager-[A-Za-z0-9_-]+\.mjs$/u.test(name))!;
    const core = await import(/* @vite-ignore */ new URL(parserBundle, dist).href);
    const { t: QuestionManager } = await import(/* @vite-ignore */ new URL(managerBundle, dist).href);
    const options = [label, "Production"].map(label => ({ label }));
    const parsed = core.c([{ id: "q", options, isOther: true }], "  Staging  ");
    expect(parsed).toEqual({ answers: { q: { answers: ["Staging"] } } });
    const manager = new QuestionManager();
    try {
      manager.request({ id: questionId, questions: [{ questionId: "q", options, isOther: true }], timeoutMs: 60_000 });
      expect(manager.resolve(questionId, { answers: { q: parsed.answers.q.answers } })).toEqual({
        status: "answered", answers: { answers: { q: [label] } },
      });
    } finally { manager.close(); await manager.drain(); }
    const message = { accountId: "default", conversation, senderId: identity.email, text: "  Staging  " };
    expect(store.recognizes(message)).toBe(true);
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({
      status: "rejected", feedback: expect.stringMatching(/rephrase/iu),
    });
    expect(gateway.resolveOption).not.toHaveBeenCalled();
  });

  it.each(["local expiry", "refused settlement"])("releases a locally closed binding only after core finalizes: %s", async reason => {
    vi.useFakeTimers();
    const preparation = register();
    if (reason === "local expiry") await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    else {
      gateway.resolveOption.mockResolvedValueOnce({ status: "denied" });
      await store.intercept({ cfg: {}, message: { accountId: "default", conversation, senderId: identity.email,
        text: `ocq1:${preparation.nonce}:0` } });
    }
    const message = { accountId: "default", conversation, senderId: identity.email, text: "Staging",
      html: '<ol start="10"><li>Staging</li></ol>' };
    expect(store.recognizes(message)).toBe(true);
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({ status: "rejected" });
    await gateway.registerChannelDelivery.mock.calls[0][0].finalize("Answered");
    expect(store.recognizes(message)).toBe(false);
    expect(await store.intercept({ cfg: {}, message })).toEqual({ recognized: false });
  });

  it("ends a locally expired binding's hold when terminal retention prunes it", async () => {
    vi.useFakeTimers();
    register();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    const message = { accountId: "default", conversation, senderId: identity.email, text: "2" };
    expect(store.recognizes(message)).toBe(true);
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({ status: "rejected" });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 - 1);
    expect(store.recognizes(message)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.recognizes(message)).toBe(false);
    expect(await store.intercept({ cfg: {}, message })).toEqual({ recognized: false });
    expect(gateway.resolveOption).not.toHaveBeenCalled();
  });

  it.each(["2", "Staging", "10 minutes", "- Staging\n- Production"])("passes all text without bindings: %s", async text => {
    const message = { accountId: "default", conversation, senderId: identity.email, text };
    expect(store.recognizes(message)).toBe(false);
    expect(await store.intercept({ cfg: {}, message })).toEqual({ recognized: false });
    expect(gateway.resolveOption).not.toHaveBeenCalled();
  });

  it.each(["10 minutes", "I prefer somewhere else", "Staging\nProduction"])("passes ordinary text that core cannot turn into a declared choice: %s", async text => {
    register();
    const dist = new URL("../../node_modules/openclaw/dist/", import.meta.url);
    const bundle = (await readdir(dist)).find(name => /^gateway-question-[A-Za-z0-9_-]+\.mjs$/u.test(name) && !name.includes("dispatch"))!;
    const core = await import(/* @vite-ignore */ new URL(bundle, dist).href);
    expect(core.c([{ id: "q", options: values.map(label => ({ label })), isOther: true }], text))
      .toEqual({ answers: { q: { answers: [text] } } });
    const message = { accountId: "default", conversation, senderId: identity.email, text,
      ...(text.includes("\n") ? { html: "<ul><li>Staging</li><li>Production</li></ul>" } : {}) };
    expect(store.recognizes(message)).toBe(false);
    expect(await store.intercept({ cfg: {}, message })).toEqual({ recognized: false });
    expect(gateway.resolveOption).not.toHaveBeenCalled();
  });

  it.each([false, true])("hints at custom replies only when permitted: %s", customInput => {
    const input = payload();
    if (customInput) allowCustomInput(input);
    expect(store.prepare(input, "poll")!.pollContent!.split("\n")[0]).toBe(
      `/poll Where now?${customInput ? " (tap one, or reply with your own answer)" : ""}`);
  });

  it.each([471, 472, 600])("keeps the custom hint only when the complete heading fits: %s", length => {
    const input = allowCustomInput(payload());
    input.presentation.title = "x".repeat(length);
    const heading = store.prepare(input, "poll")!.pollContent!.split("\n")[0]!.slice(6);
    const hint = " (tap one, or reply with your own answer)";
    expect(heading).toBe(length + hint.length <= 512 ? `${input.presentation.title}${hint}` :
      length > 512 ? `${"x".repeat(511)}…` : input.presentation.title);
    expect(heading.length).toBeLessThanOrEqual(512);
  });

  it.each(["Answered", "Answered: BBQ by Alice"])("preserves the SDK terminal status without inventing answer details: %s", async status => {
    register();
    await gateway.registerChannelDelivery.mock.calls[0][0].finalize(status);
    await vi.waitFor(() => expect(edits).toEqual([{ type: "question", question: status }]));
  });

  it.each(["Staging", "1", "Staging: quick and cheap", "(1) Staging: quick and cheap"])("shows option descriptions while resolving canonical typed reply %s", async text => {
    const input = payload();
    input.presentation.blocks.unshift({ type: "text", text: "- Staging: quick and cheap\n- Production\n\nReply with the number or option text." });
    const preparation = store.prepare(input, "poll")!;
    expect(preparation.pollContent!.split("\n").slice(1)).toEqual(["(1) Staging: quick and cheap", "(2) Production"]);
    store.register({ preparation, accountId: "default", conversation, authorizedSenderId: identity.email,
      sourceMessageId: "9001", sourceText: preparation.pollContent!, client });
    expect(await store.intercept({ cfg: {}, message: { accountId: "default", conversation, senderId: identity.email, text } }))
      .toMatchObject({ status: "answered", optionValue: "Staging" });
    expect(gateway.resolveOption).toHaveBeenCalledWith(expect.objectContaining({ optionValue: "Staging" }));
  });

  const added = (option = "BBQ", sender_id = 8, idx = 1) => event({ sender_id, content: JSON.stringify({ type: "new_option", idx, option }) });
  const addedVote = (sender_id = 8, key = "8,1") => event({ sender_id, content: JSON.stringify({ type: "vote", key, vote: 1 }) });
  const record = (option = "BBQ", idx = 1) => store.readVote({ event: added(option, 8, idx), accountId: "default", client, botUserId: "999" });

  it.each([false, true])("disambiguates cross-form collisions with Other=%s", async customInput => {
    const options = ["Staging", "Staging: quick"];
    const input = payload(options, options);
    if (customInput) allowCustomInput(input);
    input.presentation.blocks.unshift({ type: "text", text: "- Staging: quick\n- Staging: quick\n\nReply with the number or option text." });
    register(input);
    const reply = (text: string) => store.intercept({ cfg: {}, message: { accountId: "default", conversation, senderId: identity.email, text } });
    expect(await reply("sTaGiNg: QuIcK")).toMatchObject({ status: "rejected" });
    expect(gateway.resolveOption).not.toHaveBeenCalled();
    expect(await reply("(1) Staging: quick")).toMatchObject({ status: "answered", optionValue: "Staging" });
  });

  it.each([false, true])("routes display-only ambiguity as ordinary text with Other=%s", async customInput => {
    const input = payload(["Same", "Same"]);
    register(customInput ? allowCustomInput(input) : input);
    const message = { accountId: "default", conversation, senderId: identity.email, text: "Same" };
    expect(store.recognizes(message)).toBe(false);
    expect(await store.intercept({ cfg: {}, message })).toEqual({ recognized: false });
    expect(gateway.resolveOption).not.toHaveBeenCalled();
  });

  it.each([false, true])("does not let an older answered poll swallow active display ambiguity with Other=%s", async customInput => {
    register(payload(["Same", "Production"], values, "ask_1123456789abcdef0123456789abcdef"), "9002");
    const message = { accountId: "default", conversation, senderId: identity.email, text: "Same" };
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({ status: "answered" });
    const input = payload(["Same", "Same"]);
    register(customInput ? allowCustomInput(input) : input);
    expect(await store.intercept({ cfg: {}, message })).toEqual({ recognized: false });
    expect(store.recognizes(message)).toBe(false);
    expect(gateway.resolveOption).toHaveBeenCalledOnce();
    expect(await store.intercept({ cfg: {}, message: { ...message, text: "(2) Same" } })).toMatchObject({ status: "answered", optionValue: "Production" });
  });

  it("releases core-finalized canonical ambiguity", async () => {
    register(payload(["Staging", "Staging"]));
    const message = { accountId: "default", conversation, senderId: identity.email, text: "1" };
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({ status: "answered" });
    const ambiguous = { ...message, text: "Staging" };
    expect(await store.intercept({ cfg: {}, message: ambiguous })).toEqual({ recognized: false });
    expect(store.recognizes(ambiguous)).toBe(false);
    expect(gateway.resolveOption).toHaveBeenCalledOnce();
  });

  it.each([
    { text: "2 weeks", labels: ["2 weeks", "weeks"], options: ["2 weeks", "weeks"] },
    { text: "10 minutes", labels: ["10 minutes", "Later"], options: ["Soon", "Later"] },
    { text: "(2) Later", labels: ["(2) Later", "Later"], options: ["(2) Later", "Later"] },
  ])("prefers a whole poll label or display match for $text", async ({ text, labels, options }) => {
    register(payload(labels, options));
    const message = { accountId: "default", conversation, senderId: identity.email, text };
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({ status: "answered", optionValue: options[0] });
    expect(gateway.resolveOption).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ optionValue: options[0] }));
  });

  it.each([
    { text: "(2) something unrelated" },
    { text: "10 minutes" },
    { text: "5" },
    { text: "3" },
    { text: "(2) Staging" },
    { text: "something unrelated", html: '<ol start="10"><li>something unrelated</li></ol>' },
  ])("passes unmatched numbered poll replies through: $text ($html)", async selection => {
    register();
    const message = { accountId: "default", conversation, senderId: identity.email, ...selection };
    expect(await store.intercept({ cfg: {}, message })).toEqual({ recognized: false });
    expect(store.recognizes(message)).toBe(false);
    expect(gateway.resolveOption).not.toHaveBeenCalled();
  });

  it("protects a mismatched ordered-list reply when core would see a canonical label", async () => {
    register();
    const message = { accountId: "default", conversation, senderId: identity.email, text: "Staging",
      html: '<ol start="2"><li>Staging</li></ol>' };
    expect(store.recognizes(message)).toBe(true);
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({ status: "rejected" });
    expect(gateway.resolveOption).not.toHaveBeenCalled();
  });

  it.each([false, true])("settles the sole matching poll despite a display collision on another with Other=%s", async customInput => {
    const firstQuestionId = "ask_1123456789abcdef0123456789abcdef";
    const input = payload(["Same", "Same"], values, firstQuestionId);
    register(customInput ? allowCustomInput(input) : input, "9002");
    register(payload(["Same", "Production"]));
    const message = { accountId: "default", conversation, senderId: identity.email, text: "Same" };
    expect(store.recognizes(message)).toBe(true);
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({ status: "answered", optionValue: "Staging" });
    expect(gateway.resolveOption).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ questionId, optionValue: "Staging" }));
  });

  it("holds a number when it would select options on two open polls", async () => {
    register(payload(values, values, "ask_1123456789abcdef0123456789abcdef"), "9002");
    register();
    const message = { accountId: "default", conversation, senderId: identity.email, text: "2" };
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({ status: "rejected" });
    expect(store.recognizes(message)).toBe(true);
    expect(gateway.resolveOption).not.toHaveBeenCalled();
  });

  it("requires the displayed prefix to disambiguate identical presentation labels", async () => {
    const preparation = store.prepare(payload(["Same", "Same"]), "poll")!;
    store.register({ preparation, accountId: "default", conversation, authorizedSenderId: identity.email,
      sourceMessageId: "9001", sourceText: preparation.pollContent!, client });
    const message = { accountId: "default", conversation, senderId: identity.email };
    expect(await store.intercept({ cfg: {}, message: { ...message, text: "(2) Same" } })).toMatchObject({ optionValue: "Production" });
  });

  it("falls back to labels for a malformed options block", async () => {
    const input = payload();
    input.presentation.blocks.unshift({ type: "text", text: "- Staging: quick\n- Unexpected: bad\n\nReply with the number or option text." });
    const preparation = store.prepare(input, "poll")!;
    expect(preparation.pollContent!.split("\n").slice(1)).toEqual(["(1) Staging", "(2) Production"]);
    store.register({ preparation, accountId: "default", conversation, authorizedSenderId: identity.email,
      sourceMessageId: "9001", sourceText: preparation.pollContent!, client });
    expect(await store.intercept({ cfg: {}, message: { accountId: "default", conversation, senderId: identity.email, text: "Production" } }))
      .toMatchObject({ status: "answered", optionValue: "Production" });
  });

  it("settles an authorized add immediately as trimmed free text", async () => {
    register();
    expect(await answer(added("  BBQ  "))).toMatchObject({ status: "answered", optionValue: "BBQ" });
    expect(gateway.resolveOption).toHaveBeenCalledWith(expect.objectContaining({ optionValue: "BBQ", senderId: identity.email }));
    await vi.waitFor(() => expect(edits[0]?.question).toBe("Answered: BBQ by Alice"));
  });

  it("neutralises native poll answer headings and redacts credentials at the outbound boundary", async () => {
    const secret = "poll-credential-123456";
    client = createZulipClient({ baseUrl: "https://zulip.example.test", email: "bot@example.test", apiKey: secret, fetchImpl });
    identity.full_name = "@_**topic**";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    register();
    expect(await answer(added(`${secret} @**all**`))).toMatchObject({ status: "answered", optionValue: `${secret} @**all**` });
    await vi.waitFor(() => expect(edits).toEqual([{ type: "question", question: "Answered: [redacted] @\u200b**all** by @\u200b_**topic**" }]));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("settles once when an add and its vote arrive back to back", async () => {
    register();
    const results = await Promise.all([answer(added()), answer(addedVote())]);
    expect(results[0]).toMatchObject({ status: "answered", optionValue: "BBQ" });
    await answer(addedVote());
    expect(gateway.resolveOption).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ optionValue: "BBQ" }));
    expect(edits).toEqual([{ type: "question", question: "Answered: BBQ by Alice" }]);
  });

  it("uses the added text and envelope identity, not forged vote or sender fields", async () => {
    register();
    expect(await answer(event({ content: JSON.stringify({ type: "new_option", idx: 1, option: "BBQ",
      key: "canned,1", sender_id: 9, sender_email: "mallory@example.test" }) })))
      .toMatchObject({ status: "answered", optionValue: "BBQ" });
    expect(gateway.resolveOption).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ optionValue: "BBQ", senderId: identity.email }));
  });

  it("keeps the vote fallback when an add was read but not settled", async () => {
    register();
    await record();
    expect(gateway.resolveOption).not.toHaveBeenCalled();
    expect(await answer(addedVote())).toMatchObject({ status: "answered", optionValue: "BBQ" });
  });

  it("ignores an add on a question without custom input", async () => {
    register(payload());
    await answer(added());
    await answer(addedVote());
    expect(gateway.resolveOption).not.toHaveBeenCalled();
    expect(await answer()).toMatchObject({ status: "answered" });
  });

  it("ignores someone else's added option even when the authorized user votes", async () => {
    register();
    Object.assign(identity, { user_id: 9, email: "mallory@example.test" });
    await answer(added("BBQ", 9));
    Object.assign(identity, { user_id: 8, email: "alice@example.test" });
    await answer(addedVote(8, "9,1"));
    expect(gateway.resolveOption).not.toHaveBeenCalled();
    expect(await answer()).toMatchObject({ status: "answered" });
  });

  it("ignores a non-authorized vote on the authorized user's added option", async () => {
    register();
    await record();
    Object.assign(identity, { user_id: 9, email: "mallory@example.test" });
    await answer(addedVote(9));
    expect(gateway.resolveOption).not.toHaveBeenCalled();
    Object.assign(identity, { user_id: 8, email: "alice@example.test" });
    expect(await answer(addedVote())).toMatchObject({ status: "answered" });
  });

  it("does not settle an unvote", async () => {
    register();
    await record();
    await answer(event({ content: JSON.stringify({ type: "vote", key: "8,1", vote: 0 }) }));
    expect(gateway.resolveOption).not.toHaveBeenCalled();
    expect(edits).toEqual([]);
    expect(await answer(addedVote())).toMatchObject({ status: "answered" });
  });

  it.each(["canned", "typed"])("first added answer wins a race against %s", async kind => {
    register();
    let release!: () => void;
    gateway.resolveOption.mockImplementationOnce(async request => {
      await new Promise<void>(resolve => { release = resolve; });
      return { status: "answered", optionValue: request.optionValue };
    });
    const pending = answer(added());
    await vi.waitFor(() => expect(gateway.resolveOption).toHaveBeenCalledTimes(1));
    if (kind === "canned") await answer();
    else await store.intercept({ cfg: {}, message: { accountId: "default", conversation, senderId: identity.email, text: "Production" } });
    release();
    expect(await pending).toMatchObject({ status: "answered", optionValue: "BBQ" });
    expect(gateway.resolveOption).toHaveBeenCalledTimes(1);
    await answer(addedVote());
    expect(gateway.resolveOption).toHaveBeenCalledTimes(1);
  });

  it.each(["expired", "terminal"])("ignores adds and their votes on an %s poll", async state => {
    vi.useFakeTimers();
    register();
    if (state === "expired") await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    else await gateway.registerChannelDelivery.mock.calls[0][0].finalize("Cancelled");
    await answer(added());
    await answer(addedVote());
    expect(gateway.resolveOption).not.toHaveBeenCalled();
  });

  it.each(["canned", "typed"])("an in-flight %s answer wins against an add", async kind => {
    register();
    let release!: () => void;
    gateway.resolveOption.mockImplementationOnce(async request => {
      await new Promise<void>(resolve => { release = resolve; });
      return { status: "answered", optionValue: request.optionValue };
    });
    const pending = kind === "canned" ? answer() : store.intercept({ cfg: {}, message: {
      accountId: "default", conversation, senderId: identity.email, text: "Production" } });
    await vi.waitFor(() => expect(gateway.resolveOption).toHaveBeenCalledTimes(1));
    await answer(added());
    release();
    expect(await pending).toMatchObject({ status: "answered", optionValue: "Production" });
    await answer(addedVote());
    expect(gateway.resolveOption).toHaveBeenCalledTimes(1);
  });

  it.each(["account", "realm", "conversation", "source author"])("does not track an added option from a mismatched %s", async mismatch => {
    register();
    if (mismatch === "conversation") target.subject = "elsewhere";
    if (mismatch === "source author") target.sender_id = "555";
    await store.readVote({ event: added(), accountId: mismatch === "account" ? "other" : "default",
      client: mismatch === "realm" ? { ...client, baseUrl: "https://elsewhere.test" } : client, botUserId: "999" });
    target.subject = "deploys";
    target.sender_id = "999";
    await answer(addedVote());
    expect(gateway.resolveOption).not.toHaveBeenCalled();
    expect(await answer(added())).toMatchObject({ status: "answered", optionValue: "BBQ" });
  });

  it("preserves trimmed answer text and bounds the literal added-answer heading", async () => {
    register();
    const text = `**BBQ**\n[link](https://example.test) ${"x".repeat(1000)}`;
    expect(await answer(added(`  ${text}  `))).toMatchObject({ optionValue: text });
    await vi.waitFor(() => expect(edits).toHaveLength(1));
    expect(edits[0].question.length).toBeLessThanOrEqual(512);
    expect(edits[0].question).toMatch(/^Answered: \*\*BBQ\*\* \[link\]\(https:\/\/example\.\[redacted\]\)/u);
    expect(edits[0].question).not.toContain("\n");
  });

  it.each(["vote", "typed"])("preserves a canned heading after a %s answer", async via => {
    const options = ["Staging", "Release_#1*"];
    register(payload(options, options));
    if (via === "vote") await answer();
    else await store.intercept({ cfg: {}, message: { accountId: "default", conversation,
      senderId: identity.email, senderName: "Alice", text: "2" } });
    await vi.waitFor(() => expect(edits[0]?.question).toBe("Answered: Release_#1* by Alice"));
  });

  it.each(["added", "canned", "typed", "expiry", "external answer", "external expiry", "cancel", "already terminal", "denied", "clear"])(
    "releases recorded text on %s", async transition => {
      vi.useFakeTimers();
      const { nonce } = register();
      await record();
      // Terminal votes are already inert on the public API; inspect the retained map itself.
      const entries = store["bindings"].get(nonce)!.poll!.addedOptions;
      expect(entries.size).toBe(1);
      if (transition === "added") await answer(addedVote());
      else if (transition === "expiry") await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      else if (transition === "typed") await store.intercept({ cfg: {}, message: { accountId: "default", conversation, senderId: identity.email, text: "2" } });
      else if (transition === "clear") store.clear();
      else if (transition === "already terminal" || transition === "denied") {
        gateway.resolveOption.mockResolvedValueOnce({ status: transition === "denied" ? "denied" : "already-terminal" });
        await answer();
      } else if (transition === "canned") await answer();
      else await gateway.registerChannelDelivery.mock.calls[0][0].finalize(
        transition === "external answer" ? "Answered" : transition === "external expiry" ? "Timed out" : "Cancelled");
      expect(entries.size).toBe(0);
    },
  );

  it("retains the first text for a duplicate added key below the cap", async () => {
    register();
    await record("Original");
    await record("Replacement");
    expect(await answer(addedVote())).toMatchObject({ optionValue: "Original" });
  });

  it("bounds added-option count and rejects overlong text without truncating answers", async () => {
    register();
    await answer(added("x".repeat(4097)));
    await answer(addedVote());
    expect(gateway.resolveOption).not.toHaveBeenCalled();
    for (let idx = 0; idx < 65; idx++) await record(`Choice ${idx}`, idx);
    await answer(addedVote(8, "8,64"));
    expect(gateway.resolveOption).not.toHaveBeenCalled();
    expect(await answer(addedVote(8, "8,63"))).toMatchObject({ optionValue: "Choice 63" });
  });

  it("normalizes description splitlines before assigning canned indices", async () => {
    const input = payload();
    const delimiters = "\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029";
    input.presentation.blocks.unshift({ type: "text", text: `- Staging: quick${delimiters}and cheap\n- Production\n\nReply with the number or option text.` });
    const preparation = store.prepare(input, "poll")!;
    const lines = preparation.pollContent!.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u);
    expect(lines.slice(1)).toEqual(["(1) Staging: quick and cheap", "(2) Production"]);
    store.register({ preparation, accountId: "default", conversation, authorizedSenderId: identity.email,
      sourceMessageId: "9001", sourceText: preparation.pollContent!, client });
    expect(await answer()).toMatchObject({ status: "answered", optionValue: "Production" });
  });

  it("caps normalized poll option text with an ellipsis", () => {
    const input = payload();
    input.presentation.blocks.unshift({ type: "text", text: `- Staging: ${"x".repeat(600)}\n- Production\n\nReply with the number or option text.` });
    const line = store.prepare(input, "poll")!.pollContent!.split("\n")[1];
    expect(line).toBe(`(1) Staging: ${"x".repeat(502)}…`);
  });

  it("preserves canned indices at Zulip 13.4's Python splitlines wire boundary", async () => {
    const delimiters = "\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029";
    const input = payload([`First${delimiters}choice`, "Second"]);
    input.presentation.title = `Heading${delimiters}here`;
    const preparation = store.prepare(input, "poll")!;
    // zerver/lib/widget.py: splitlines(), then strip initial option list markers.
    const lines = preparation.pollContent!.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u);
    const options = lines.slice(1).map(line => line.replace(/^[-*]\s*/u, "").trim()).filter(Boolean);
    expect(lines[0]).toBe("/poll Heading here");
    expect(options).toEqual(["(1) First choice", "(2) Second"]);
    store.register({ preparation, accountId: "default", conversation, authorizedSenderId: identity.email,
      sourceMessageId: "9001", sourceText: preparation.pollContent!, client });
    expect(await answer(event({ content: JSON.stringify({ type: "vote", key: `canned,${options.indexOf("(2) Second")}`, vote: 1 }) })))
      .toMatchObject({ status: "answered", optionValue: "Production" });
  });

  it.each(["already-terminal", "denied"])("edits the %s settlement path to a terminal heading", async status => {
    register();
    gateway.resolveOption.mockResolvedValueOnce({ status });
    await answer();
    await vi.waitFor(() => expect(edits).toEqual([{ type: "question", question: status === "already-terminal"
      ? "That question is no longer active." : "That question answer was not accepted." }]));
  });

  it("does not expire a poll while its accepted settlement is in flight", async () => {
    vi.useFakeTimers();
    register();
    let finish!: () => void;
    gateway.resolveOption.mockImplementationOnce(async request => {
      await new Promise<void>(resolve => { finish = resolve; });
      expect(await request.authorize()).toBe(true);
      return { status: "answered", questionId, optionValue: request.optionValue };
    });
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 - 5000);
    const pending = answer();
    await vi.advanceTimersByTimeAsync(5000);
    expect(edits).toEqual([]);
    finish();
    expect(await pending).toMatchObject({ status: "answered" });
    await vi.waitFor(() => expect(edits[0]?.question).toBe("Answered: Production by Alice"));
  });

  it("re-arms after a transient settlement and edits retry guidance without a new message", async () => {
    register();
    gateway.resolveOption.mockRejectedValueOnce(new Error("network unavailable"));
    await expect(answer()).rejects.toThrow("network unavailable");
    expect(edits).toEqual([{ type: "question", question: "Couldn't submit - tap again or reply in text" }]);
    expect(await answer()).toMatchObject({ status: "answered" });
  });

  it.each(["vote", "typed"])("expires after a failed %s settlement crosses the expiry timer", async mode => {
    vi.useFakeTimers();
    register();
    let fail!: () => void;
    gateway.resolveOption.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      fail = () => reject(new Error("network unavailable"));
    }));
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 - 5000);
    const pending = mode === "vote" ? answer() : store.intercept({ cfg: {}, message: {
      accountId: "default", conversation, senderId: identity.email, text: "2",
    } });
    const result = mode === "vote" ? expect(pending).rejects.toThrow("network unavailable")
      : expect(pending).resolves.toMatchObject({ status: "rejected" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(edits).toEqual([]);
    fail();
    await result;
    await vi.advanceTimersByTimeAsync(0);
    expect(edits).toEqual([{ type: "question", question: "Expired: reply in text to answer" }]);
    await answer();
    expect(gateway.resolveOption).toHaveBeenCalledTimes(1);
  });

  it.each(["complete", "timeout"])("orders a slow retry edit before Answered when the edit ends by %s", async mode => {
    vi.useFakeTimers();
    register();
    const original = fetchImpl.getMockImplementation()!;
    let finish!: () => void;
    let heading = "";
    const sent: string[] = [];
    fetchImpl.mockImplementation(async (url, init) => {
      if (!String(url).endsWith("/submessage")) return original(url, init);
      const question = JSON.parse(new URLSearchParams(init?.body as URLSearchParams).get("content")!).question;
      sent.push(question);
      if (question.startsWith("Couldn't")) await new Promise<void>((resolve, reject) => {
        finish = resolve;
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      });
      heading = question;
      return Response.json({ result: "success" });
    });
    gateway.resolveOption.mockRejectedValueOnce(new Error("network unavailable"));
    await expect(answer()).rejects.toThrow("network unavailable");
    expect(sent).toEqual(["Couldn't submit - tap again or reply in text"]);
    expect(await answer()).toMatchObject({ status: "answered" });
    if (mode === "complete") finish();
    else await vi.advanceTimersByTimeAsync(10000);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["Couldn't submit - tap again or reply in text", "Answered: Production by Alice"]);
    expect(heading).toBe("Answered: Production by Alice");
  });

  it.each(["retry", "terminal"])("coalesces repeated failed settlements behind a slow edit to the latest %s heading", async mode => {
    vi.useFakeTimers();
    register();
    const original = fetchImpl.getMockImplementation()!;
    let finish!: () => void;
    const sent: string[] = [];
    let inFlight = 0;
    let maximumInFlight = 0;
    fetchImpl.mockImplementation(async (url, init) => {
      if (!String(url).endsWith("/submessage")) return original(url, init);
      maximumInFlight = Math.max(maximumInFlight, ++inFlight);
      const question = JSON.parse(new URLSearchParams(init?.body as URLSearchParams).get("content")!).question;
      sent.push(question);
      if (sent.length === 1) await new Promise<void>(resolve => { finish = resolve; });
      inFlight--;
      return Response.json({ result: "success" });
    });
    for (let attempt = 0; attempt < 20; attempt++) {
      gateway.resolveOption.mockRejectedValueOnce(new Error("network unavailable"));
      await expect(answer()).rejects.toThrow("network unavailable");
    }
    expect(sent).toEqual(["Couldn't submit - tap again or reply in text"]);
    if (mode === "terminal") {
      expect(await answer()).toMatchObject({ status: "answered" });
      await gateway.registerChannelDelivery.mock.calls[0][0].finalize("Cancelled");
    }
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["Couldn't submit - tap again or reply in text", mode === "terminal"
      ? "Answered: Production by Alice" : "Couldn't submit - tap again or reply in text"]);
    if (mode === "retry") {
      expect(await answer()).toMatchObject({ status: "answered" });
      await vi.advanceTimersByTimeAsync(0);
      expect(sent.at(-1)).toBe("Answered: Production by Alice");
      expect(sent).toHaveLength(3);
    }
    expect(maximumInFlight).toBe(1);
    expect(gateway.resolveOption).toHaveBeenCalledTimes(21);
  });

  it("does not wait for a stalled terminal edit after successful settlement", async () => {
    vi.useFakeTimers();
    register();
    const original = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation((url, init) => String(url).endsWith("/submessage")
      ? new Promise(() => {}) : original(url, init));
    let result: unknown;
    void answer().then(value => { result = value; });
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toMatchObject({ status: "answered" });
    await vi.advanceTimersByTimeAsync(10000);
  });

  it.each(["deadline", "shutdown"])("bounds settlement on %s and denies a late Gateway write", async mode => {
    vi.useFakeTimers();
    register();
    const controller = new AbortController();
    let request: any;
    gateway.resolveOption.mockImplementationOnce(async params => {
      request = params;
      return await new Promise(() => {});
    });
    const message = await store.readVote({ event: event(), accountId: "default", client, botUserId: "999" });
    const pending = store.intercept({ cfg: {}, questionVote: true, abortSignal: controller.signal,
      message: { accountId: "default", conversation, senderId: identity.email, text: message!.content! } });
    const rejected = expect(pending).rejects.toThrow(mode === "deadline" ? "timed out" : "stopping");
    await vi.advanceTimersByTimeAsync(0);
    if (mode === "deadline") await vi.advanceTimersByTimeAsync(10000);
    else controller.abort(new Error("stopping"));
    await rejected;
    expect(await request.authorize()).toBe(false);
    expect(await answer()).toMatchObject({ status: "answered" });
  });

  it.each([
    { path: "/api/v1/users/8", status: 404, gone: true },
    { path: "/api/v1/users/8", status: 429, gone: false },
    { path: "/api/v1/messages/9001", status: 503, gone: false },
    { path: "/api/v1/messages/9001", status: 200, msg: "Invalid message(s)", gone: true },
    { path: "/api/v1/messages/9001", status: 200, msg: "Database unavailable", gone: false },
  ])("classifies lookup at $path with $status / $msg", async test => {
    register();
    const original = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation((url, init) => new URL(String(url)).pathname === test.path
      ? Promise.resolve(Response.json({ result: "error", msg: test.msg ?? "unavailable" }, { status: test.status }))
      : original(url, init));
    const lookup = store.readVote({ event: event(), accountId: "default", client, botUserId: "999" });
    if (test.gone) expect(await lookup).toBeUndefined();
    else await expect(lookup).rejects.toThrow();
    expect(gateway.resolveOption).not.toHaveBeenCalled();
  });
  it("normalizes canonical-order labels without server list stripping or duplicate suppression", () => {
    const preparation = store.prepare(payload([" - Same\n label ", "- Same label"]), "poll")!;
    expect(preparation.pollContent).toBe("/poll Where now?\n(1) - Same label\n(2) - Same label");
    expect(preparation.optionValues).toEqual(values);
    expect(store.prepare(payload())?.pollContent).toBeUndefined();
    expect(store.prepare({ channelData: {}, presentation: payload().presentation }, "poll")).toBeUndefined();
  });

  it("settles the canonical choice once and edits in place without durable or terminal replacement writes", async () => {
    const claim = vi.spyOn(durableBindings, "claim");
    register();
    gateway.resolveOption.mockImplementationOnce(async request => {
      expect(await request.authorize()).toBe(true);
      await gateway.registerChannelDelivery.mock.calls[0][0].finalize("Answered: Production");
      return { status: "answered", questionId, optionValue: request.optionValue };
    });
    expect(await answer()).toMatchObject({ status: "answered", optionValue: "Production" });
    expect(gateway.resolveOption).toHaveBeenCalledWith(expect.objectContaining({ questionId, optionValue: "Production", senderId: identity.email }));
    await answer(event({ id: 2 }));
    await gateway.registerChannelDelivery.mock.calls[0][0].finalize("Answered");
    expect(gateway.resolveOption).toHaveBeenCalledTimes(1);
    expect(edits).toEqual([{ type: "question", question: "Answered: Production by Alice" }]);
    expect(claim).not.toHaveBeenCalled();
  });

  it.each([
    ["user key", { type: "vote", key: "8,1", vote: 1 }],
    ["unvote", { type: "vote", key: "canned,1", vote: -1 }],
    ["zero toggle", { type: "vote", key: "canned,1", vote: 0 }],
    ["string vote", { type: "vote", key: "canned,1", vote: "1" }],
    ["out of range", { type: "vote", key: "canned,2", vote: 1 }],
    ["noncanonical index", { type: "vote", key: "canned,01", vote: 1 }],
    ["question edit", { type: "question", question: "Answered" }],
  ])("ignores %s but permits a subsequent authenticated canned vote", async (_name, content) => {
    register();
    await answer(event({ content: JSON.stringify(content) }));
    expect(gateway.resolveOption).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    await answer();
    expect(gateway.resolveOption).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "wrong account", account: "other" },
    { name: "other message", event: { message_id: 9002 } },
    { name: "missing authenticated sender", event: { sender_id: undefined } },
    { name: "wrong widget type", event: { msg_type: "other" } },
    { name: "malformed content", event: { content: "not json" } },
    { name: "unauthorized sender", user: { user_id: 9, email: "mallory@example.test" }, event: { sender_id: 9,
      content: JSON.stringify({ type: "vote", key: "canned,1", vote: 1, sender_id: 8, email: "alice@example.test" }) } },
    { name: "bot", user: { is_bot: true } },
    { name: "inactive user", user: { is_active: false } },
    { name: "moved topic", message: { subject: "elsewhere" } },
    { name: "moved stream", message: { stream_id: "5" } },
    { name: "other author", message: { sender_id: "555" } },
  ])("rejects $name", async (test) => {
    register();
    Object.assign(identity, test.user);
    Object.assign(target, test.message);
    await answer(event(test.event), test.account);
    expect(gateway.resolveOption).not.toHaveBeenCalled();
    expect(edits).toEqual([]);
  });

  it("takes authenticated identity from the event envelope, never JSON payload fields", async () => {
    register();
    expect(await answer(event({ content: JSON.stringify({ type: "vote", key: "canned,1", vote: 1,
      sender_id: 9, sender_email: "mallory@example.test", full_name: "Mallory" }) }))).toMatchObject({ status: "answered" });
    expect(gateway.resolveOption).toHaveBeenCalledWith(expect.objectContaining({ senderId: "alice@example.test" }));
    await vi.waitFor(() => expect(edits[0]?.question).toBe("Answered: Production by Alice"));
  });

  it("does not reuse an account binding for a different realm or bot transport", async () => {
    register();
    for (const override of [{ baseUrl: "https://other.example.test" }, { authHeader: `Basic ${Buffer.from("other@example.test:key").toString("base64")}` }]) {
      expect(await store.readVote({ event: event(), accountId: "default", client: { ...client, ...override }, botUserId: "999" })).toBeUndefined();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("resolves a group DM poll only in its participant conversation and for its authorized sender", async () => {
    const preparation = store.prepare(payload(), "poll")!;
    store.register({ preparation, accountId: "default", conversation: { kind: "dm", recipient: "group:8,9" },
      authorizedSenderId: identity.email, sourceMessageId: "9001", sourceText: "", client });
    target = { ...target, type: "private", display_recipient: [
      { id: 999, email: "bot@example.test", full_name: "Bot" },
      { id: 9, email: "other@example.test", full_name: "Other" },
      { id: 8, email: identity.email, full_name: "Alice" },
    ] };
    identity.email = "other@example.test";
    expect(await store.readVote({ event: event({ sender_id: 9 }), accountId: "default", client, botUserId: "999" })).toBeUndefined();
    identity.email = "alice@example.test";
    target.display_recipient[1].id = 10;
    expect(await store.readVote({ event: event(), accountId: "default", client, botUserId: "999" })).toBeUndefined();
    target.display_recipient[1].id = 9;
    const message = await store.readVote({ event: event(), accountId: "default", client, botUserId: "999" });
    expect(message).toBeDefined();
    expect(await store.intercept({ cfg: {}, questionVote: true, message: { accountId: "default",
      conversation: { kind: "dm", recipient: "group:8,9" }, senderId: identity.email, text: message!.content! } }))
      .toMatchObject({ status: "answered", optionValue: "Production" });
  });

  it("rejects group DMs instead of confusing their participant identity with a bound direct conversation", async () => {
    const preparation = store.prepare(payload(), "poll")!;
    store.register({ preparation, accountId: "default", conversation: { kind: "dm", recipient: identity.email },
      authorizedSenderId: identity.email, sourceMessageId: "9001", sourceText: "", client });
    target = { ...target, type: "private", display_recipient: [
      { id: 999, email: "bot@example.test", full_name: "Bot" },
      { id: 8, email: identity.email, full_name: "Alice" },
      { id: 9, email: "other@example.test", full_name: "Other" },
    ] };
    expect(await store.readVote({ event: event(), accountId: "default", client, botUserId: "999" })).toBeUndefined();
  });

  it.each(["votes", "typed"])("serializes concurrent %s and mixed fallback through one settlement", async mode => {
    register();
    let finish!: () => void;
    gateway.resolveOption.mockImplementation(async request => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { status: "answered", questionId, optionValue: request.optionValue };
    });
    const typed = () => store.intercept({ cfg: {}, message: { accountId: "default", conversation,
      senderId: identity.email, senderName: "Alice", text: "2" } });
    const first = mode === "votes" ? answer() : typed();
    const second = mode === "votes" ? answer() : typed();
    await vi.waitFor(() => expect(gateway.resolveOption).toHaveBeenCalledTimes(1));
    await answer();
    finish();
    expect(await first).toMatchObject({ status: "answered", optionValue: "Production" });
    if (mode === "typed") expect(await second).toMatchObject({ status: "stale" });
    else await second;
    expect(gateway.resolveOption).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(edits).toEqual([{ type: "question", question: "Answered: Production by Alice" }]));
  });

  it.each([
    { text: "2" },
    { text: "production" },
    { text: "Production" },
    { text: "Production", html: '<ol start="2"><li>Production</li></ol>' },
  ])("settles poll questions through existing text/list fallback: $html", async selection => {
    register();
    expect(await store.intercept({ cfg: {}, message: { accountId: "default", conversation,
      senderId: identity.email, senderName: "Alice", ...selection } })).toMatchObject({ status: "answered", optionValue: "Production" });
    await vi.waitFor(() => expect(edits).toEqual([{ type: "question", question: "Answered: Production by Alice" }]));
    await answer();
    expect(gateway.resolveOption).toHaveBeenCalledTimes(1);
  });

  it("does not roll back a settled answer after an author edit fails", async () => {
    register();
    editFailure = true;
    expect(await answer()).toMatchObject({ status: "answered" });
    await answer();
    expect(gateway.resolveOption).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("unable to edit poll question 9001")));
  });

  it.each(["2", "Production"])("edits expiry once, ignores votes and holds unsafe expired text %s", async text => {
    vi.useFakeTimers();
    register();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(edits).toEqual([{ type: "question", question: "Expired: reply in text to answer" }]);
    await answer();
    const message = { accountId: "default", conversation, senderId: identity.email, text };
    expect(store.recognizes(message)).toBe(true);
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({ status: "rejected" });
    expect(gateway.resolveOption).not.toHaveBeenCalled();
    expect(edits).toHaveLength(1);
  });

  it("releases typed replies after external expiry but still consumes answered duplicates", async () => {
    register();
    await gateway.registerChannelDelivery.mock.calls[0][0].finalize("Timed out");
    const message = { accountId: "default", conversation, senderId: identity.email, text: "2" };
    expect(store.recognizes(message)).toBe(false);
    expect(await store.intercept({ cfg: {}, message })).toEqual({ recognized: false });
    store.clear();
    register();
    await answer();
    expect(await store.intercept({ cfg: {}, message })).toMatchObject({ status: "stale" });
  });

  it.each(["Cancelled", "Timed out"])("keeps external %s finalization visible and ignores later votes", async status => {
    register();
    await gateway.registerChannelDelivery.mock.calls[0][0].finalize(status);
    await answer();
    await vi.waitFor(() => expect(edits).toEqual([{ type: "question", question: status === "Timed out" ? "Expired: reply in text to answer" : status }]));
    expect(gateway.resolveOption).not.toHaveBeenCalled();
  });
});
