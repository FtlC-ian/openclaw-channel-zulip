export class ZulipTopicEngagement {
  private readonly deadlines = new Map<string, number>();

  private prune(now: number): void {
    for (const [key, deadline] of this.deadlines) {
      if (deadline <= now) this.deadlines.delete(key);
    }
  }

  has(key: string, now = Date.now()): boolean {
    this.prune(now);
    return this.deadlines.has(key);
  }

  refresh(key: string, ttlMs: number, now = Date.now()): void {
    this.prune(now);
    this.deadlines.delete(key);
    if (this.deadlines.size >= 1000) {
      this.deadlines.delete(this.deadlines.keys().next().value!);
    }
    this.deadlines.set(key, now + ttlMs);
  }

  end(key: string): void {
    this.deadlines.delete(key);
  }
}
