import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { zulipMessageAdapter } from "./channel.js";
import { resolveZulipOutboundSessionRoute } from "./session-conversation.js";
import type { OpenClawConfig } from "./sdk.js";
import { runWithZulipQuestionDeliveryContext, zulipQuestionZformStore } from "./zulip/question-zform.js";
import { normalizeZulipMessagingTarget } from "./normalize.js";
import { buildApprovalPendingReplyPayload } from "openclaw/plugin-sdk/approval-runtime";
import { zulipApprovalReactions } from "./zulip/approval-reactions.js";
import { createZulipClient } from "./zulip/client.js";
import { resolveZulipDirectConversation } from "./zulip/direct-message.js";

const approvalGateway = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("openclaw/plugin-sdk/approval-gateway-runtime", () => ({ resolveApprovalOverGateway: approvalGateway.resolve }));

const state = vi.hoisted(() => ({
  debug: vi.fn(),
  account: {
    accountId: "default",
    apiKey: "synthetic-test-key",
    email: "bot@example.test",
    baseUrl: "https://zulip.example.test",
    config: {} as { defaultTopic?: string },
  },
}));

vi.mock("./runtime.js", () => ({
  getZulipRuntime: () => ({
    logging: { getChildLogger: () => ({ debug: state.debug, warn: vi.fn(), error: vi.fn() }) },
    channel: {
      text: {
        resolveMarkdownTableMode: () => "preserve",
        convertMarkdownTables: (text: string) => text,
      },
      activity: { record: vi.fn() },
    },
  }),
}));

vi.mock("./zulip/accounts.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./zulip/accounts.js")>(),
  resolveZulipRuntimeAccount: async () => state.account,
}));

const cfg = {
  channels: { zulip: { url: state.account.baseUrl, email: state.account.email } },
} as OpenClawConfig;
const mediaUrl = "https://zulip.example.test/user_uploads/synthetic.png";
const modes = ["text", "media", "payload", "multipart", "poll"] as const;
type Mode = typeof modes[number];

function send(mode: Mode, to: string, threadId?: string | number | null, replyToId?: string, sendCfg = cfg) {
  const ctx = { cfg: sendCfg, to, threadId, replyToId, accountId: "default", text: "synthetic" };
  switch (mode) {
    case "text": return zulipMessageAdapter.send!.text!(ctx);
    case "media": return zulipMessageAdapter.send!.media!({ ...ctx, mediaUrl });
    case "payload": return zulipMessageAdapter.send!.payload!({ ...ctx, payload: { text: ctx.text } });
    case "multipart": return zulipMessageAdapter.send!.payload!({
      ...ctx, payload: { text: ctx.text, mediaUrls: [mediaUrl, mediaUrl] },
    });
    case "poll": return zulipMessageAdapter.send!.poll!({
      ...ctx, threadId: threadId == null ? threadId : String(threadId),
      poll: { question: "Synthetic?", options: ["One", "Two"] },
    });
  }
}

describe("raw destination, wire request, and explicit receipt agreement", () => {
  const bodies: URLSearchParams[] = [];
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    state.account.config = {};
    bodies.length = 0;
    state.debug.mockClear();
    fetchMock.mockReset().mockImplementation(async (url, init) => {
      if (String(url).endsWith("/users/me")) return Response.json({ result: "success", user_id: 999, email: state.account.email });
      if (String(url).endsWith("/users/8")) return Response.json({ result: "success", user: { user_id: 8, email: "alice@example.test" } });
      expect(url).toBe("https://zulip.example.test/api/v1/messages");
      expect(init?.method).toBe("POST");
      bodies.push(new URLSearchParams(String(init?.body)));
      return Response.json({ result: "success", id: 100 + bodies.length });
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each(modes)("round-trips group DM %s through the wire payload, route and receipt", async mode => {
    expect(normalizeZulipMessagingTarget("dm:group:9,8,9")).toBe("user:group:8,9");
    const result = await send(mode, "user:group:9,8,9");
    const route = await resolveZulipOutboundSessionRoute({ cfg, agentId: "main", target: "dm:group:8,9" });
    expect(route).toMatchObject({ to: "user:group:8,9", sessionKey: expect.stringMatching(/:group:8,9$/) });
    expect(result.receipt.parts[0].raw).toMatchObject({ target: { kind: "chat", id: "group:8,9" } });
    expect(bodies).toHaveLength(mode === "multipart" ? 2 : 1);
    for (const body of bodies) {
      expect(body.get("type")).toBe("private");
      expect(JSON.parse(body.get("to")!)).toEqual([8, 9]);
    }
  });

  it.each(modes.flatMap(mode => [
    { mode, ids: [8, 999], expectedTarget: "user:alice@example.test", recipients: ["alice@example.test"] },
    { mode, ids: [8, 9, 999], expectedTarget: "user:group:8,9", recipients: [8, 9] },
  ]))("canonicalizes self-inclusive group DM $mode to $expectedTarget before delivery and route selection", async ({ mode, ids, expectedTarget, recipients }) => {
    const inbound = resolveZulipDirectConversation({ id: "1", type: "private", sender_id: "8", sender_email: "alice@example.test",
      display_recipient: ids.map(id => ({ id, email: id === 999 ? state.account.email : id === 8 ? "alice@example.test" : "other@example.test", full_name: "Recipient" })) },
      { id: "999", email: state.account.email });
    const explicitTarget = `user:group:${ids.join(",")}`;
    const route = await resolveZulipOutboundSessionRoute({ cfg, agentId: "main", target: explicitTarget });
    const inboundRoute = await resolveZulipOutboundSessionRoute({ cfg, agentId: "main", target: `user:${inbound.recipient}` });
    expect(route).toMatchObject({ to: expectedTarget, sessionKey: inboundRoute!.sessionKey });
    const result = await send(mode, explicitTarget);
    expect(result.receipt.parts[0].raw).toMatchObject({ target: { kind: "chat", id: expectedTarget.slice(5) } });
    expect(bodies).toHaveLength(mode === "multipart" ? 2 : 1);
    expect(bodies.map(body => JSON.parse(body.get("to")!))).toEqual(bodies.map(() => recipients));
  });

  it.each([null, "", "8", "alice example@test", "alice@example:test", "group:8,9"])("rejects collapsed group DM email %s before delivery or routing", async email => {
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => String(url).endsWith("/users/8")
      ? Response.json({ result: "success", user: { user_id: 8, email } })
      : original(url, init));
    await expect(send("text", "user:group:8,999")).rejects.toThrow(/email/i);
    await expect(resolveZulipOutboundSessionRoute({ cfg, agentId: "main", target: "user:group:8,999" })).rejects.toThrow(/email/i);
    expect(bodies).toEqual([]);
  });

  it("rejects a self-only group DM without delivery or a route", async () => {
    await expect(send("text", "user:group:999,999")).rejects.toThrow();
    expect(await resolveZulipOutboundSessionRoute({ cfg, agentId: "main", target: "user:group:999,999" })).toBeNull();
    expect(bodies).toHaveLength(0);
  });

  it("keeps group DM approval prompts, companions and reactions bound to the delivered message", async () => {
    const approvalCfg = { channels: { zulip: { ...cfg.channels!.zulip, apiKey: "fixture", allowFrom: ["alice@example.test"] } } } as OpenClawConfig;
    const pending = buildApprovalPendingReplyPayload({ approvalId: "group-approval", approvalSlug: "group-approval", text: "Approval required", allowedDecisions: ["allow-once", "deny"] });
    fetchMock.mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/v1/users/me") return Response.json({ result: "success", user_id: 999, email: state.account.email });
      if (path === "/api/v1/messages") {
        bodies.push(new URLSearchParams(String(init?.body)));
        return Response.json({ result: "success", id: 100 + bodies.length });
      }
      if (path === "/api/v1/users/8") return Response.json({ result: "success", user: { user_id: 8, email: "alice@example.test", is_bot: false, is_active: true } });
      if (path === "/api/v1/users/9") return Response.json({ result: "success", user: { user_id: 9, email: "other@example.test", is_bot: false, is_active: true } });
      return Response.json({ result: "success" });
    });
    approvalGateway.resolve.mockReset().mockResolvedValue({ applied: true, approval: { status: "allowed", decision: "allow-once" } });
    try {
      await zulipMessageAdapter.send!.payload!({ cfg: approvalCfg, to: "user:group:8,9", accountId: "default", payload: pending });
      expect(bodies).toHaveLength(2);
      expect(bodies.map(body => JSON.parse(body.get("to")!))).toEqual([[8, 9], [8, 9]]);
      const client = createZulipClient({ baseUrl: state.account.baseUrl, email: state.account.email, apiKey: "fixture" });
      const reaction = { type: "reaction", op: "add", message_id: 101, user_id: 9, emoji_name: "check", reaction_type: "unicode_emoji" };
      await zulipApprovalReactions.react({ cfg: approvalCfg, accountId: "default", botUserId: "999", event: reaction, client });
      expect(approvalGateway.resolve).not.toHaveBeenCalled();
      await zulipApprovalReactions.react({ cfg: approvalCfg, accountId: "default", botUserId: "999", event: { ...reaction, user_id: 8 }, client });
      expect(approvalGateway.resolve).toHaveBeenCalledWith(expect.objectContaining({ approvalId: "group-approval", accountId: "default", senderId: "alice@example.test", decision: "allow-once" }));
      expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith("/messages/101") && init?.method === "PATCH")).toBe(true);
    } finally { zulipApprovalReactions.clearAccount("default"); }
  });

  it.each(["group:", "group:8", "group:8,8", "group:0,8", "group:-1,8", "group:8,9.5", "group:8,9007199254740992", "group:8,alice@test"])("rejects invalid group DM %s before sending or routing", async recipient => {
    await expect(send("text", `user:${recipient}`)).rejects.toThrow();
    expect(await resolveZulipOutboundSessionRoute({ cfg, agentId: "main", target: `user:${recipient}` })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { target: "user:group:8,9,999", recipient: "group:8,9", recipients: [8, 9] },
    { target: "user:group:8,999", recipient: "alice@example.test", recipients: ["alice@example.test"] },
  ])("delivers a native group DM question poll with a canonical $recipient binding and individual answer authority", async ({ target, recipient, recipients }) => {
    const register = vi.spyOn(zulipQuestionZformStore, "register").mockReturnValue(true);
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    state.account.config = { questions: { widget: "poll" } } as any;
    try {
      await runWithZulipQuestionDeliveryContext({ authorizedSenderId: "alice@example.test", conversation: { kind: "dm", recipient } },
        () => zulipMessageAdapter.send!.payload!({ cfg, to: target, accountId: "default", payload: {
          channelData: { askUser: { questionId, optionValues: ["One", "Two"] } },
          presentation: { title: "Choose", blocks: [{ type: "buttons", buttons: ["One", "Two"].map(optionValue => ({ label: optionValue,
            action: { type: "question" as const, questionId, optionValue } })) }] },
        } }));
      expect(bodies).toHaveLength(1);
      expect(bodies[0].get("content")).toBe("/poll Choose\n(1) One\n(2) Two");
      expect(JSON.parse(bodies[0].get("to")!)).toEqual(recipients);
      expect(register).toHaveBeenCalledWith(expect.objectContaining({ conversation: { kind: "dm", recipient },
        deliveryConversation: { kind: "dm", recipient }, authorizedSenderId: "alice@example.test" }));
    } finally { register.mockRestore(); }
  });

  // Every send kind funnels through sendMessageZulip -> resolveZulipSendDestination, which alone owns the
  // destination grammar. The kinds differ only in their adapter wrapper (threadId pass-through, media/part
  // fan-out, receipt assembly), so the full grammar + route-agreement matrix runs once (text) and the other
  // kinds run a wrapper-focused subset: explicit-target precedence, inherited/default/empty topics, DM, reply
  // ID, failure propagation.
  describe.each(modes)("%s", (mode) => {
    const full = mode === "text";
    it.each([
      { to: "stream:42", threadId: undefined, expected: "Bot replies" },
      { to: "stream:42", threadId: "", expected: "" },
      { to: "stream:42:", threadId: "inherited", expected: "" },
    ].filter((_, i) => full || i < 2))("agrees on configured defaults and empty-topic overrides: $to / $threadId", async ({ to, threadId, expected }) => {
      state.account.config = { defaultTopic: "Bot replies" };
      const sendCfg = { channels: { zulip: { ...cfg.channels!.zulip, defaultTopic: "Bot replies" } } } as OpenClawConfig;
      const result = await send(mode, to, threadId, undefined, sendCfg);
      if (full) {
        const route = await resolveZulipOutboundSessionRoute({ cfg: sendCfg, agentId: "main", target: to, threadId });
        expect(route).toMatchObject({ threadId: expected, to: `stream:42:${expected}` });
      }
      expect(result.receipt.threadId).toBe(expected);
      for (const part of result.receipt.parts) expect(part.threadId).toBe(expected);
      for (const body of bodies) expect(body.get("topic")).toBe(expected);
    });

    it.each([
      { to: "stream:42:Canonical Topic", threadId: "Different Session Topic", topic: "Canonical Topic", core: true },
      { to: "stream:42", threadId: "Inherited Topic", topic: "Inherited Topic", core: true },
      { to: "stream:42", threadId: undefined, topic: "general", core: true },
      { to: "stream:42:", threadId: "", topic: "", core: true },
      { to: "stream:42", threadId: "   ", topic: "" },
      { to: "stream:42", threadId: " Inherited Topic ", topic: "Inherited Topic" },
      { to: "stream:42", threadId: 123, topic: "123" },
      { to: "stream: 42 :  Canonical Topic  ", threadId: "other", topic: "  Canonical Topic  " },
      { to: "#42/Canonical Topic", threadId: "other", topic: "Canonical Topic" },
      { to: "stream:42#Canonical Topic", threadId: "other", topic: "Canonical Topic" },
      { to: "42:topic:Canonical Topic", threadId: "other", topic: "Canonical Topic", stream: "42" },
    ].filter((row) => full || row.core))("matches route, API topic, logs and every receipt part: $to / $threadId", async ({ to, threadId, topic, stream }) => {
      const result = await send(mode, to, threadId);
      if (full) {
        const route = await resolveZulipOutboundSessionRoute({ cfg, agentId: "main", target: to, threadId });
        expect(route).toMatchObject({ to: `stream:${stream ?? "42"}:${topic}`, threadId: topic });
      }
      expect(bodies).toHaveLength(mode === "multipart" ? 2 : 1);
      expect(result.receipt.threadId).toBe(topic);
      expect(result.receipt.platformMessageIds).toEqual(bodies.map((_, i) => String(101 + i)));
      expect(result.receipt.parts).toHaveLength(bodies.length);
      bodies.forEach((body, index) => {
        expect(body.get("type")).toBe("stream");
        expect(body.get("to")).toBe(stream ?? "42");
        expect(body.get("topic")).toBe(topic);
        expect(result.receipt.parts[index]?.threadId).toBe(body.get("topic"));
        expect(result.receipt.parts[index]?.platformMessageId).toBe(String(101 + index));
      });
      for (const event of ["zulip outbound send start", "zulip outbound send success"]) {
        expect(state.debug).toHaveBeenCalledWith(event, expect.objectContaining({ topic }));
      }
    });

    it.each(["user:alice@example.test", "dm:alice@example.test", "@alice@example.test", "zulip:alice@example.test", "alice@example.test"]
      .filter((to) => full || to.startsWith("user:")))("preserves DM sends without fabricating topic receipts: %s", async (to) => {
      const result = await send(mode, to, "unrelated");
      if (full) {
        const route = await resolveZulipOutboundSessionRoute({ cfg, agentId: "main", target: to, threadId: "unrelated" });
        expect(route).toMatchObject({ chatType: "direct", to: "user:alice@example.test" });
      }
      expect(result.receipt.threadId).toBeUndefined();
      for (const part of result.receipt.parts) expect(part.threadId).toBeUndefined();
      for (const body of bodies) {
        expect(body.get("type")).toBe("private");
        expect(body.get("to")).toBe('["alice@example.test"]');
        expect(body.has("topic")).toBe(false);
      }
    });

    it("does not let a reply message ID override an explicit destination or invent a reply receipt", async () => {
      const result = await send(mode, "stream:42:Canonical Topic", "other", "9876");
      expect(result.receipt.threadId).toBe("Canonical Topic");
      expect(result.receipt.replyToId).toBeUndefined();
      for (const part of result.receipt.parts) expect(part.replyToId).toBeUndefined();
      expect(bodies.every((body) => body.get("topic") === "Canonical Topic")).toBe(true);
    });

    it("propagates API failure rather than returning a success receipt", async () => {
      fetchMock.mockResolvedValue(Response.json({ result: "error", msg: "synthetic rejection" }, { status: 400 }));
      await expect(send(mode, "stream:42:Canonical Topic")).rejects.toThrow("synthetic rejection");
    });
  });

  it("never interprets a reply message ID as a topic", async () => {
    const route = await resolveZulipOutboundSessionRoute({
      cfg, agentId: "main", target: "stream:42", replyToId: "9876", threadId: "Raw Topic",
    });
    expect(route).toMatchObject({ to: "stream:42:Raw Topic", threadId: "Raw Topic" });
    const result = await send("text", route!.to, "Raw Topic", "9876");
    expect(result.receipt.threadId).toBe("Raw Topic");
    expect(bodies[0]?.get("topic")).toBe("Raw Topic");
  });

  it("rejects missing targets without falling back to lastTo", async () => {
    expect(await resolveZulipOutboundSessionRoute({ cfg, agentId: "main", target: "" })).toBeNull();
    await expect(send("text", "")).rejects.toThrow("Recipient is required");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
