import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  addZulipReaction,
  deleteZulipMessage,
  editZulipMessage,
  fetchZulipUser,
  fetchZulipMemberInfo,
  fetchZulipStream,
  updateZulipStream,
  deleteZulipStream,
  createZulipClient,
  classifyZulipError,
  createZulipReadBatcher,
  getZulipEventsWithRetry,
  fetchZulipMessages,
  registerZulipQueue,
  fingerprintZulipQueueRegistration,
  getZulipEditLimit,
  setZulipEditLimit,
  zulipQueueRegistrationBody,
  removeZulipReaction,
  searchZulipMessages,
  sendZulipStreamMessage,
  updateZulipMessageFlags,
  uploadZulipFile,
  deleteZulipQueue,
  zulipRequestWithRetry,
  type ZulipRequestLogger,
} from "./client.js";

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
}

describe("ordinary request deadlines", () => {
  const clientFor = (fetchImpl: typeof fetch) => createZulipClient({
    baseUrl: "https://zulip.example", email: "bot@example.test", apiKey: "fixture", fetchImpl,
  });
  const untilAborted = (signal: AbortSignal) => new Promise<never>((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  it.each([
    ["direct", "headers"], ["direct", "body"], ["retry", "headers"], ["retry", "body"],
  ])("bounds stalled %s requests at the %s stage to 30 seconds per attempt", async (path, stage) => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      const fetchImpl = vi.fn<typeof fetch>(async (_, init) => {
        const stalled = () => untilAborted(init!.signal!);
        return stage === "headers" ? stalled() : { ok: true, json: stalled } as unknown as Response;
      });
      const client = clientFor(fetchImpl);
      let error: unknown;
      const request = (path === "direct" ? client.request("/users/me", { signal: caller.signal })
        : zulipRequestWithRetry(client, "/users/me", { signal: caller.signal }, { maxRetries: 1, baseDelayMs: 0 }))
        .catch(value => { error = value; });
      try {
        await vi.advanceTimersByTimeAsync(29999);
        expect(error).toBeUndefined();
        await vi.advanceTimersByTimeAsync(path === "direct" ? 1 : 30002);
        expect(error).toMatchObject({ name: "TimeoutError" });
        expect(fetchImpl).toHaveBeenCalledTimes(path === "direct" || stage === "body" ? 1 : 2);
        expect(caller.signal.aborted).toBe(false);
      } finally { caller.abort(); await request; }
    } finally { vi.useRealTimers(); }
  });

  it.each(["direct", "retry"])("preserves caller cancellation on the %s path without retrying", async path => {
    const caller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(async (_, init) => untilAborted(init!.signal!));
    const client = clientFor(fetchImpl);
    const pending = path === "direct" ? client.request("/users/me", { signal: caller.signal })
      : zulipRequestWithRetry(client, "/users/me", { signal: caller.signal }, { baseDelayMs: 0 });
    const reason = new Error("caller stopped");
    caller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("retries a timed out attempt with a fresh deadline and can recover", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async (_, init) => untilAborted(init!.signal!))
      .mockResolvedValueOnce(jsonResponse({ result: "success" }));
    const pending = zulipRequestWithRetry(clientFor(fetchImpl), "/users/me", { signal: caller.signal }, { baseDelayMs: 0 });
    let result: unknown;
    const settled = pending.then(value => { result = value; }, () => {});
    try {
      await vi.advanceTimersByTimeAsync(30001);
      expect(result).toEqual({ result: "success" });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(fetchImpl.mock.calls[1][1]!.signal!.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally { caller.abort(); await settled; vi.useRealTimers(); }
  });

  it("leaves the events long-poll deadline at timeoutMs plus 15 seconds", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(async (_, init) => untilAborted(init!.signal!));
    let error: unknown;
    const pending = getZulipEventsWithRetry(clientFor(fetchImpl), { queueId: "q", lastEventId: 0, signal: caller.signal })
      .catch(value => { error = value; });
    try {
      await vi.advanceTimersByTimeAsync(104999);
      expect(error).toBeUndefined();
      expect(fetchImpl).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(error).toMatchObject({ name: "AbortError" });
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally { caller.abort(); await pending; vi.useRealTimers(); }
  });

  it.each(["POST", "PATCH"])("does not retry a %s with a malformed successful response", async method => {
    for (const path of ["direct", "retry"]) {
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response("not JSON", { status: 200 }));
      const client = clientFor(fetchImpl);
      const pending = path === "direct" ? client.request("/messages", { method })
        : zulipRequestWithRetry(client, "/messages", { method }, { maxRetries: 1, baseDelayMs: 0 });
      await expect(pending).rejects.toBeInstanceOf(SyntaxError);
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  });

  it.each([
    ["POST", "headers"], ["POST", "body"], ["PATCH", "headers"], ["PATCH", "body"],
  ])("does not retry a dispatched %s after its %s deadline", async (method, stage) => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async (_, init) => {
      const stalled = () => untilAborted(init!.signal!);
      return stage === "headers" ? stalled() : { ok: true, json: stalled } as unknown as Response;
    }).mockImplementation(async () => jsonResponse({ result: "success" }));
    let error: unknown;
    const pending = zulipRequestWithRetry(clientFor(fetchImpl), "/messages", { method, signal: caller.signal }, { baseDelayMs: 0 })
      .catch(value => { error = value; });
    try {
      await vi.advanceTimersByTimeAsync(30001);
      expect(error).toMatchObject({ name: "TimeoutError" });
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally { caller.abort(); await pending; vi.useRealTimers(); }
  });

  it.each([
    ["POST", undefined], ["POST", "ECONNRESET"], ["POST", "UND_ERR_HEADERS_TIMEOUT"],
    ["POST", "ETIMEDOUT"], ["PATCH", "ECONNRESET"],
  ])("does not retry ambiguous %s transport failure %s", async (method, code) => {
    const error = new TypeError("fetch failed", code ? { cause: Object.assign(new Error("transport failure"), { code }) } : undefined);
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(error);
    await expect(zulipRequestWithRetry(clientFor(fetchImpl), "/messages", { method }, { maxRetries: 1, baseDelayMs: 0 }))
      .rejects.toBe(error);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([
    ["POST", "ECONNREFUSED"], ["POST", "ENOTFOUND"], ["POST", "EAI_AGAIN"],
    ["POST", "UND_ERR_CONNECT_TIMEOUT"], ["POST", "ETIMEDOUT"], ["PATCH", "ECONNREFUSED"],
  ])("retries %s when undici reports connect-phase %s", async (method, code) => {
    const error = new TypeError("fetch failed", { cause: Object.assign(new Error("connect failed"), { code, syscall: "connect" }) });
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(error).mockImplementation(async () => jsonResponse({ result: "success" }));
    await expect(zulipRequestWithRetry(clientFor(fetchImpl), "/messages", { method }, { baseDelayMs: 0 }))
      .resolves.toEqual({ result: "success" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("retries a write when every happy-eyeballs connect attempt failed", async () => {
    const attempt = (code: string, address: string) => Object.assign(new Error(`connect ${code} ${address}`), { code, syscall: "connect", address });
    const aggregate = Object.assign(new AggregateError([attempt("ETIMEDOUT", "2001:db8::1"), attempt("ECONNREFUSED", "192.0.2.1")]), { code: "ETIMEDOUT" });
    const error = new TypeError("fetch failed", { cause: aggregate });
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(error).mockImplementation(async () => jsonResponse({ result: "success" }));
    await expect(zulipRequestWithRetry(clientFor(fetchImpl), "/messages", { method: "POST" }, { baseDelayMs: 0 }))
      .resolves.toEqual({ result: "success" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not retry a write when any happy-eyeballs attempt failed after connecting", async () => {
    const connectFailure = Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "connect" });
    const midRequest = Object.assign(new Error("socket reset"), { code: "ECONNRESET" });
    const error = new TypeError("fetch failed", { cause: Object.assign(new AggregateError([connectFailure, midRequest]), { code: "ETIMEDOUT" }) });
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(error);
    await expect(zulipRequestWithRetry(clientFor(fetchImpl), "/messages", { method: "POST" }, { maxRetries: 1, baseDelayMs: 0 }))
      .rejects.toBe(error);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("does not impose the ordinary deadline on a multipart file upload", async () => {
    vi.useFakeTimers();
    let finish!: (response: Response) => void;
    let signal: AbortSignal | null | undefined;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async (_, init) => {
      signal = init?.signal;
      return new Promise<Response>((resolve, reject) => {
        finish = resolve;
        signal?.addEventListener("abort", () => reject(signal!.reason), { once: true });
      });
    }).mockImplementation(async () => jsonResponse({ result: "success", uri: "/user_uploads/slow.bin" }));
    const { fileURLToPath } = await import("node:url");
    const pending = uploadZulipFile(clientFor(fetchImpl), fileURLToPath(new URL("../../package.json", import.meta.url)));
    const settled = pending.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
      expect(fetchImpl.mock.calls[0][1]?.body).toBeInstanceOf(FormData);
      await vi.advanceTimersByTimeAsync(60000);
      expect(signal?.aborted ?? false).toBe(false);
      expect(fetchImpl).toHaveBeenCalledOnce();
      finish(jsonResponse({ result: "success", uri: "/user_uploads/slow.bin" }));
      await expect(pending).resolves.toEqual({ url: "https://zulip.example/user_uploads/slow.bin" });
    } finally {
      finish?.(jsonResponse({ result: "success", uri: "/user_uploads/slow.bin" }));
      await vi.advanceTimersByTimeAsync(2000);
      await settled;
      vi.useRealTimers();
    }
  });

  it("bounds DELETE event queue cleanup without shortening GET polling", async () => {
    vi.useFakeTimers();
    let finish!: (response: Response) => void;
    const fetchImpl = vi.fn<typeof fetch>(async (_, init) => new Promise<Response>((resolve, reject) => {
      finish = resolve;
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    }));
    let complete = false;
    const pending = deleteZulipQueue(clientFor(fetchImpl), "q").then(() => { complete = true; });
    try {
      await vi.advanceTimersByTimeAsync(30000);
      expect(complete).toBe(true);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(fetchImpl.mock.calls[0][1]?.method).toBe("DELETE");
    } finally { finish(jsonResponse({ result: "success" })); await pending; vi.useRealTimers(); }
  });
});

describe("HTTP error fields", () => {
  it.each(["direct", "retry"])("keeps reserved server codes out of host error classification on the %s request path", async path => {
    const client = createZulipClient({ baseUrl: "https://zulip.example", email: "bot@example.test", apiKey: "fixture",
      fetchImpl: vi.fn(async () => jsonResponse({ result: "error", code: "AGENT_SELECTION_REQUIRED", msg: "server diagnostic" }, { status: 400 })) });
    const error = await (path === "direct" ? client.request("/events") : zulipRequestWithRetry(client, "/events")).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBeUndefined();
    expect(Object.keys(error)).not.toContain("code");
    expect(JSON.stringify(error)).not.toContain("AGENT_SELECTION_REQUIRED");
    expect(classifyZulipError(error)).toBe("other-coded");
  });
  it.each(["direct", "retry"])("preserves queue codes, HTTP status and Retry-After on the %s request path", async path => {
    const client = createZulipClient({ baseUrl: "https://zulip.example", email: "bot@example.test", apiKey: "fixture",
      fetchImpl: vi.fn(async () => jsonResponse({ result: "error", code: "BAD_EVENT_QUEUE_ID", msg: "queue unavailable" }, { status: 400, headers: { "retry-after": "2" } })) });
    const request = path === "direct" ? client.request("/events") : zulipRequestWithRetry(client, "/events");
    const error = await request.catch(error => error);
    expect(error).toMatchObject({ status: 400, retryAfterMs: 2000, message: expect.stringContaining("queue unavailable") });
    expect(error.code).toBeUndefined();
    expect(classifyZulipError(error)).toBe("bad-queue");
  });
});

describe("resource ID validation", () => {
  it.each(["123#", "123?x=1", "123/../456", "123%2F456", "..", " 123", "123 ", "-1", "0", "1.5", "01", "+1", "9007199254740992", ""])("rejects %j before any request", async id => {
    const request = vi.fn().mockResolvedValue({ result: "success" });
    const client = { request } as unknown as Parameters<typeof addZulipReaction>[0];
    const calls = [
      () => addZulipReaction(client, { messageId: id, emojiName: "check" }),
      () => removeZulipReaction(client, { messageId: id, emojiName: "check" }),
      () => editZulipMessage(client, { messageId: id, content: "edit" }),
      () => deleteZulipMessage(client, { messageId: id }),
      () => fetchZulipUser(client, id),
      () => fetchZulipStream(client, id),
      () => updateZulipStream(client, { streamId: id }),
      () => deleteZulipStream(client, id),
      () => updateZulipMessageFlags(client, { messageIds: [id], flag: "read", op: "add" }),
    ];
    for (const call of calls) {
      await expect.soft(call()).rejects.toThrow(/Invalid/);
    }
    expect(request).not.toHaveBeenCalled();
  });
  it.each([-1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity])("rejects invalid numeric ID %s", async id => {
    const request = vi.fn();
    const client = { request } as unknown as Parameters<typeof updateZulipMessageFlags>[0];
    await expect(updateZulipMessageFlags(client, { messageIds: [id], flag: "read", op: "add" })).rejects.toThrow(/Invalid/);
    expect(request).not.toHaveBeenCalled();
  });
  it.each([" 123", "123 "])("does not trim member IDs: %j", async id => {
    const request = vi.fn();
    const client = { request } as unknown as Parameters<typeof fetchZulipMemberInfo>[0];
    await expect(fetchZulipMemberInfo(client, id)).rejects.toThrow(/Invalid/);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("registerZulipQueue", () => {
  it("isolates edit limits by account and normalized realm and clears unknown values", () => {
    setZulipEditLimit("limit-a", "https://realm.test/", null);
    setZulipEditLimit("limit-b", "https://realm.test", 180);
    setZulipEditLimit("limit-a", "https://other.test", 300);
    expect(getZulipEditLimit("limit-a", "https://realm.test")).toBeNull();
    expect(getZulipEditLimit("limit-b", "https://realm.test/")).toBe(180);
    expect(getZulipEditLimit("limit-a", "https://other.test/")).toBe(300);
    setZulipEditLimit("limit-a", "https://realm.test", undefined);
    expect(getZulipEditLimit("limit-a", "https://realm.test/")).toBeUndefined();
    expect(getZulipEditLimit("limit-b", "https://realm.test")).toBe(180);
  });
  it("keeps the 2026.12.0 queue fingerprint independent of fetch-only fields", () => {
    const params = { eventTypes: ["message", "reaction"] };
    const body = zulipQueueRegistrationBody(params);
    expect(body.has("fetch_event_types")).toBe(true);
    const withFetch = fingerprintZulipQueueRegistration(params);
    body.delete("fetch_event_types");
    const withoutFetch = createHash("sha256").update(body.toString()).digest("hex");
    expect(withFetch).toBe(withoutFetch);
    expect(withFetch).toBe("cecac6493c95095b59ca28fc2800e8d3f5e547626e81870a27d44ff3901cef1d");
  });
  it.each([[120, 120], [null, null], [0, null], [undefined, undefined]])("captures realm edit limit %s", async (limit, expected) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ result: "success", queue_id: "q", realm_message_content_edit_limit_seconds: limit }));
    const client = createZulipClient({ baseUrl: "https://zulip.example.test", email: "bot@example.test", apiKey: "test", fetchImpl });
    await registerZulipQueue(client, { eventTypes: ["message"] });
    expect(getZulipEditLimit("default", client.baseUrl)).toBe(expected);
    expect(JSON.parse(new URLSearchParams(String(fetchImpl.mock.calls[0][1]?.body)).get("fetch_event_types")!)).toContain("realm");
  });
  it("fingerprints actual registration parameters, canonicalizing event types but not local stream policy", () => {
    const fingerprint = fingerprintZulipQueueRegistration({ eventTypes: ["message", "reaction"], streams: ["a"] });
    expect(fingerprintZulipQueueRegistration({ eventTypes: ["reaction", "message"], streams: ["b"] })).toBe(fingerprint);
    expect(fingerprintZulipQueueRegistration({ eventTypes: ["message"] })).not.toBe(fingerprint);
    const pollFingerprint = fingerprintZulipQueueRegistration({ eventTypes: ["message", "reaction", "submessage"] });
    expect(pollFingerprint).not.toBe(fingerprint);
    expect(fingerprintZulipQueueRegistration({ eventTypes: ["submessage", "reaction", "message"] })).toBe(pollFingerprint);
    expect(fingerprintZulipQueueRegistration({ eventTypes: ["message", "reaction"], idleTimeoutSeconds: 1 })).not.toBe(fingerprint);
  });
  it("does not narrow a single configured stream out of direct-message events", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        result: "success",
        queue_id: "queue-1",
        last_event_id: 17,
      }),
    );
    const client = createZulipClient({
      baseUrl: "https://zulip.example.test/",
      email: "bot@example.test",
      apiKey: "secret",
      fetchImpl,
    });

    await expect(
      registerZulipQueue(client, {
        eventTypes: ["message"],
        streams: ["debbie"],
      }),
    ).resolves.toEqual({ queueId: "queue-1", lastEventId: 17 });

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    const body = new URLSearchParams(String(init?.body));
    expect(url).toBe("https://zulip.example.test/api/v1/register");
    expect(body.get("event_types")).toBe('["message"]');
    expect(body.get("all_public_streams")).toBe("true");
    expect(body.get("idle_queue_timeout")).toBe("43200");
    expect(JSON.parse(body.get("client_capabilities")!)).toEqual({
      notification_settings_null: false,
      empty_topic_name: true,
    });
    expect(body.has("narrow")).toBe(false);
  });

  it("requests submessages without requiring a feature-level response or inventing a capability flag", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ result: "success", queue_id: "old-server", last_event_id: 0 }));
    const client = createZulipClient({ baseUrl: "https://zulip.example.test", email: "bot@example.test", apiKey: "secret", fetchImpl });
    await expect(registerZulipQueue(client, { eventTypes: ["submessage", "message", "reaction"] }))
      .resolves.toMatchObject({ queueId: "old-server" });
    const body = new URLSearchParams(String(fetchImpl.mock.calls[0][1]?.body));
    expect(body.get("event_types")).toBe('["message","reaction","submessage"]');
    expect(JSON.parse(body.get("client_capabilities")!)).not.toHaveProperty("submessage");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("requests the configured idle timeout and reports the server's effective value", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
      result: "success", queue_id: "q", last_event_id: -1, idle_queue_timeout_secs: 7200,
    }));
    const client = createZulipClient({ baseUrl: "https://zulip.example", email: "bot@example.test", apiKey: "test", fetchImpl });
    await expect(registerZulipQueue(client, { idleTimeoutSeconds: 8000 })).resolves.toEqual({
      queueId: "q", lastEventId: -1, idleTimeoutSeconds: 7200,
    });
    expect(new URLSearchParams(String(fetchImpl.mock.calls[0][1]?.body)).get("idle_queue_timeout")).toBe("8000");
  });
});

describe("empty-topic history", () => {
  it.each(["read", "search"])("keeps the empty-topic narrow on %s", async (action) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ result: "success", messages: [] }));
    const client = createZulipClient({ baseUrl: "https://zulip.example.test", email: "bot@example.test", apiKey: "synthetic", fetchImpl });
    if (action === "read") await fetchZulipMessages(client, { stream: "42", topic: "" });
    else await searchZulipMessages(client, { query: "release", stream: "42", topic: "" });
    const url = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(JSON.parse(url.searchParams.get("narrow")!)).toContainEqual({ operator: "topic", operand: "" });
    expect(url.searchParams.get("allow_empty_topic_name")).toBe("true");
  });
});

describe("sendZulipStreamMessage", () => {
  it.each([
    { topic: "", allowEmptyTopicName: "true" },
    { topic: "release", allowEmptyTopicName: null },
  ])("sets the empty-topic opt-in only for an empty topic", async ({ topic, allowEmptyTopicName }) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ result: "success", id: 42 }),
    );
    const client = createZulipClient({
      baseUrl: "https://zulip.example.test",
      email: "bot@example.test",
      apiKey: "synthetic",
      fetchImpl,
    });

    await sendZulipStreamMessage(client, { stream: "general", topic, content: "hello" });

    const body = new URLSearchParams(String(fetchImpl.mock.calls[0]?.[1]?.body));
    expect(body.get("topic")).toBe(topic);
    expect(body.get("allow_empty_topic_name")).toBe(allowEmptyTopicName);
  });
});

describe("createZulipClient", () => {
  it("preserves Retry-After metadata on direct request errors", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(
        { result: "error", msg: "rate limited" },
        { status: 429, statusText: "Too Many Requests", headers: { "retry-after": "5" } },
      ),
    );
    const client = createZulipClient({
      baseUrl: "https://zulip.example.test",
      email: "bot@example.test",
      apiKey: "***",
      fetchImpl,
    });

    await expect(client.request("/messages/1", { method: "PATCH" })).rejects.toMatchObject({
      status: 429,
      retryAfterMs: 5_000,
    });
  });
});

describe("zulipRequestWithRetry", () => {
  it("requests identity encoding so Zulip responses are not parsed while still gzipped", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ result: "success", events: [] }));
    const client = createZulipClient({
      baseUrl: "https://zulip.example.test/",
      email: "bot@example.test",
      apiKey: "secret",
      fetchImpl,
    });

    await zulipRequestWithRetry(client, "/events", { method: "GET" }, { maxRetries: 0 });

    const [, init] = fetchImpl.mock.calls[0] ?? [];
    const headers = new Headers(init?.headers);
    expect(headers.get("Accept-Encoding")).toBe("identity");
  });

  it("retries thrown fetch/network exceptions and logs retry events", async () => {
    const retry = vi.fn<NonNullable<ZulipRequestLogger["retry"]>>();
    const failure = vi.fn<NonNullable<ZulipRequestLogger["failure"]>>();
    const networkError = new TypeError("fetch failed");
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(networkError)
      .mockResolvedValueOnce(jsonResponse({ result: "success", value: 42 }));
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const client = createZulipClient({
      baseUrl: "https://zulip.example.test/",
      email: "bot@example.test",
      apiKey: "secret",
      fetchImpl,
      log: { retry, failure },
    });

    const result = await zulipRequestWithRetry<{ value: number }>(
      client,
      "/events",
      { method: "GET" },
      { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
    );

    expect(result.value).toBe(42);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(retry).toHaveBeenCalledWith({
      path: "/events",
      method: "GET",
      attempt: 0,
      maxRetries: 1,
      waitMs: 0,
      error: "fetch failed",
    });
    expect(failure).not.toHaveBeenCalled();
    random.mockRestore();
  });

  it("logs and rethrows thrown fetch/network exceptions after retries are exhausted", async () => {
    const retry = vi.fn<NonNullable<ZulipRequestLogger["retry"]>>();
    const failure = vi.fn<NonNullable<ZulipRequestLogger["failure"]>>();
    const networkError = new TypeError("socket hang up");
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(networkError);
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const client = createZulipClient({
      baseUrl: "https://zulip.example.test",
      email: "bot@example.test",
      apiKey: "secret",
      fetchImpl,
      log: { retry, failure },
    });

    await expect(
      zulipRequestWithRetry(client, "/events", undefined, {
        maxRetries: 1,
        baseDelayMs: 0,
        maxDelayMs: 0,
      }),
    ).rejects.toThrow(networkError);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledWith({
      path: "/events",
      method: "GET",
      attempt: 1,
      maxRetries: 1,
      error: "socket hang up",
    });
    random.mockRestore();
  });

  it("preserves HTTP retry behavior and logs retry events", async () => {
    const retry = vi.fn<NonNullable<ZulipRequestLogger["retry"]>>();
    const failure = vi.fn<NonNullable<ZulipRequestLogger["failure"]>>();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          { result: "error", msg: "rate limited" },
          { status: 429, statusText: "Too Many Requests", headers: { "retry-after": "0" } },
        ),
      )
      .mockResolvedValueOnce(jsonResponse({ result: "success", events: [] }));
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const client = createZulipClient({
      baseUrl: "https://zulip.example.test",
      email: "bot@example.test",
      apiKey: "secret",
      fetchImpl,
      log: { retry, failure },
    });

    const result = await zulipRequestWithRetry<{ events: unknown[] }>(client, "/events", undefined, {
      maxRetries: 1,
      baseDelayMs: 0,
      maxDelayMs: 0,
      rateLimitDelayMs: 0,
    });

    expect(result.events).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(retry).toHaveBeenCalledWith({
      path: "/events",
      method: "GET",
      attempt: 0,
      maxRetries: 1,
      status: 429,
      statusText: "Too Many Requests",
      retryAfterMs: 0,
      waitMs: 0,
      detail: "rate limited",
    });
    expect(failure).not.toHaveBeenCalled();
    random.mockRestore();
  });

  it("preserves HTTP failure behavior and logs final failure events", async () => {
    const retry = vi.fn<NonNullable<ZulipRequestLogger["retry"]>>();
    const failure = vi.fn<NonNullable<ZulipRequestLogger["failure"]>>();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          { result: "error", msg: "bad gateway" },
          { status: 502, statusText: "Bad Gateway" },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { result: "error", msg: "still bad gateway" },
          { status: 502, statusText: "Bad Gateway" },
        ),
      );
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const client = createZulipClient({
      baseUrl: "https://zulip.example.test",
      email: "bot@example.test",
      apiKey: "secret",
      fetchImpl,
      log: { retry, failure },
    });

    await expect(
      zulipRequestWithRetry(client, "/events", { method: "POST" }, {
        maxRetries: 1,
        baseDelayMs: 0,
        maxDelayMs: 0,
      }),
    ).rejects.toMatchObject({ status: 502 });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledWith({
      path: "/events",
      method: "POST",
      attempt: 1,
      maxRetries: 1,
      status: 502,
      statusText: "Bad Gateway",
      retryAfterMs: undefined,
      detail: "still bad gateway",
    });
    random.mockRestore();
  });
});

describe("Zulip reactions", () => {
  const reactionClient = (body: Record<string, unknown>) => createZulipClient({
    baseUrl: "https://zulip.example.test/",
    email: "bot@example.test",
    apiKey: "secret",
    fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(body)),
  });
  const ref = { messageId: "123", emojiName: "octopus" };

  it.each([
    { name: "duplicate add", op: addZulipReaction, body: { result: "error", msg: "Reaction already exists" } },
    { name: "already-removed by message", op: removeZulipReaction, body: { result: "error", msg: "Reaction doesn't exist." } },
    { name: "already-removed by code", op: removeZulipReaction, body: { result: "error", code: "REACTION_DOES_NOT_EXIST", msg: "unrecognized wording" } },
  ])("treats $name as idempotent success", async ({ op, body }) => {
    await expect(op(reactionClient(body), ref)).resolves.toBeUndefined();
  });

  it.each([
    { name: "remove", op: removeZulipReaction, msg: "Emoji 'bogus' does not exist" },
    { name: "add", op: addZulipReaction, msg: "Invalid emoji name" },
  ])("still reports non-idempotent $name errors", async ({ name, op, msg }) => {
    await expect(op(reactionClient({ result: "error", msg }), ref)).rejects.toThrow(`Zulip ${name} reaction failed: ${msg}`);
  });
});

describe("Zulip message flags", () => {
  it("updates a safe batch without replacing unrelated message flags", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ result: "success" }),
    );
    const client = createZulipClient({
      baseUrl: "https://zulip.example.test/",
      email: "bot@example.test",
      apiKey: "secret",
      fetchImpl,
    });

    await updateZulipMessageFlags(client, {
      messageIds: [101, "102"],
      flag: "read",
      op: "add",
    });

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    const body = new URLSearchParams(String(init?.body));
    expect(url).toBe("https://zulip.example.test/api/v1/messages/flags");
    expect(body.get("messages")).toBe("[101,102]");
    expect(body.get("flag")).toBe("read");
    expect(body.get("op")).toBe("add");
  });

  it("rejects invalid or empty batches before requesting Zulip", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const client = createZulipClient({
      baseUrl: "https://zulip.example.test/",
      email: "bot@example.test",
      apiKey: "secret",
      fetchImpl,
    });

    await expect(updateZulipMessageFlags(client, {
      messageIds: ["103oops"],
      flag: "read",
      op: "add",
    })).rejects.toThrow("Invalid messageId");
    await expect(updateZulipMessageFlags(client, {
      messageIds: [],
      flag: "read",
      op: "add",
    })).rejects.toThrow("At least one messageId is required");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("coalesces concurrent read updates and deduplicates message ids", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ result: "success" }),
    );
    const client = createZulipClient({
      baseUrl: "https://zulip.example.test/",
      email: "bot@example.test",
      apiKey: "secret",
      fetchImpl,
    });
    const batcher = createZulipReadBatcher(client);

    await Promise.all([
      batcher.markRead("104"),
      batcher.markRead(105),
      batcher.markRead("104"),
    ]);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0] ?? [];
    const body = new URLSearchParams(String(init?.body));
    expect(body.get("messages")).toBe("[104,105]");
  });
});


describe("event long-poll cancellation", () => {
  it("aborts an in-flight fetch without retrying and removes its signal listener", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const signal = init!.signal!;
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
      return jsonResponse({ result: "success", events: [] });
    });
    const client = createZulipClient({ baseUrl: "https://zulip.example.test", email: "bot@example.test", apiKey: "test-key", fetchImpl });
    const polling = getZulipEventsWithRetry(client, { queueId: "queue-1", lastEventId: 0, signal: controller.signal });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(polling).rejects.toThrow("Aborted");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("removes the long-poll abort listener after a successful request", async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ result: "success", events: [] }));
    const client = createZulipClient({ baseUrl: "https://zulip.example.test", email: "bot@example.test", apiKey: "test-key", fetchImpl });
    await getZulipEventsWithRetry(client, { queueId: "queue-1", lastEventId: 0, signal: controller.signal });
    expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0][1]);
  });
});
