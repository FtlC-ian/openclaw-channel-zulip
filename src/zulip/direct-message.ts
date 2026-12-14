import type { ZulipMessage } from "./client.js";

/** The recipient stored in DM bindings; group targets contain canonical Zulip user IDs. */
export function parseZulipGroupRecipient(recipient: string): number[] | undefined {
  if (!recipient.startsWith("group:")) return undefined;
  const parts = recipient.slice("group:".length).split(",");
  if (parts.some(part => !/^[1-9]\d*$/u.test(part) || !Number.isSafeInteger(Number(part)))) {
    throw new Error("Invalid Zulip group DM target; expected user IDs");
  }
  const ids = [...new Set(parts.map(Number))].sort((a, b) => a - b);
  if (ids.length < 2) throw new Error("A Zulip group DM requires at least two recipients");
  return ids;
}

export function resolveZulipDirectConversation(
  message: ZulipMessage,
  bot: { id: string; email?: string },
): { recipient: string; userIds: number[] } {
  const members = Array.isArray(message.display_recipient)
    ? message.display_recipient
    : typeof message.display_recipient === "string"
      ? message.display_recipient.split(",").map(id => ({ id: Number(id), email: "", is_bot: false }))
      : [];
  const userIds = [...new Set(members.filter(member =>
    String(member.id) !== bot.id &&
    (!bot.email || member.email?.toLowerCase() !== bot.email.toLowerCase()) &&
    !member.is_bot && Number.isSafeInteger(member.id) && member.id > 0,
  ).map(member => member.id))].sort((a, b) => a - b);
  return {
    recipient: userIds.length > 1 ? `group:${userIds.join(",")}` : message.sender_email?.trim() || String(message.sender_id ?? ""),
    userIds: userIds.length > 1 ? userIds : [Number(message.sender_id)],
  };
}
