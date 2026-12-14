export class ZulipTopicEngagement {
  private readonly deadlines = new Map<string, { deadline: number; openedAt: number }>();
  private readonly closedAt = new Map<string, number>();
  private readonly liveMessageIds = new Set<string>();

  claimLiveMessage(id: string): boolean {
    if (this.liveMessageIds.has(id)) return false;
    if (this.liveMessageIds.size >= 10000) {
      this.liveMessageIds.delete(this.liveMessageIds.values().next().value!);
    }
    this.liveMessageIds.add(id);
    return true;
  }

  private rememberClosure(key: string, now: number): void {
    const closedAt = Math.max(this.closedAt.get(key) ?? 0, now);
    this.closedAt.delete(key);
    if (this.closedAt.size >= 1000) this.closedAt.delete(this.closedAt.keys().next().value!);
    this.closedAt.set(key, closedAt);
  }

  private prune(now: number): void {
    for (const [key, { deadline }] of this.deadlines) {
      if (deadline <= now) {
        this.deadlines.delete(key);
        this.rememberClosure(key, deadline);
      }
    }
  }

  has(key: string, now = Date.now()): boolean {
    this.prune(now);
    return this.deadlines.has(key);
  }

  refresh(key: string, ttlMs: number, now = Date.now(), sentAt = now): void {
    this.prune(now);
    const closedAt = this.closedAt.get(key);
    // Zulip timestamps have second precision; message IDs disambiguate same-second redelivery.
    if (closedAt !== undefined && sentAt < Math.floor(closedAt / 1000) * 1000) return;
    const openedAt = this.deadlines.get(key)?.openedAt ?? now;
    this.deadlines.delete(key);
    if (this.deadlines.size >= 1000) {
      this.deadlines.delete(this.deadlines.keys().next().value!);
    }
    this.deadlines.set(key, { deadline: now + ttlMs, openedAt });
  }

  end(key: string, now = Date.now(), sentAt = now): void {
    this.prune(now);
    const window = this.deadlines.get(key);
    if (window && sentAt < Math.floor(window.openedAt / 1000) * 1000) return;
    this.deadlines.delete(key);
    this.rememberClosure(key, now);
  }
}
