import { afterEach, describe, expect, it, vi } from "vitest";
import { createZulipClient, editZulipMessage, registerZulipQueue, sendZulipPrivateMessage, sendZulipStreamMessage, setZulipEditLimit, zulipQueueRegistrationBody } from "./client.js";
import { ZulipProgressCards } from "./progress-card.js";
import { sendMessageZulip, sendPollZulip } from "./send.js";
import { setZulipRuntime } from "../runtime.js";
import { ZulipQuestionZformStore } from "./question-zform.js";
import { zulipMessageActions } from "../actions.js";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });
const key = "sender-key-123456";
const other = "other-key-987654";
const envKey = "env-key-12345678";
const token = "gateway-token-123456";
const password = "gateway-password-123456";
const cfg = { channels: { zulip: { url: "https://zulip.test", email: "bot@test", apiKey: key,
  accounts: { second: { apiKey: other }, short: { apiKey: "tiny" } } } }, gateway: { auth: { token, password } } } as any;
const wildcards = ["all", "everyone", "stream", "channel", "topic"].flatMap(name => [`@**${name}**`, `@_**${name}**`]).join(" ");
const neutral = wildcards.replace(/@/g, "@\u200b");

function transport(config = cfg) {
  const calls: { path: string; body: URLSearchParams }[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    calls.push({ path: new URL(String(url)).pathname, body: new URLSearchParams(String(init?.body)) });
    return Response.json({ result: "success", id: calls.length + 41, queue_id: "queue-hardening" });
  });
  const client = createZulipClient({ baseUrl: "https://zulip.test", email: "bot@test", apiKey: key, cfg: config, fetchImpl } as any);
  return { client, calls, fetchImpl };
}

describe("outbound hardening at transport boundaries", () => {
  it("does not alter queue registration event types, fetch event types or other register params", async () => {
    const { client, calls, fetchImpl } = transport();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const params = { eventTypes: ["message", "reaction", key], idleTimeoutSeconds: 120 };
    const original = zulipQueueRegistrationBody(params).toString();
    await registerZulipQueue(client, params, "hardening-registration");
    expect(fetchImpl.mock.calls[0][1]?.body).toBe(original);
    expect(JSON.parse(calls[0].body.get("event_types")!)).toContain(key);
    expect(JSON.parse(calls[0].body.get("fetch_event_types")!)).toContain(key);
    const extra = new URLSearchParams(original);
    extra.set("client", token); extra.set("narrow", password);
    await client.request("/register", { method: "POST", body: extra.toString() });
    expect(fetchImpl.mock.calls[1][1]?.body).toBe(extra.toString());
    expect(warn).not.toHaveBeenCalled();
  });

  it("redacts content without touching Authorization headers or query auth", async () => {
    const { client, calls, fetchImpl } = transport();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const path = `/messages/42?api_key=${encodeURIComponent(key)}`;
    await client.request(path, { method: "PATCH", headers: { "X-Auth": token }, body: new URLSearchParams({ content: key }).toString() });
    expect(String(fetchImpl.mock.calls[0][0])).toBe(`https://zulip.test/api/v1${path}`);
    const headers = new Headers(fetchImpl.mock.calls[0][1]?.headers);
    expect(headers.get("Authorization")).toBe(`Basic ${Buffer.from(`bot@test:${key}`).toString("base64")}`);
    expect(headers.get("X-Auth")).toBe(token);
    expect(calls[0].body.get("content")).toBe("[redacted]\n⚠️ A credential was removed from this message.");
  });

  it.each(["stream", "dm", "edit", "poll-update"])("redacts all configured credentials in %s payloads and topics", async kind => {
    vi.stubEnv("ZULIP_API_KEY", envKey);
    const config = structuredClone(cfg); delete config.channels.zulip.apiKey;
    const { client, calls } = transport(config);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const text = [key, other, envKey, token, password, "tiny", key].join(" / ");
    if (kind === "stream") await sendZulipStreamMessage(client, { stream: "4", topic: other, content: text, widgetContent: { heading: token, options: [password] } });
    if (kind === "dm") await sendZulipPrivateMessage(client, { to: "8", content: text });
    if (kind === "edit") await editZulipMessage(client, { messageId: "42", content: text });
    if (kind === "poll-update") await client.request("/submessage", { method: "POST", body: new URLSearchParams({ content: JSON.stringify({ type: "question", question: text }) }) });
    const payload = [...calls[0].body.values()].join(" ");
    for (const secret of [key, other, envKey, token, password]) expect(payload).not.toContain(secret);
    expect(payload).toContain("[redacted]"); expect(payload).toContain("tiny");
    if (kind !== "poll-update") expect(calls[0].body.get("content")).toContain("\n⚠️ A credential was removed from this message.");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(other);
  });

  it("redacts reply/caption and topic while preserving ordinary reply wildcard mentions", async () => {
    const { calls, fetchImpl } = transport(); vi.stubGlobal("fetch", fetchImpl);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setZulipRuntime({ logging: { getChildLogger: () => ({ warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
      channel: { activity: { record: vi.fn() }, text: { resolveMarkdownTableMode: () => "off", convertMarkdownTables: (text: string) => text } } } as any);
    await sendMessageZulip(`stream:4:${other}`, `${key} @**all**`, { cfg, mediaUrl: "https://zulip.test/user_uploads/file/report.txt" });
    expect(calls[0].body.get("content")).toContain("[redacted] @**all**");
    expect(calls[0].body.get("content")).toContain("report.txt");
    expect(calls[0].body.get("topic")).toBe("[redacted]");
    expect(calls[0].body.get("content")?.split("⚠️ A credential was removed from this message.")).toHaveLength(2);
  });

  it("adds a notice for a topic-only redaction and leaves safe text unchanged", async () => {
    const { client, calls } = transport(); vi.spyOn(console, "warn").mockImplementation(() => {});
    await sendZulipStreamMessage(client, { stream: "4", topic: other, content: "Safe body" });
    await sendZulipStreamMessage(client, { stream: "4", topic: "Safe topic", content: "Safe body" });
    expect(calls[0].body.get("content")).toBe("Safe body\n⚠️ A credential was removed from this message.");
    expect(calls[1].body.get("content")).toBe("Safe body");
  });

  it("redacts resolved account SecretRefs with literal matching and keeps an existing notice single", async () => {
    const secret = "ref.[key]+123456";
    vi.stubEnv("ZULIP_HARDENING_REF", secret);
    const config = structuredClone(cfg);
    config.channels.zulip.accounts.second.apiKey = { source: "env", provider: "default", id: "ZULIP_HARDENING_REF" };
    const { client, calls } = transport(config); vi.spyOn(console, "warn").mockImplementation(() => {});
    const notice = "⚠️ A credential was removed from this message.";
    await editZulipMessage(client, { messageId: "42", content: `${secret} ${secret} refXkey123456\n${notice}` });
    expect(calls[0].body.get("content")).toBe(`[redacted] [redacted] refXkey123456\n${notice}`);
  });

  it.each(["send", "edit"] as const)("guards actual message-tool %s transport payloads", async action => {
    const { calls, fetchImpl } = transport(); vi.stubGlobal("fetch", fetchImpl);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const config = structuredClone(cfg); config.channels.zulip.actionTiers = { moderation: "on" };
    await zulipMessageActions.handleAction!({ action, cfg: config,
      params: { to: `stream:4:${other}`, messageId: "42", message: `${key} ${token}` } } as any);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.get("content")).toBe("[redacted] [redacted]\n⚠️ A credential was removed from this message.");
    if (action === "send") expect(calls[0].body.get("topic")).toBe("[redacted]");
  });

  it("neutralises card markdown and plan steps on sends and edits", async () => {
    vi.useFakeTimers(); const { client, calls } = transport();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cards = new ZulipProgressCards();
    try {
      cards.bind("hardening-card", { accountId: "default", client, enabled: () => true, conversation: { kind: "stream", stream: "4", topic: other } });
      for (const revision of [1, 2]) {
        cards.accept({ toolName: "progress_card", params: { markdown: `${revision} ${wildcards} ${key}`, plan: [{ step: `${wildcards} ${token}`, status: "pending" }] }, result: { revision, steps: { completed: 0, total: 1 } } }, "hardening-card");
        await vi.advanceTimersByTimeAsync(300);
      }
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call.body.get("content")).toContain(neutral);
        expect(call.body.get("content")).not.toContain(key);
        expect(call.body.get("content")).not.toContain(token);
        expect(call.body.get("content")).not.toContain("⚠️ A credential was removed");
      }
      expect(calls[0].body.get("topic")).toBe("[redacted]"); expect(warn).toHaveBeenCalledTimes(2);
    } finally { cards.stop(); }
  });

  it("redacts and neutralises a fresh handoff card while keeping the continued-below PATCH fixed", async () => {
    vi.useFakeTimers(); const { client, calls, fetchImpl } = transport();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setZulipEditLimit("hardening-handoff", client.baseUrl, 180);
    const cards = new ZulipProgressCards();
    const update = (revision: number) => ({ toolName: "progress_card", params: { markdown: `${revision} ${key} ${wildcards}` }, result: { revision, steps: null } });
    try {
      cards.bind("hardening-handoff", { accountId: "hardening-handoff", client, enabled: () => true, conversation: { kind: "stream", stream: "4", topic: other } });
      cards.accept(update(1), "hardening-handoff"); await vi.advanceTimersByTimeAsync(120_300);
      expect(calls).toHaveLength(1);
      cards.accept(update(2), "hardening-handoff"); await vi.advanceTimersByTimeAsync(300);
      expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "POST", "PATCH"]);
      for (const call of calls.slice(0, 2)) {
        expect(call.body.get("content")).toContain(`[redacted] ${neutral}`);
        expect(call.body.get("content")).not.toContain("⚠️ A credential was removed");
        expect(call.body.get("topic")).toBe("[redacted]");
      }
      expect(calls[2].path).toBe("/api/v1/messages/42");
      expect(calls[2].body.get("content")).toBe("**Progress card** — continued below ↓");
      cards.accept(update(3), "hardening-handoff"); await vi.advanceTimersByTimeAsync(300);
      expect(calls[3].path).toBe("/api/v1/messages/43");
      expect(calls[3].body.get("content")).toContain(`[redacted] ${neutral}`);
    } finally { cards.stop(); setZulipEditLimit("hardening-handoff", client.baseUrl, undefined); }
  });

  it("neutralises poll body, widget heading and options in the sent payload", async () => {
    const { calls, fetchImpl } = transport(); vi.stubGlobal("fetch", fetchImpl);
    setZulipRuntime({ logging: { getChildLogger: () => ({ warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
      channel: { activity: { record: vi.fn() }, text: { resolveMarkdownTableMode: () => "off", convertMarkdownTables: (text: string) => text } } } as any);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await sendPollZulip("stream:4:polls", { question: `${wildcards} ${key}`, options: [`${wildcards} ${other}`, "@**Alice**"] }, { cfg });
    expect(calls[0].body.get("content")).toBe(`${neutral} [redacted]`);
    const widget = JSON.parse(calls[0].body.get("widget_content")!);
    expect(widget.extra_data.heading).toBe(`${neutral} [redacted]`);
    expect(widget.extra_data.choices[0].long_name).toBe(`${neutral} [redacted]`);
    expect(widget.extra_data.choices[1].long_name).toBe("@**Alice**");
  });

  it("neutralises native poll question, context and options before transport", async () => {
    const { client, calls } = transport(); const store = new ZulipQuestionZformStore();
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    const preparation = store.prepare({ channelData: { askUser: { questionId, optionValues: ["one", "two"] } }, presentation: {
      title: wildcards, blocks: [{ type: "text", text: wildcards }, { type: "text", text: `Context: ${wildcards}` }, { type: "buttons", buttons: ["one", "two"].map(optionValue => ({ label: wildcards, action: { type: "question", questionId, optionValue } })) }],
    } } as any, "poll")!;
    await sendZulipStreamMessage(client, { stream: "4", topic: "polls", content: preparation.pollContext! });
    await sendZulipStreamMessage(client, { stream: "4", topic: "polls", content: preparation.pollContent! });
    expect(calls).toHaveLength(2);
    for (const call of calls) { expect(call.body.get("content")).toContain(neutral); expect(call.body.get("content")).not.toMatch(/@_?\*\*(?:all|everyone|stream|channel|topic)\*\*/); }
    store.clear();
  });
});
