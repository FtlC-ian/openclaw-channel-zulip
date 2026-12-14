import { describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeLegacyZulipTarget, parseZulipTarget } from "./destination.js";
import {
  presentationToZulipWidgetContent,
  pollToZulipWidgetContent,
  resolveZulipWidgetContent,
  sendMessageZulip,
  sendPollZulip,
} from "./send.js";
import {
  runWithZulipQuestionDeliveryContext,
  zulipQuestionZformStore,
} from "./question-zform.js";

describe("presentationToZulipWidgetContent", () => {
  it("maps shared button payloads to Zulip zform widgets", () => {
    expect(
      presentationToZulipWidgetContent({
        blocks: [
          { type: "text", text: "Approval Request" },
          {
            type: "buttons",
            buttons: [
              { label: "Allow Once", action: { type: "command", command: "/approve req-1 allow-once" }, style: "success" },
              { label: "Deny", action: { type: "command", command: "/approve req-1 deny" }, style: "danger" },
            ],
          },
        ],
      }),
    ).toEqual({
      widget_type: "zform",
      extra_data: {
        type: "choices",
        heading: "Approval Request",
        choices: [
          {
            type: "multiple_choice",
            short_name: "Allow Once",
            long_name: "Allow Once",
            reply: "/approve req-1 allow-once",
          },
          {
            type: "multiple_choice",
            short_name: "Deny",
            long_name: "Deny",
            reply: "/approve req-1 deny",
          },
        ],
      },
    });
  });

  it("skips URL-only or missing-value buttons", () => {
    expect(
      presentationToZulipWidgetContent({
        blocks: [
          { type: "text", text: "Approval Request" },
          {
            type: "buttons",
            buttons: [
              { label: "Docs", action: { type: "url", url: "https://example.test/docs" } },
              { label: "Blank", action: { type: "callback", value: "   " } },
              { label: "Allow Once", action: { type: "command", command: "/approve req-1 allow-once" } },
            ],
          },
        ],
      }),
    ).toEqual({
      widget_type: "zform",
      extra_data: {
        type: "choices",
        heading: "Approval Request",
        choices: [
          {
            type: "multiple_choice",
            short_name: "Allow Once",
            long_name: "Allow Once",
            reply: "/approve req-1 allow-once",
          },
        ],
      },
    });
  });

  it("preserves callback values and the presentation heading", () => {
    expect(presentationToZulipWidgetContent({
      title: "Pick a topic",
      blocks: [{ type: "buttons", buttons: [
        { label: "Support", action: { type: "callback", value: "topic:support" } },
      ] }],
    })).toMatchObject({ extra_data: {
      heading: "Pick a topic",
      choices: [{ reply: "topic:support" }],
    } });
  });

  it("returns undefined when there are no buttons", () => {
    expect(presentationToZulipWidgetContent({ blocks: [{ type: "text", text: "hi" }] })).toBeUndefined();
  });
});

describe("pollToZulipWidgetContent", () => {
  it("maps generic polls to Zulip zform choices", () => {
    expect(
      pollToZulipWidgetContent({
        question: "Lunch?",
        options: ["Pizza", "Sushi", "  "],
        maxSelections: 2,
      }),
    ).toEqual({
      widget_type: "zform",
      extra_data: {
        type: "choices",
        heading: "Lunch?",
        poll: true,
        max_selections: 2,
        choices: [
          {
            type: "multiple_choice",
            short_name: "Pizza",
            long_name: "Pizza",
            reply: "Pizza",
          },
          {
            type: "multiple_choice",
            short_name: "Sushi",
            long_name: "Sushi",
            reply: "Sushi",
          },
        ],
      },
    });
  });
});

describe("normalizeLegacyZulipTarget", () => {
  it("converts raw stream-id topic targets into stream targets", () => {
    expect(normalizeLegacyZulipTarget("3:topic:polymarket")).toEqual({
      normalized: "stream:3:polymarket",
      convertedFromLegacy: true,
    });
  });

  it("leaves already-normalized targets alone", () => {
    expect(normalizeLegacyZulipTarget("stream:general:polymarket")).toEqual({
      normalized: "stream:general:polymarket",
      convertedFromLegacy: false,
    });
  });

  it("preserves leading and trailing whitespace in legacy topic names", () => {
    expect(normalizeLegacyZulipTarget("3:topic:  polymarket  ")).toEqual({
      normalized: "stream:3:  polymarket  ",
      convertedFromLegacy: true,
    });
  });

  it("does not auto-convert malformed dm-like targets", () => {
    expect(normalizeLegacyZulipTarget("user:user:user8@zlp.pubnerd.app")).toEqual({
      normalized: "user:user:user8@zlp.pubnerd.app",
      convertedFromLegacy: false,
    });
  });
});

describe("parseZulipTarget", () => {
  it.each([
    ["stream: 42 :  Release notes  ", "42", "  Release notes  "],
    ["# 42 /  Release notes  ", "42", "  Release notes  "],
    ["42:topic:  Release notes  ", "42", "  Release notes  "],
  ])("trims stream syntax but preserves topic whitespace for %s", (raw, stream, topic) => {
    expect(parseZulipTarget(raw)).toEqual({ kind: "stream", stream, topic });
  });
});

const sendState = vi.hoisted(() => {
  const sendZulipPrivateMessage = vi.fn(async () => ({ id: 9001 }));
  const sendZulipStreamMessage = vi.fn(async () => ({ id: 9002 }));
  return {
    runtime: {
      config: {},
      logging: {
        getChildLogger: () => ({ debug: vi.fn(), warn: vi.fn() }),
      },
      channel: {
        media: {
          readRemoteMediaBuffer: vi.fn(),
          saveMediaBuffer: vi.fn(),
        },
        text: {
          resolveMarkdownTableMode: vi.fn(() => "preserve"),
          convertMarkdownTables: vi.fn((text: string) => text),
        },
        activity: {
          record: vi.fn(),
        },
      },
    },
    account: {
      accountId: "default",
      apiKey: "test-key",
      email: "debbie-bot@zlp.pubnerd.app",
      baseUrl: "https://zlp.pubnerd.app",
      config: {},
    },
    sendZulipPrivateMessage,
    sendZulipStreamMessage,
  };
});

vi.mock("../runtime.js", () => ({
  getZulipRuntime: () => sendState.runtime,
}));

vi.mock("./accounts.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./accounts.js")>(),
  resolveZulipRuntimeAccount: vi.fn(async () => sendState.account),
}));

vi.mock("./client.js", () => ({
  createZulipClient: vi.fn(() => ({ authHeader: "Basic fake" })),
  normalizeZulipBaseUrl: vi.fn((url?: string) => url ?? ""),
  resolveZulipStreamId: vi.fn(async (_client, stream: string) => stream === "general" ? "4" : "5"),
  sendZulipPrivateMessage: sendState.sendZulipPrivateMessage,
  sendZulipStreamMessage: sendState.sendZulipStreamMessage,
  uploadZulipFile: vi.fn(async () => ({ url: "/user_uploads/test/report.pdf" })),
}));

describe("sendMessageZulip media and presentation", () => {
  it.each([
    ["host-loader", false], ["host-loader", true],
    ["remote-fallback", false], ["remote-fallback", true],
    ["host-managed", false], ["host-managed", true],
  ] as const)("preserves media ownership for %s (upload failure: %s)", async (source, fails) => {
    const { uploadZulipFile } = await import("./client.js");
    const sdk = await import("../sdk.js");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-upload-test-"));
    const managed = path.join(dir, "managed.pdf");
    await fs.writeFile(managed, "private media");
    const tmp = vi.spyOn(sdk, "resolvePreferredOpenClawTmpDir").mockReturnValue(dir);
    const loader = vi.spyOn(sdk, "loadOutboundMediaFromUrl").mockResolvedValue({
      buffer: Buffer.from("private media"), fileName: "report.pdf", contentType: "application/pdf", type: "document",
    });
    const media = sendState.runtime.channel.media;
    const save = media.saveMediaBuffer;
    if (source === "remote-fallback") Object.assign(media, { saveMediaBuffer: undefined });
    save.mockResolvedValueOnce({ path: managed });
    media.readRemoteMediaBuffer.mockResolvedValueOnce({ buffer: Buffer.from("private media"), contentType: "application/pdf" });
    const originalError = new Error("upload failed");
    let uploadedPath: string | undefined;
    vi.mocked(uploadZulipFile).mockImplementationOnce(async (_client, file) => {
      uploadedPath = file;
      expect(await fs.readFile(file, "utf8")).toBe("private media");
      if (fails) throw originalError;
      return { url: "/user_uploads/test/report.pdf" };
    });
    try {
      const send = sendMessageZulip("user:alice@example.test", "file", {
        cfg: {}, mediaUrl: "https://files.example.test/report.pdf",
        ...(source === "host-loader" ? { mediaAccess: {} } : {}),
      });
      if (fails) await expect(send).rejects.toBe(originalError);
      else await expect(send).resolves.toMatchObject({ messageId: "9001" });
      expect(uploadedPath).toBeDefined();
      if (source !== "host-managed") {
        await expect(fs.stat(uploadedPath!)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.stat(path.dirname(uploadedPath!))).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(await fs.readFile(managed, "utf8")).toBe("private media");
    } finally {
      tmp.mockRestore();
      loader.mockRestore();
      Object.assign(media, { saveMediaBuffer: save });
      save.mockReset();
      media.readRemoteMediaBuffer.mockReset();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  it.each(["outside", "traversal", "symlink", "no-roots", "disabled", "size"])("rejects local upload %s before uploading", async (scenario) => {
    const { uploadZulipFile } = await import("./client.js");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-security-"));
    const root = path.join(dir, "allowed");
    await fs.mkdir(root);
    await fs.writeFile(path.join(dir, "secret"), "secret");
    await fs.writeFile(path.join(root, "small"), "small");
    await fs.writeFile(path.join(root, "large"), Buffer.alloc(1024 * 1024 + 1));
    await fs.symlink(path.join(dir, "secret"), path.join(root, "link"));
    const mediaUrl = scenario === "traversal" ? root + "/../secret" : scenario === "symlink" ? path.join(root, "link") : scenario === "size" ? path.join(root, "large") : scenario === "disabled" ? path.join(root, "small") : path.join(dir, "secret");
    vi.mocked(uploadZulipFile).mockClear();
    Object.assign(sendState.account.config, { media: { localUploads: scenario !== "disabled", localRoots: scenario === "no-roots" ? [] : [root] }, mediaMaxMb: 1 });
    try {
      await expect(sendMessageZulip("user:alice@example.test", "file", {
        cfg: {}, mediaUrl,
      })).rejects.toThrow();
      expect(uploadZulipFile).not.toHaveBeenCalled();
    } finally {
      sendState.account.config = {};
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  it.each(["host", "account"])("uploads an in-root file with %s roots", async (source) => {
    const { uploadZulipFile } = await import("./client.js");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-security-"));
    const file = path.join(dir, "report.txt");
    await fs.writeFile(file, "report");
    const readFile = vi.fn((filePath: string) => fs.readFile(filePath));
    vi.mocked(uploadZulipFile).mockClear();
    Object.assign(sendState.account.config, source === "account" ? { media: { localRoots: [dir] } } : {});
    try {
      await sendMessageZulip("user:alice@example.test", "file", { cfg: {}, mediaUrl: file,
        mediaLocalRoots: source === "host" ? [dir] : [], mediaReadFile: readFile });
      expect(readFile).not.toHaveBeenCalled();
      expect(uploadZulipFile).toHaveBeenCalledOnce();
    } finally {
      sendState.account.config = {};
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  it("keeps the zform and binds reactions to the exact account and returned message ID", async () => {
    const { zulipApprovalReactions } = await import("./approval-reactions.js");
    const register = vi.spyOn(zulipApprovalReactions, "register").mockResolvedValue(undefined);
    try {
      await sendMessageZulip("user:alice@example.test", "Approval", {
        cfg: { channels: { zulip: { allowFrom: ["ian@test"] } } },
        channelData: { execApproval: { approvalId: "req-1", approvalKind: "exec", state: "pending", allowedDecisions: ["allow-once", "deny"] } },
        presentation: { blocks: [{ type: "buttons", buttons: [
          { label: "Allow once", action: { type: "command", command: "/approve req-1 allow-once" } },
          { label: "Deny", action: { type: "command", command: "/approve req-1 deny" } },
        ] }] },
      });
      expect(sendState.sendZulipPrivateMessage.mock.calls.at(-2)![1]).toMatchObject({
        content: expect.stringContaining("✅ = Allow once; ❌ = Deny"), widgetContent: undefined,
      });
      expect(sendState.sendZulipPrivateMessage.mock.calls.at(-1)![1]).toMatchObject({
        content: "Approval controls for req-1", widgetContent: { widget_type: "zform" },
      });
      expect(register).toHaveBeenCalledWith(expect.objectContaining({ accountId: "default", messageId: "9001", widgetMessageId: "9001", sourceText: expect.stringContaining("Authorized approvers") }));
      zulipApprovalReactions.clearAccount("default");
      await sendMessageZulip("user:alice@example.test", "Approval", {
        cfg: { channels: { zulip: { allowFrom: [] } } },
        channelData: { execApproval: { approvalId: "req-1", approvalKind: "exec", state: "pending", allowedDecisions: ["allow-once", "deny"] } },
        presentation: { blocks: [{ type: "buttons", buttons: [
          { label: "Allow once", action: { type: "command", command: "/approve req-1 allow-once" } },
          { label: "Deny", action: { type: "command", command: "/approve req-1 deny" } },
        ] }] },
      });
      const sent = sendState.sendZulipPrivateMessage.mock.calls.at(-1)![1];
      expect(sent.content).not.toContain("Authorized approvers can also react");
      expect(sent.widgetContent).toMatchObject({ widget_type: "zform" });
      expect(JSON.stringify(sent.widgetContent)).toContain("/approve req-1 allow-once");
    } finally { register.mockRestore(); zulipApprovalReactions.clearAccount("default"); }
  });
  it.each(["dm", "stream"])("keeps a successful %s approval prompt bound when its companion zform fails", async (kind) => {
    const { zulipApprovalReactions } = await import("./approval-reactions.js");
    const { buildApprovalPendingReplyPayload } = await import("openclaw/plugin-sdk/approval-runtime");
    const register = vi.spyOn(zulipApprovalReactions, "register").mockResolvedValue(undefined);
    const warn = vi.fn();
    const logger = vi.spyOn(sendState.runtime.logging, "getChildLogger").mockReturnValue({ debug: vi.fn(), warn });
    const send = kind === "dm" ? sendState.sendZulipPrivateMessage : sendState.sendZulipStreamMessage;
    const callsBefore = send.mock.calls.length;
    send.mockResolvedValueOnce({ id: 7101 }).mockRejectedValueOnce(new Error("companion refused"));
    const pending = buildApprovalPendingReplyPayload({ approvalId: "partial", approvalSlug: "partial", text: "Approval", allowedDecisions: ["allow-once", "deny"] });
    try {
      const result = await sendMessageZulip(kind === "dm" ? "user:alice@example.test" : "stream:general:general chat", pending.text!, {
        cfg: { channels: { zulip: { allowFrom: ["ian@test"] } } }, presentation: pending.presentation, channelData: pending.channelData,
      });
      expect(result.messageId).toBe("7101");
      expect(send.mock.calls.length - callsBefore).toBe(2);
      expect(send.mock.calls[callsBefore][1].widgetContent).toBeUndefined();
      expect(register).toHaveBeenCalledWith(expect.objectContaining({ messageId: "7101", widgetMessageId: undefined, sourceText: expect.stringContaining("Authorized approvers") }));
      expect(warn).toHaveBeenCalledWith("zulip approval companion delivery failed; retaining canonical prompt", expect.objectContaining({ messageId: "7101" }));
    } finally { register.mockRestore(); logger.mockRestore(); }
  });
  it.each([
    { reason: "unsupported-only decisions", allowedDecisions: ["allow-always"] as const, approvalReactions: undefined },
    { reason: "normalized emoji collisions", allowedDecisions: ["allow-once", "deny"] as const, approvalReactions: { approve: "check", deny: "✅" } },
  ])("preserves fallback controls without advertising inactive reactions for $reason", async ({ allowedDecisions, approvalReactions }) => {
    const { buildApprovalPendingReplyPayload } = await import("openclaw/plugin-sdk/approval-runtime");
    const { zulipApprovalReactions } = await import("./approval-reactions.js");
    const cfg = { channels: { zulip: { allowFrom: ["ian@test"], approvalReactions } } };
    const originalAccountConfig = sendState.account.config;
    sendState.account.config = cfg.channels.zulip;
    const pending = buildApprovalPendingReplyPayload({ approvalId: "inactive", approvalSlug: "inactive", text: "Approval", allowedDecisions: [...allowedDecisions] });
    try {
      await sendMessageZulip("user:alice@example.test", pending.text!, { cfg, channelData: pending.channelData, presentation: pending.presentation });
      const sent = sendState.sendZulipPrivateMessage.mock.calls.at(-1)![1];
      expect(sent.content).not.toContain("Authorized approvers can also react");
      expect(sent.widgetContent).toMatchObject({ widget_type: "zform" });
      for (const decision of allowedDecisions) expect(JSON.stringify(sent.widgetContent)).toContain(`/approve inactive ${decision}`);
      expect(await zulipApprovalReactions.command({ cfg, accountId: "default", senderId: "stranger@test", text: `/approve inactive ${allowedDecisions[0]}` })).toBe(true);
    } finally { sendState.account.config = originalAccountConfig; zulipApprovalReactions.clearAccount("default"); }
  });
  it("appends an already Zulip-hosted media URL to the message without re-uploading it", async () => {
    const { uploadZulipFile } = await import("./client.js");
    vi.mocked(uploadZulipFile).mockClear();
    await sendMessageZulip("stream:synthetic-stream:Canonical Topic", "media", {
      cfg: {},
      mediaUrl: "https://zlp.pubnerd.app/user_uploads/synthetic.png",
    });
    expect(sendState.sendZulipStreamMessage).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ content: "media\nhttps://zlp.pubnerd.app/user_uploads/synthetic.png" }),
    );
    expect(uploadZulipFile).not.toHaveBeenCalled();
  });

  it("uploads remote media through the bounded runtime buffer reader", async () => {
    sendState.runtime.channel.media.readRemoteMediaBuffer.mockResolvedValueOnce({
      buffer: Buffer.from("report"), contentType: "application/pdf",
    });
    sendState.runtime.channel.media.saveMediaBuffer.mockResolvedValueOnce({ path: "/managed/report.pdf" });
    await sendMessageZulip("stream:general:reports", "Report", {
      cfg: { agents: { defaults: { mediaMaxMb: 2 } } },
      mediaUrl: "https://files.example.test/report.pdf",
    });
    expect(sendState.runtime.channel.media.readRemoteMediaBuffer).toHaveBeenCalledWith({
      url: "https://files.example.test/report.pdf", maxBytes: 2 * 1024 * 1024,
    });
    expect(sendState.sendZulipStreamMessage).toHaveBeenLastCalledWith(expect.anything(),
      expect.objectContaining({ content: "Report\n/user_uploads/test/report.pdf" }));
  });

  it.each([
    { extraProse: false, title: undefined },
    { extraProse: true, title: undefined },
    { extraProse: false, title: "Dinner\u0085tonight" },
    { extraProse: true, title: "Dinner\u0085tonight" },
  ])("sends only presentation prose and a single poll (extra prose: $extraProse, title: $title)", async ({ extraProse, title }) => {
    sendState.sendZulipStreamMessage.mockClear();
    const original = sendState.account.config;
    sendState.account.config = { ...original, questions: { widget: "poll" } };
    const register = vi.spyOn(zulipQuestionZformStore, "register").mockReturnValue(true);
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    const pollContent = `/poll ${title ? "Dinner tonight: " : ""}Ian, what would you like for dinner? (tap one, or reply with your own answer)\n(1) Tacos: With salsa\n(2) Pizza`;
    try {
      await runWithZulipQuestionDeliveryContext({ authorizedSenderId: "alice@example.test",
        conversation: { kind: "stream", stream: "4", topic: "dinner" } }, () =>
        sendMessageZulip("stream:general:dinner", "Question for you:\nDinner\nIan, what would you like for dinner?\n1. Tacos\n2. Pizza\nOther: reply with your own answer.\nReply with the number, the option text, or your own answer.", {
          cfg: {}, channelData: { askUser: { questionId, optionValues: ["Tacos", "Pizza"] } },
          presentation: { title, blocks: [
            { type: "text", text: "Ian, what would you like\u001cfor dinner?" },
            { type: "text", text: "- Tacos: With salsa\n- Pizza\n\nReply with the number, the option text, or your own answer." },
            ...(extraProse ? [{ type: "text" as const, text: "The kitchen closes at nine." }] : []),
            { type: "buttons", buttons: [
              ...["Tacos", "Pizza"].map(optionValue => ({ label: optionValue,
                action: { type: "question" as const, questionId, optionValue } })),
              { label: "Other…", action: { type: "question", questionId, intent: "custom-input" } },
            ] },
          ] },
        }));
      expect(sendState.sendZulipStreamMessage.mock.calls.map(([, params]) => params)).toEqual([
        ...(extraProse ? [{ stream: "general", topic: "dinner", content: "The kitchen closes at nine.", credentialNotice: false }] : []),
        { stream: "general", topic: "dinner", content: pollContent, widgetContent: undefined, credentialNotice: false },
      ]);
      expect(register).toHaveBeenCalledWith(expect.objectContaining({ sourceText: pollContent }));
    } finally { sendState.account.config = original; register.mockRestore(); }
  });

  it.each([
    { extra: "uploaded media", widget: "poll", redirected: false, media: true },
    { extra: "routing notice", widget: "poll", redirected: true, media: false },
    { extra: "media and routing notice", widget: "poll", redirected: true, media: true },
    { extra: "media and routing notice", widget: "zform", redirected: true, media: true },
    { extra: "media and routing notice", widget: undefined, redirected: true, media: true },
  ] as const)("preserves $extra for $widget delivery", async ({ widget, redirected, media }) => {
    const original = sendState.account.config;
    sendState.account.config = { questions: { widget: widget ?? "poll" } };
    const register = vi.spyOn(zulipQuestionZformStore, "register").mockReturnValue(true);
    const convert = sendState.runtime.channel.text.convertMarkdownTables;
    convert.mockImplementation(text => text.replace("| Closing | 9pm |", "Closing: 9pm"));
    sendState.sendZulipPrivateMessage.mockClear();
    sendState.runtime.channel.media.readRemoteMediaBuffer.mockResolvedValueOnce({ buffer: Buffer.from("report") });
    sendState.runtime.channel.media.saveMediaBuffer.mockResolvedValueOnce({ path: "/managed/report.pdf" });
    const to = "user:alice@example.test";
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    const fallbackText = "Question for you:\nDinner?\n1. Tacos\n2. Pizza\nReply with the number or option text.";
    try {
      await runWithZulipQuestionDeliveryContext({ authorizedSenderId: "alice@example.test",
        conversation: { kind: "dm", recipient: "alice@example.test" } }, () => sendMessageZulip(to, fallbackText, {
        cfg: { channels: { zulip: { allowFrom: ["alice@example.test"] } } },
        ...(media ? { mediaUrl: "https://files.example.test/report.pdf" } : {}),
        ...(redirected ? { routingFallback: { reason: "missing-delivery-context" as const, requestedTarget: to,
          selectedAccountId: "default", destination: "user:owner@example.test", recipient: "bot-owner" as const } } : {}),
        channelData: {
          ...(widget ? { askUser: { questionId, optionValues: ["Tacos", "Pizza"] } } : {}),
        },
        ...(widget ? { presentation: { blocks: [
          { type: "text" as const, text: "Dinner?" },
          { type: "text" as const, text: "| Closing | 9pm |" },
          { type: "buttons" as const, buttons: ["Tacos", "Pizza"].map(optionValue => ({ label: optionValue,
            action: { type: "question" as const, questionId, optionValue } })) },
        ] } } : {}),
      }));
      const sends = sendState.sendZulipPrivateMessage.mock.calls.map(([, params]) => params);
      expect(sends).toHaveLength(widget === "poll" ? 2 : 1);
      expect(sends[0].to).toBe(redirected ? "owner@example.test" : "alice@example.test");
      if (media) expect(sends[0].content).toContain("/user_uploads/test/report.pdf");
      if (redirected) expect(sends[0].content).toContain("⚠️ **OpenClaw routing fallback**");
      if (widget === "poll") {
        expect(sends[0].content).toContain("Closing: 9pm");
        expect(sends[0].content).not.toMatch(/Question for you:|1\. Tacos|Reply with the number/);
        expect(sends[1]).toEqual({ to: sends[0].to, content: "/poll Dinner?\n(1) Tacos\n(2) Pizza", widgetContent: undefined, credentialNotice: false });
      } else {
        expect(sends[0].content).toContain(fallbackText);
        expect(sends[0].widgetContent).toEqual(widget === "zform" ? expect.objectContaining({ widget_type: "zform" }) : undefined);
      }
    } finally {
      sendState.account.config = original;
      register.mockRestore();
      convert.mockImplementation(text => text);
      sendState.runtime.channel.media.readRemoteMediaBuffer.mockReset();
      sendState.runtime.channel.media.saveMediaBuffer.mockReset();
    }
  });

  it("binds an ask_user widget to the exact sent stream rather than its reply context", async () => {
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    const register = vi.spyOn(zulipQuestionZformStore, "register").mockReturnValue(true);
    const askPayload = {
      text: "Where should this deploy?\n1. Staging\n2. Production",
      channelData: { askUser: { questionId, optionValues: ["Staging", "Production"] } },
      presentation: {
        blocks: [
          { type: "text" as const, text: "Where should this deploy?" },
          {
            type: "buttons" as const,
            buttons: [
              {
                label: "Staging",
                action: { type: "question" as const, questionId, optionValue: "Staging" },
              },
              {
                label: "Production",
                action: { type: "question" as const, questionId, optionValue: "Production" },
              },
            ],
          },
        ],
      },
    };

    await runWithZulipQuestionDeliveryContext(
      {
        authorizedSenderId: "alice@example.test",
        conversation: { kind: "stream", stream: "42", topic: "deploys" },
      },
      () => sendMessageZulip("stream:general:deploys", askPayload.text, {
        cfg: {},
        presentation: askPayload.presentation,
        channelData: askPayload.channelData,
      }),
    );

    const widget = sendState.sendZulipStreamMessage.mock.calls.at(-1)?.[1]?.widgetContent as {
      extra_data?: { choices?: Array<{ reply?: string }> };
    };
    expect(widget.extra_data?.choices?.map((choice) => choice.reply)).toEqual([
      expect.stringMatching(/^ocq1:[A-Za-z0-9_-]{22}:0$/u),
      expect.stringMatching(/^ocq1:[A-Za-z0-9_-]{22}:1$/u),
    ]);
    expect(JSON.stringify(widget)).not.toContain(questionId);
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "default",
        conversation: { kind: "stream", stream: "4", topic: "deploys" },
        deliveryConversation: { kind: "stream", stream: "general", topic: "deploys" },
        authorizedSenderId: "alice@example.test",
        sourceMessageId: "9002",
        sourceText: askPayload.text,
      }),
    );
    register.mockRestore();
  });

  it("does not send an unbindable question when canonical stream lookup fails", async () => {
    const { resolveZulipStreamId } = await import("./client.js");
    vi.mocked(resolveZulipStreamId).mockRejectedValueOnce(new Error("stream lookup failed"));
    const sendsBefore = sendState.sendZulipStreamMessage.mock.calls.length;
    const register = vi.spyOn(zulipQuestionZformStore, "register");
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    try {
      await expect(runWithZulipQuestionDeliveryContext({
        authorizedSenderId: "alice@example.test",
        conversation: { kind: "stream", stream: "42", topic: "deploys" },
      }, () => sendMessageZulip("stream:missing:deploys", "Choose one", {
        cfg: {},
        channelData: { askUser: { questionId, optionValues: ["One", "Two"] } },
        presentation: { blocks: [{ type: "buttons", buttons: [
          { label: "One", action: { type: "question", questionId, optionValue: "One" } },
          { label: "Two", action: { type: "question", questionId, optionValue: "Two" } },
        ] }] },
      }))).rejects.toThrow("stream lookup failed");
      expect(sendState.sendZulipStreamMessage).toHaveBeenCalledTimes(sendsBefore);
      expect(register).not.toHaveBeenCalled();
    } finally {
      register.mockRestore();
    }
  });

  it.each([
    {
      name: "a different DM recipient context for a sent DM",
      context: { kind: "dm" as const, recipient: "context@example.test" },
      target: "user:actual@example.test",
      expected: { kind: "dm" as const, recipient: "actual@example.test" },
      sourceMessageId: "9001",
    },
    {
      name: "stream context for a sent DM",
      context: { kind: "stream" as const, stream: "context", topic: "wrong" },
      target: "user:actual@example.test",
      expected: { kind: "dm" as const, recipient: "actual@example.test" },
      sourceMessageId: "9001",
    },
    {
      name: "DM context for a sent stream",
      context: { kind: "dm" as const, recipient: "context@example.test" },
      target: "stream:actual:real-topic",
      expected: { kind: "stream" as const, stream: "5", topic: "real-topic" },
      sourceMessageId: "9002",
    },
  ])("binds $name to the successful outbound destination", async ({ context, target, expected, sourceMessageId }) => {
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    const register = vi.spyOn(zulipQuestionZformStore, "register").mockReturnValue(true);
    const text = "Choose one\n1. One\n2. Two";

    await runWithZulipQuestionDeliveryContext(
      { authorizedSenderId: "alice@example.test", conversation: context },
      () =>
        sendMessageZulip(target, text, {
          cfg: {},
          channelData: { askUser: { questionId, optionValues: ["One", "Two"] } },
          presentation: {
            blocks: [
              { type: "text", text: "Choose one" },
              {
                type: "buttons",
                buttons: [
                  { label: "One", action: { type: "question", questionId, optionValue: "One" } },
                  { label: "Two", action: { type: "question", questionId, optionValue: "Two" } },
                ],
              },
            ],
          },
        }),
    );

    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({ conversation: expected, sourceMessageId }),
    );
    register.mockRestore();
  });

  it.each(["zform", "poll"] as const)("keeps unsupported ask_user shapes on text fallback with %s selected", async (widget) => {
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    const register = vi.spyOn(zulipQuestionZformStore, "register");
    const originalAccountConfig = sendState.account.config;
    sendState.account.config = { ...originalAccountConfig, questions: { widget } };
    const prompts = [
      "Select environments\n1. Staging\n2. Production\nReply with comma-separated option numbers or text, or your own answer.",
      "1. Environment?\nStaging or Production\n2. Region?\nEast or West\nReply by number or question id. Use a declared option where choices are fixed.",
      "What should we deploy?\nReply with your answer.",
    ];
    try {
      for (const text of prompts) {
        // Core omits presentation and optionValues for multi-select, multiple
        // questions and free-text prompts; only its fallback text is delivered.
        const sendsBefore = sendState.sendZulipPrivateMessage.mock.calls.length;
        await runWithZulipQuestionDeliveryContext({
          authorizedSenderId: "alice@example.test",
          conversation: { kind: "dm", recipient: "alice@example.test" },
        }, () => sendMessageZulip("user:alice@example.test", text, {
          cfg: {}, channelData: { askUser: { questionId } },
        }));
        expect(sendState.sendZulipPrivateMessage.mock.calls.length - sendsBefore).toBe(1);
        expect(sendState.sendZulipPrivateMessage).toHaveBeenLastCalledWith(
          expect.anything(), expect.objectContaining({ content: text, widgetContent: undefined }),
        );
      }
      expect(register).not.toHaveBeenCalled();
    } finally {
      sendState.account.config = originalAccountConfig;
      register.mockRestore();
    }
  });

  it("keeps eligible ask_user payloads text-first when no authorized reply context exists", async () => {
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    await sendMessageZulip("user:alice@example.test", "Choose one", {
      cfg: {},
      channelData: { askUser: { questionId, optionValues: ["One", "Two"] } },
      presentation: {
        blocks: [
          { type: "text", text: "Choose one" },
          {
            type: "buttons",
            buttons: [
              { label: "One", action: { type: "question", questionId, optionValue: "One" } },
              { label: "Two", action: { type: "question", questionId, optionValue: "Two" } },
            ],
          },
        ],
      },
    });
    expect(sendState.sendZulipPrivateMessage).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ content: "Choose one", widgetContent: undefined }),
    );
  });
});

describe("sendMessageZulip target parsing hardening", () => {
  it("rejects malformed dm-like targets instead of silently auto-correcting", async () => {
    await expect(
      sendMessageZulip("user:user:user8@zlp.pubnerd.app", "hello", {
        cfg: { channels: { zulip: {} } },
        accountId: "default",
      }),
    ).rejects.toThrow("Invalid Zulip direct-message target; expected an email address");
  });
});

describe("sendPollZulip", () => {
  it("sends generic polls through Zulip widget content", async () => {
    await sendPollZulip(
      "stream:general:lunch",
      {
        question: "Lunch?",
        options: ["Pizza", "Sushi"],
      },
      {
        cfg: { channels: { zulip: {} } },
        accountId: "default",
      },
    );

    expect(sendState.sendZulipStreamMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        stream: "general",
        topic: "lunch",
        content: "Lunch?",
        widgetContent: {
          widget_type: "zform",
          extra_data: expect.objectContaining({
            heading: "Lunch?",
            poll: true,
            choices: [
              expect.objectContaining({ reply: "Pizza" }),
              expect.objectContaining({ reply: "Sushi" }),
            ],
          }),
        },
      }),
    );
  });
});

describe("resolveZulipWidgetContent", () => {
  it("prefers shared presentation payloads when present", () => {
    expect(
      resolveZulipWidgetContent({
        presentation: {
          blocks: [
            { type: "text", text: "Approval Request" },
            {
              type: "buttons",
              buttons: [{ label: "Allow Once", action: { type: "command", command: "/approve req-1 allow-once" } }],
            },
          ],
        },
        channelData: {
          zulip: {
            widgetContent: {
              widget_type: "zform",
              extra_data: { type: "choices", heading: "wrong", choices: [] },
            },
          },
        },
      }),
    ).toMatchObject({ extra_data: { heading: "Approval Request", choices: [{ reply: "/approve req-1 allow-once" }] } });
  });

  it("falls back to channelData.zulip.widgetContent when presentation is absent", () => {
    expect(
      resolveZulipWidgetContent({
        channelData: {
          zulip: {
            widgetContent: {
              widget_type: "zform",
              extra_data: { type: "choices", heading: "From channelData", choices: [] },
            },
          },
          execApproval: { approvalId: "req-1" },
        },
      }),
    ).toEqual({
      widget_type: "zform",
      extra_data: { type: "choices", heading: "From channelData", choices: [] },
    });
  });

  it("ignores invalid array widgetContent from channelData", () => {
    expect(
      resolveZulipWidgetContent({
        channelData: {
          zulip: {
            widgetContent: [],
          },
        },
      }),
    ).toBeUndefined();
  });
});
