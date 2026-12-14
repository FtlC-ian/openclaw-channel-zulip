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

  private rememberClosure(key: string, sentAt: number): void {
    const closedAt = Math.max(this.closedAt.get(key) ?? 0, sentAt);
    this.closedAt.delete(key);
    if (this.closedAt.size >= 1000) this.closedAt.delete(this.closedAt.keys().next().value!);
    this.closedAt.set(key, closedAt);
  }

  private prune(now: number): void {
    for (const [key, { deadline, openedAt }] of this.deadlines) {
      if (deadline <= now) {
        this.deadlines.delete(key);
        this.rememberClosure(key, openedAt);
      }
    }
  }

  has(key: string, now = Date.now()): boolean {
    this.prune(now);
    return this.deadlines.has(key);
  }

  refresh(key: string, ttlMs: number, now: number, sentAt: number): void {
    this.prune(now);
    const closedAt = this.closedAt.get(key);
    if (closedAt !== undefined && sentAt < closedAt) return;
    this.deadlines.delete(key);
    if (this.deadlines.size >= 1000) {
      this.deadlines.delete(this.deadlines.keys().next().value!);
    }
    this.deadlines.set(key, { deadline: now + ttlMs, openedAt: sentAt });
  }

  end(key: string, now: number, sentAt?: number): void {
    this.prune(now);
    const window = this.deadlines.get(key);
    if (window && sentAt !== undefined && sentAt < window.openedAt) return;
    this.deadlines.delete(key);
    const closedAt = sentAt ?? window?.openedAt;
    if (closedAt !== undefined) this.rememberClosure(key, closedAt);
  }
}
