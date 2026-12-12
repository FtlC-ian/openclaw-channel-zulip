import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
const payload = (labels = values) => ({ channelData: { askUser: { questionId, optionValues: values } },
  presentation: { title: "Where\n now?", blocks: [{ type: "buttons" as const,
    buttons: [1, 0].map(index => ({ label: labels[index],
      action: { type: "question" as const, questionId, optionValue: values[index] } })),
  }] } });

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

function register() {
  const preparation = store.prepare(payload(), "poll")!;
  expect(store.register({ preparation, accountId: "default", conversation, authorizedSenderId: "alice@example.test",
    sourceMessageId: "9001", sourceText: preparation.pollContent!, client, logDebug: log })).toBe(true);
  return preparation;
}
const event = (overrides: Partial<ZulipEvent> = {}): ZulipEvent => ({ id: 1, type: "submessage", msg_type: "widget",
  message_id: 9001, sender_id: 8, content: JSON.stringify({ type: "vote", key: "canned,1", vote: 1 }), ...overrides });
async function answer(vote = event(), accountId = "default") {
  const message = await store.readVote({ event: vote, accountId, client, botUserId: "999" });
  if (!message) return;
  return store.intercept({ cfg: {}, message: { accountId, conversation, senderId: message.sender_email!,
    senderName: message.sender_full_name!, text: message.content! } });
}

describe("native poll question bindings", () => {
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
    ["new option", { type: "new_option", idx: 1, option: "Injected" }],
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
    expect(edits[0].question).toBe("Answered: Production by Alice");
  });

  it("does not reuse an account binding for a different realm or bot transport", async () => {
    register();
    for (const override of [{ baseUrl: "https://other.example.test" }, { authHeader: `Basic ${Buffer.from("other@example.test:key").toString("base64")}` }]) {
      expect(await store.readVote({ event: event(), accountId: "default", client: { ...client, ...override }, botUserId: "999" })).toBeUndefined();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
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
    expect(edits).toEqual([{ type: "question", question: "Answered: Production by Alice" }]);
  });

  it.each([
    { text: "Production" },
    { text: "Production", html: '<ol start="2"><li>Production</li></ol>' },
  ])("settles poll questions through existing text/list fallback: $html", async selection => {
    register();
    expect(await store.intercept({ cfg: {}, message: { accountId: "default", conversation,
      senderId: identity.email, senderName: "Alice", ...selection } })).toMatchObject({ status: "answered", optionValue: "Production" });
    expect(edits).toEqual([{ type: "question", question: "Answered: Production by Alice" }]);
    await answer();
    expect(gateway.resolveOption).toHaveBeenCalledTimes(1);
  });

  it("does not roll back a settled answer after an author edit fails", async () => {
    register();
    editFailure = true;
    expect(await answer()).toMatchObject({ status: "answered" });
    await answer();
    expect(gateway.resolveOption).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("unable to edit poll question 9001"));
  });

  it("edits expiry once, then ignores votes and rejects stale numeric fallback", async () => {
    vi.useFakeTimers();
    register();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(edits).toEqual([{ type: "question", question: "Expired: reply in text to answer" }]);
    await answer();
    expect(await store.intercept({ cfg: {}, message: { accountId: "default", conversation,
      senderId: identity.email, text: "2" } })).toMatchObject({ status: "stale" });
    expect(gateway.resolveOption).not.toHaveBeenCalled();
    expect(edits).toHaveLength(1);
  });

  it.each(["Cancelled", "Timed out"])("keeps external %s finalization visible and ignores later votes", async status => {
    register();
    await gateway.registerChannelDelivery.mock.calls[0][0].finalize(status);
    await answer();
    expect(edits).toEqual([{ type: "question", question: status === "Timed out" ? "Expired: reply in text to answer" : status }]);
    expect(gateway.resolveOption).not.toHaveBeenCalled();
  });
});
