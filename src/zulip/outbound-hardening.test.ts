import { afterEach, describe, expect, it, vi } from "vitest";
import { createZulipClient, createZulipStream, editZulipMessage, registerZulipQueue, sendZulipPrivateMessage, sendZulipStreamMessage, sendZulipTyping, setZulipEditLimit, updateZulipStream, zulipQueueRegistrationBody } from "./client.js";
import { ZulipProgressCards } from "./progress-card.js";
import { sendMessageZulip, sendPollZulip } from "./send.js";
import { setZulipRuntime } from "../runtime.js";
import { ZulipQuestionZformStore } from "./question-zform.js";
import { zulipMessageActions } from "../actions.js";
import { createOutboundCredentialRedactor } from "./outbound-guard.js";
import * as accounts from "./accounts.js";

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

function transport(config = cfg, getConfig?: () => typeof cfg) {
  const calls: { path: string; body: URLSearchParams }[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    calls.push({ path: new URL(String(url)).pathname, body: new URLSearchParams(String(init?.body)) });
    return Response.json({ result: "success", id: calls.length + 41, queue_id: "queue-hardening" });
  });
  const client = createZulipClient({ baseUrl: "https://zulip.test", email: "bot@test", apiKey: key, cfg: config, getConfig, fetchImpl } as any);
  return { client, calls, fetchImpl };
}

describe("hardening review regressions", () => {
  it.each([false, true])("review R10 keeps the sending key guarded when getConfig throws (startup=%s)", async startup => {
    let fails = startup;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, calls } = transport(cfg, () => {
      if (fails) throw new Error(`config failure ${key}`);
      return cfg;
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    fails = true;
    await editZulipMessage(client, { messageId: "42", content: key });
    expect(calls[0].body.get("content")).toBe("[redacted]\n⚠️ A credential was removed from this message.");
    expect(JSON.stringify(warn.mock.calls)).toContain("refresh failed");
    expect(JSON.stringify(warn.mock.calls)).not.toContain(key);
  });

  it("review R10 handles a rejected background refresh without losing known credentials", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const original = accounts.resolveZulipRuntimeAccount;
    vi.spyOn(accounts, "resolveZulipRuntimeAccount").mockImplementation(async params => {
      const account = await original(params);
      return new Proxy(account, { get(target, property, receiver) {
        if (property === "apiKey") throw new Error(`resolver accessor failure ${key}`);
        return Reflect.get(target, property, receiver);
      } });
    });
    const { client, calls } = transport();
    await new Promise<void>(resolve => setImmediate(resolve));
    await editZulipMessage(client, { messageId: "42", content: other });
    expect(calls[0].body.get("content")).toBe("[redacted]\n⚠️ A credential was removed from this message.");
    expect(JSON.stringify(warn.mock.calls)).toContain("refresh failed");
    expect(JSON.stringify(warn.mock.calls)).not.toContain(key);
  });

  it("review R10 always redacts a short sending key", async () => {
    const sent: string[] = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = createZulipClient({ baseUrl: "https://zulip.test", email: "bot@test", apiKey: "tiny", cfg,
      fetchImpl: async (_, init) => {
        sent.push(new URLSearchParams(String(init?.body)).get("content")!);
        return Response.json({ result: "success" });
      } });
    await editZulipMessage(client, { messageId: "42", content: "tiny" });
    await new Promise<void>(resolve => setImmediate(resolve));
    await editZulipMessage(client, { messageId: "42", content: "tiny" });
    expect(sent).toEqual(Array(2).fill("[redacted]\n⚠️ A credential was removed from this message."));
  });

  it("review R10 keeps expanded poll question redactions within the heading limit", async () => {
    let sent: any;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = createZulipClient({ baseUrl: "https://zulip.test", email: "bot@test", apiKey: "tiny", cfg,
      fetchImpl: async (_, init) => {
        sent = JSON.parse(new URLSearchParams(String(init?.body)).get("content")!);
        return Response.json({ result: "success" });
      } });
    await client.request("/submessage", { method: "POST", body: new URLSearchParams({
      content: JSON.stringify({ type: "question", question: `tiny${"x".repeat(508)}` }),
    }).toString() });
    expect(sent.question).toHaveLength(512);
    expect(sent.question.startsWith("[redacted]")).toBe(true);
    expect(sent.question.endsWith("…")).toBe(true);
    expect(sent.question).not.toContain("tiny");
  });

  it("review R9 retains a failed account, replaces it on recovery and drops it on removal", async () => {
    const previous = "account-b-before-123456";
    const rotated = "account-b-rotated-123456";
    vi.stubEnv("ZULIP_H1_RETAINED_REF", previous);
    let live = structuredClone(cfg);
    live.channels.zulip.accounts.second.apiKey = { source: "env", provider: "default", id: "ZULIP_H1_RETAINED_REF" };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, calls } = transport(cfg, () => live);
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    const send = (content: string) => editZulipMessage(client, { messageId: "42", content });
    await flush();
    await send(previous);
    expect(calls.at(-1)!.body.get("content")).toContain("[redacted]");
    vi.stubEnv("ZULIP_H1_RETAINED_REF", undefined);
    live = structuredClone(live);
    live.channels.zulip.accounts.second.enabled = false;
    await send("trigger failed refresh");
    await flush();
    await send(previous);
    expect(calls.at(-1)!.body.get("content")).toBe("[redacted]\n⚠️ A credential was removed from this message.");
    vi.stubEnv("ZULIP_H1_RETAINED_REF", rotated);
    live = structuredClone(live);
    live.channels.zulip.accounts.second.enabled = true;
    await send("trigger recovery");
    await flush();
    await send(`${previous} ${rotated}`);
    expect(calls.at(-1)!.body.get("content")).toBe(`${previous} [redacted]\n⚠️ A credential was removed from this message.`);
    live = structuredClone(live);
    delete live.channels.zulip.accounts.second;
    await send(rotated);
    expect(calls.at(-1)!.body.get("content")).toBe(rotated);
    await flush();
    await send(rotated);
    expect(calls.at(-1)!.body.get("content")).toBe(rotated);
  });

  it("review R9 retains gateway values across unsupported references and drops replaced or removed values", async () => {
    let live = structuredClone(cfg);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, calls } = transport(cfg, () => live);
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    const send = () => editZulipMessage(client, { messageId: "42", content: `${token} ${password}` });
    await flush();
    live = structuredClone(live);
    live.gateway.auth = { token: { source: "env", provider: "default", id: "MISSING_GATEWAY" }, password: { source: "env", provider: "default", id: "MISSING_GATEWAY" } };
    await send();
    await flush();
    await send();
    expect(calls.at(-1)!.body.get("content")).toBe("[redacted] [redacted]\n⚠️ A credential was removed from this message.");
    live = structuredClone(live);
    live.gateway.auth = { token: "replacement-token-123456", password: "replacement-password-123456" };
    await send();
    await flush();
    await send();
    expect(calls.at(-1)!.body.get("content")).toBe(`${token} ${password}`);
    live = structuredClone(live);
    delete live.gateway.auth;
    await editZulipMessage(client, { messageId: "42", content: "replacement-token-123456 replacement-password-123456" });
    expect(calls.at(-1)!.body.get("content")).toBe("replacement-token-123456 replacement-password-123456");
  });

  it.each([false, true])("review R1 isolates an unresolved secondary account (disabled=%s)", async disabled => {
    vi.stubEnv("ZULIP_H1_MISSING_REF", undefined);
    const config = structuredClone(cfg);
    config.channels.zulip.accounts[`review-broken-${disabled}`] = {
      enabled: !disabled, apiKey: { source: "env", provider: "default", id: "ZULIP_H1_MISSING_REF" },
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, calls } = transport(config);
    for (let i = 0; i < 2; i++) await sendZulipStreamMessage(client, { stream: "4", topic: "safe", content: key });
    const fresh = transport(config);
    await sendZulipPrivateMessage(fresh.client, { to: "8", content: key });
    expect(calls).toHaveLength(2);
    for (const call of [...calls, ...fresh.calls]) expect(call.body.get("content")).toBe("[redacted]\n⚠️ A credential was removed from this message.");
    expect(warn).toHaveBeenCalledTimes(4);
    const warningText = JSON.stringify(warn.mock.calls);
    expect(warningText).toContain(`review-broken-${disabled}`);
    expect(warningText).not.toContain(key);
    expect(warningText).not.toContain("ZULIP_H1_MISSING_REF");
  });

  it("review R2 refreshes rotated and newly added credentials in a long-lived client", async () => {
    let live = structuredClone(cfg);
    const getConfig = vi.fn(() => live);
    const { client, calls } = transport(cfg, getConfig);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await editZulipMessage(client, { messageId: "42", content: key });
    const rotated = "rotated-api-key-123456";
    const added = "added-account-key-123456";
    const newToken = "rotated-gateway-token-123456";
    const newPassword = "rotated-gateway-password-123456";
    live = structuredClone(cfg);
    live.channels.zulip.apiKey = rotated;
    live.channels.zulip.accounts.added = { apiKey: added };
    live.gateway.auth = { token: newToken, password: newPassword };
    await editZulipMessage(client, { messageId: "42", content: [key, rotated, added, newToken, newPassword].join(" ") });
    expect(calls[1].body.get("content")).toBe(`${Array(5).fill("[redacted]").join(" ")}\n⚠️ A credential was removed from this message.`);
    expect(getConfig).toHaveBeenCalled();
  });

  it("review R2 reuses the compiled redactor only while the resolved secret set is unchanged", async () => {
    const cache = {};
    const first = await createOutboundCredentialRedactor(cfg, key, cache);
    const sameSecrets = structuredClone(cfg);
    sameSecrets.channels.zulip.accounts = Object.fromEntries(Object.entries(sameSecrets.channels.zulip.accounts).reverse());
    sameSecrets.gateway.port = 18790;
    expect(await createOutboundCredentialRedactor(sameSecrets, key, cache)).toBe(first);
    vi.stubEnv("ZULIP_H1_CACHE_REF", "cache-ref-before-123456");
    sameSecrets.channels.zulip.accounts.reference = { apiKey: { source: "env", provider: "default", id: "ZULIP_H1_CACHE_REF" } };
    const beforeRotation = await createOutboundCredentialRedactor(sameSecrets, key, cache);
    expect(beforeRotation).not.toBe(first);
    vi.stubEnv("ZULIP_H1_CACHE_REF", "cache-ref-after-123456");
    const afterRotation = await createOutboundCredentialRedactor(sameSecrets, key, cache);
    expect(afterRotation).not.toBe(beforeRotation);
    expect(afterRotation("cache-ref-after-123456")).toBe("[redacted]");
    expect(await createOutboundCredentialRedactor(sameSecrets, key, cache)).toBe(afterRotation);
  });

  it("review R5 never adds content to a topic-only PATCH", async () => {
    const { client, calls } = transport();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await client.request("/messages/42", { method: "PATCH", body: new URLSearchParams({ topic: other }).toString() });
    expect(calls[0].body.get("topic")).toBe("[redacted]");
    expect(calls[0].body.has("content")).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each(["stream", "dm", "edit"])("review R5 keeps the notice within the 10000-character %s payload limit", async kind => {
    const { client, calls } = transport(); vi.spyOn(console, "warn").mockImplementation(() => {});
    const content = key + "x".repeat(10000 - key.length);
    if (kind === "stream") await sendZulipStreamMessage(client, { stream: "4", topic: "safe", content });
    if (kind === "dm") await sendZulipPrivateMessage(client, { to: "8", content });
    if (kind === "edit") await editZulipMessage(client, { messageId: "42", content });
    const sent = calls[0].body.get("content")!;
    expect(sent.length).toBeLessThanOrEqual(10000);
    expect(sent).toMatch(/^\[redacted\]x+/);
    expect(sent.endsWith("\n⚠️ A credential was removed from this message.")).toBe(true);
    expect(sent.split("⚠️ A credential was removed from this message.")).toHaveLength(2);
  });

  it.each([7, 8, 15, 16])("review R4 guards gateway passwords only from sixteen characters (length=%s)", async length => {
    const config = structuredClone(cfg);
    const operatorPassword = "p".repeat(length);
    config.gateway.auth = { token: "tok12345", password: operatorPassword };
    config.channels.zulip.accounts.floor = { apiKey: "api12345" };
    const { client, calls } = transport(config); vi.spyOn(console, "warn").mockImplementation(() => {});
    await sendZulipStreamMessage(client, { stream: "4", topic: operatorPassword, content: `${operatorPassword} tok12345 api12345` });
    const expected = length >= 16 ? "[redacted]" : operatorPassword;
    expect(calls[0].body.get("topic")).toBe(expected);
    expect(calls[0].body.get("content")).toBe(`${expected} [redacted] [redacted]\n⚠️ A credential was removed from this message.`);
  });

  it("review R6 does not claim to resolve SecretRef-typed gateway auth values", async () => {
    const config = structuredClone(cfg);
    const unresolved = "gateway-reference-value-123456";
    vi.stubEnv("ZULIP_H1_GATEWAY_REF", unresolved);
    config.gateway.auth = { token: { source: "env", provider: "default", id: "ZULIP_H1_GATEWAY_REF" },
      password: { source: "env", provider: "default", id: "ZULIP_H1_GATEWAY_REF" } };
    const { client, calls } = transport(config); vi.spyOn(console, "warn").mockImplementation(() => {});
    await sendZulipPrivateMessage(client, { to: "8", content: `${key} ${unresolved}` });
    expect(calls[0].body.get("content")).toBe(`[redacted] ${unresolved}\n⚠️ A credential was removed from this message.`);
  });

  it.each(["typing", "stream-send", "stream-create", "stream-edit"])("review R7 redacts topic or stream-name text in %s requests", async kind => {
    const { client, calls } = transport();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    if (kind === "typing") await sendZulipTyping(client, { op: "start", type: "stream", streamId: "4", topic: other });
    if (kind === "stream-send") await sendZulipStreamMessage(client, { stream: other, topic: "safe", content: "Hello" });
    if (kind === "stream-create") await createZulipStream(client, { name: other, description: token });
    if (kind === "stream-edit") await updateZulipStream(client, { streamId: "4", newName: other, description: token });
    const payload = [...calls[0].body.values()].join(" ");
    expect(payload).not.toContain(other);
    expect(payload).not.toContain(token);
    expect(payload).toContain("[redacted]");
    if (kind !== "stream-send") expect(calls[0].body.has("content")).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("review R8 never waits past the request deadline for a hanging secondary SecretRef", async () => {
    vi.useFakeTimers();
    const original = accounts.resolveZulipRuntimeAccount;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const resolveAccount = vi.spyOn(accounts, "resolveZulipRuntimeAccount").mockImplementation(async params => {
      if (params.accountId === "review-hung") await blocked;
      return original(params);
    });
    const config = structuredClone(cfg);
    config.channels.zulip.accounts["review-hung"] = { apiKey: { source: "env", provider: "default", id: "ZULIP_H1_HUNG" } };
    const { client, calls } = transport(config);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let settled = false;
    const pending = sendZulipStreamMessage(client, { stream: "4", topic: other, content: key }).then(() => { settled = true; }, error => {
      expect(error).toMatchObject({ name: "TimeoutError" }); settled = true;
    });
    try {
      await vi.advanceTimersByTimeAsync(30000);
      expect(resolveAccount).toHaveBeenCalledWith(expect.objectContaining({ accountId: "review-hung" }));
      expect(settled).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0].body.get("content")).toBe("[redacted]\n⚠️ A credential was removed from this message.");
      expect(calls[0].body.get("topic")).toBe("[redacted]");
    } finally { release(); await pending; }
  });

  it("review R8 keeps the last resolved set and new plain keys while a refresh is pending", async () => {
    const previous = "previous-ref-key-123456";
    const newPlain = "new-plain-key-123456";
    vi.stubEnv("ZULIP_H1_PREVIOUS_REF", previous);
    let live = structuredClone(cfg);
    live.channels.zulip.accounts.reference = { apiKey: { source: "env", provider: "default", id: "ZULIP_H1_PREVIOUS_REF" } };
    const original = accounts.resolveZulipRuntimeAccount;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(accounts, "resolveZulipRuntimeAccount").mockImplementation(async params => {
      if (params.accountId === "review-pending") await blocked;
      return original(params);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, calls } = transport(cfg, () => live);
    await new Promise<void>(resolve => setImmediate(resolve));
    live = structuredClone(live);
    live.channels.zulip.accounts["review-pending"] = { apiKey: newPlain };
    vi.useFakeTimers();
    let settled = false;
    const pending = editZulipMessage(client, { messageId: "42", content: `${key} ${previous} ${newPlain}` }).then(() => { settled = true; });
    try {
      await vi.advanceTimersByTimeAsync(30000);
      expect(settled).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0].body.get("content")).toBe("[redacted] [redacted] [redacted]\n⚠️ A credential was removed from this message.");
    } finally { release(); await pending; }
  });
});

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
    await new Promise<void>(resolve => setImmediate(resolve));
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
