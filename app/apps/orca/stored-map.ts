/** A small map kept as JSON in storage, dropping its least recently set entries. */
const FLUSH_MS = 1_000;

export class StoredMap<T> {
  private readonly entries: Map<string, T>;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly store: { load(): string; save(value: string): void }, private readonly kept: number) {
    let saved: [string, T][] = [];
    try { const value = JSON.parse(store.load() || "[]"); if (Array.isArray(value)) saved = value; } catch { /* Unreadable: start empty. */ }
    this.entries = new Map(saved);
  }

  get(key: string): T | undefined { return this.entries.get(key); }

  set(key: string, value: T | undefined): void {
    this.entries.delete(key);
    if (value !== undefined) this.entries.set(key, value);
    for (const oldest of this.entries.keys()) { if (this.entries.size <= this.kept) break; this.entries.delete(oldest); }
    this.timer ??= setTimeout(() => this.flush(), FLUSH_MS);
  }

  removeWhere(match: (key: string) => boolean): void {
    for (const key of [...this.entries.keys()]) if (match(key)) this.entries.delete(key);
    this.flush();
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.store.save(JSON.stringify([...this.entries]));
  }
}
