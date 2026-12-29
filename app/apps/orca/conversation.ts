/**
 * One conversation as the wearer reads it: the host's journal merged from
 * history pages and the live stream, and where in it they are. Rows keep the
 * host's item ids, so a position survives streaming, paging and reconnects.
 */
import { isRequest, messageText, type ItemBody, type JournalItem, type Payload, type QueuedMessage, type RunningTurn, type Submission } from "./protocol/wire";

export type RowKind = "user" | "assistant" | "thinking" | "tool" | "request" | "status" | "terminal" | "gap";
export type Row = {
  id: string; kind: RowKind; text: string;
  /** Tools: the folded line's outcome. */
  outcome?: string; failed?: boolean; running?: boolean;
  /** Tools: what opening shows. */
  output?: Payload;
  /** Which speaker's block this row belongs to; a change draws a rule. */
  turn?: string;
  sequence: number;
};

export type OpeningPreference = "resume" | "latest" | "request";
export type Position = {
  following: boolean;
  /** A row near the top, the character starting one of its lines, and how far below the top edge that line is. */
  anchor?: { id: string; at: number; above?: number };
  /** Tools the wearer opened or closed themselves; the rest follow the layout preference. */
  open: Record<string, boolean>;
  focus?: string;
  /** The newest item seen when the wearer stopped following, by id because an epoch renumbers sequences. */
  seen?: { id: string; sequence: number };
};
export type FullOutput = { state: "loading" | "ready" | "failed"; text?: string; error?: string };

const HISTORY_ITEMS_MAX = 600;
const OUTCOME_LINES = 3;
const BYTES_PER_KB = 1024;
const COUNTED: ReadonlySet<RowKind> = new Set(["user", "assistant", "tool", "request", "status"]);

export class Conversation {
  private items = new Map<string, JournalItem>();
  private epoch?: string;
  fence = 0;
  working = false;
  turn?: RunningTurn;
  queued: QueuedMessage[] = [];
  submissions: Submission[] = [];
  hasOlder = false;
  /** Why the newest content may be missing; undefined while the stream is live. */
  streamProblem?: string;
  loaded = false;
  loadingOlder = false;
  position: Position = { following: true, open: {} };
  /** Full text fetched for a truncated result, by row id. Never persisted. */
  readonly full = new Map<string, FullOutput>();
  /** Items this phone wrote; their own arrival is not news. */
  readonly own = new Set<string>();
  private cachedRows?: Row[];
  /** Bumped whenever rows change, so layouts can cache. */
  version = 0;

  constructor(readonly hostId: string, readonly sessionId: string) {}

  replace(page: any): void {
    if (page?.sessionId !== this.sessionId || !Array.isArray(page.items)) throw Error("Unsupported chat history");
    if (this.epoch !== undefined && this.epoch !== page.epoch) this.items.clear();
    const first = !this.loaded;
    this.epoch = page.epoch;
    // A fresh tail that doesn't reach what is already here leaves a hole. Older rows can be paged back in.
    const known = [...this.items.values()];
    if (known.length && page.items.length && page.hasOlder && !page.items.some((item: JournalItem) => this.items.has(item.itemId))) this.items.clear();
    this.merge(page.items, page.removedItemIds);
    if (first || this.items.size === page.items.length) this.hasOlder = page.hasOlder === true;
    this.loaded = true;
    this.streamProblem = undefined;
    this.state(page);
    this.reseat();
  }

  older(page: any): void {
    this.loadingOlder = false;
    if (page?.sessionId !== this.sessionId || page.epoch !== this.epoch || !Array.isArray(page.items)) throw Error("Chat history moved");
    this.merge(page.items, page.removedItemIds);
    this.hasOlder = page.hasOlder === true;
  }

  apply(event: any): void {
    if (event.page) this.replace(event.page);
    if (event.batch) {
      this.merge(event.batch.items ?? [], event.batch.removedItemIds);
      if (event.batch.submissions?.length) this.submissions = mergeById(this.submissions, event.batch.submissions, "clientMessageId");
    }
    this.state(event);
  }

  /** A CLI agent's pane: one row of raw screen text, never mistaken for messages. */
  terminal(text: string, live: boolean): void {
    this.loaded = true;
    this.streamProblem = live ? undefined : "This terminal has ended";
    if (this.cachedRows?.[0]?.text === text) return;
    this.cachedRows = [{ id: "terminal", kind: "terminal", text, sequence: 0 }];
    this.version++;
  }

  private state(event: any): void {
    if (Number.isSafeInteger(event.fence)) this.fence = event.fence;
    if (typeof event.working === "boolean") this.working = event.working;
    if ("latestTurn" in event) {
      const turn = event.latestTurn?.turn;
      this.turn = turn?.state === "running" ? { turnId: turn.turnId, state: turn.state } : undefined;
    }
    if (Array.isArray(event.queuedMessages)) this.queued = event.queuedMessages;
    if (Array.isArray(event.submissions)) this.submissions = mergeById(this.submissions, event.submissions, "clientMessageId");
  }

  private merge(items: readonly JournalItem[], removed: readonly string[] = []): void {
    for (const id of removed ?? []) this.items.delete(id);
    for (const item of items) {
      if (!item || typeof item.itemId !== "string" || !item.body) continue;
      const old = this.items.get(item.itemId);
      if (!old || old.revision <= item.revision) this.items.set(item.itemId, item);
    }
    if (this.items.size > HISTORY_ITEMS_MAX && this.position.following) {
      for (const item of this.sorted().slice(0, this.items.size - HISTORY_ITEMS_MAX)) this.items.delete(item.itemId);
      this.hasOlder = true;
    }
    this.cachedRows = undefined;
    this.version++;
  }

  private sorted(): JournalItem[] {
    return [...this.items.values()].sort((a, b) => a.sequence - b.sequence || (a.sequenceIndex ?? 0) - (b.sequenceIndex ?? 0));
  }

  oldest(): { epoch: string; sequence: number } | undefined {
    const first = this.sorted()[0];
    return first && this.epoch ? { epoch: this.epoch, sequence: first.sequence } : undefined;
  }

  item(id: string): JournalItem | undefined { return this.items.get(id); }

  /** Requests the journal still shows as waiting; the current-requests read is what may be answered. */
  waiting(): JournalItem[] { return this.sorted().filter((item) => isRequest(item.body) && item.body.resolution?.state === "pending"); }

  rows(): Row[] {
    if (!this.cachedRows) {
      this.cachedRows = this.sorted().flatMap((item) => { const row = toRow(item); return row ? [row] : []; });
    }
    return this.cachedRows;
  }

  /** The newest instruction and the newest answer, for a request's context. */
  lastExchange(): { user?: string; assistant?: string } {
    const rows = this.rows();
    const last = (kind: RowKind) => [...rows].reverse().find((row) => row.kind === kind)?.text;
    return { user: last("user"), assistant: last("assistant") };
  }

  // Reading position

  /** Stop following. Everything already here counts as seen; only later items are news. */
  hold(): void {
    if (!this.position.following) return;
    const last = this.rows()[this.rows().length - 1];
    this.position = { ...this.position, following: false, seen: last && { id: last.id, sequence: last.sequence } };
  }

  follow(): void { this.position = { following: true, open: this.position.open }; }

  unread(thinking = false): number {
    const { following, seen } = this.position;
    if (following || !seen) return 0;
    return this.rows().filter((row) => row.sequence > seen.sequence && (COUNTED.has(row.kind) || (thinking && row.kind === "thinking")) && !this.own.has(row.id)).length;
  }

  /** Apply an opening preference. Only an ordinary opening calls this; a return never does. */
  opened(preference: OpeningPreference): void {
    if (preference === "latest") this.follow();
    if (preference === "request") {
      const rows = this.rows();
      const request = [...rows].reverse().find((row) => row.kind === "user");
      if (!request) return this.follow();
      this.position = { ...this.position, following: true };
      this.hold();
      this.position = { ...this.position, anchor: { id: request.id, at: 0 }, focus: request.id };
    }
  }

  isOpen(id: string, always = false): boolean { return this.position.open[id] ?? always; }
  toggle(id: string, always = false): void {
    this.hold();
    this.position = { ...this.position, open: { ...this.position.open, [id]: !this.isOpen(id, always) }, focus: id };
  }

  private reseat(): void {
    const { seen, anchor } = this.position;
    const again = seen && this.rows().find((row) => row.id === seen.id);
    if (seen && again) this.position = { ...this.position, seen: { id: seen.id, sequence: again.sequence } };
    if (anchor && !this.items.has(anchor.id)) this.missingAnchor = true;
    else this.missingAnchor = false;
  }
  /** The held row is not in the retained history: say so rather than show another place as if it were this one. */
  missingAnchor = false;
}

function mergeById<T>(old: readonly T[], next: readonly T[], key: keyof T): T[] {
  const merged = new Map(old.map((entry) => [entry[key], entry]));
  for (const entry of next) merged.set(entry[key], entry);
  return [...merged.values()];
}

function toRow(item: JournalItem): Row | null {
  const base = { id: item.itemId, sequence: item.sequence, turn: item.turnScope?.turnItemId };
  const body = item.body;
  switch (body.kind) {
    case "message": {
      const text = messageText(body.blocks);
      if (!text) return null;
      if (body.role === "reasoning") return { ...base, kind: "thinking", text };
      return { ...base, kind: body.role === "user" ? "user" : "assistant", text };
    }
    case "tool-call": {
      const running = body.state !== "completed" && body.state !== "failed";
      const failed = body.state === "failed" || (body.exitCode ?? 0) !== 0;
      return { ...base, kind: "tool", text: toolTitle(body.name, body.input), running, failed, output: body.output,
        outcome: running ? "running" : [failed ? (body.exitCode ? `failed, exit ${body.exitCode}` : "failed") : "", outputSummary(body.output)].filter(Boolean).join(" · ") };
    }
    case "diff":
      return { ...base, kind: "tool", text: "Edited " + body.path, output: body.patch, outcome: patchSummary(body.patch) };
    case "approval":
    case "question":
      return { ...base, kind: "request", text: requestTitle(body), outcome: resolutionLabel(body) };
    case "status":
      return { ...base, kind: "status", text: body.text, failed: body.tone === "error" };
    case "turn":
      return body.state === "interrupted" ? { ...base, kind: "status", text: "Stopped" }
        : body.state === "failed" ? { ...base, kind: "status", text: "Turn failed", failed: true } : null;
    default:
      return null;
  }
}

function toolTitle(name: string, input: any): string {
  const subject = input && typeof input === "object" ? input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.query ?? input.url ?? input.description : undefined;
  const text = Array.isArray(subject) ? subject.join(" ") : typeof subject === "string" ? subject : "";
  return text.trim().split("\n")[0] || name.replace(/_/g, " ");
}

function outputSummary(output?: Payload): string {
  if (!output || !output.byteLength) return "";
  const lines = output.head.trim().split("\n").filter((line) => line.trim());
  if (output.truncated) return `${Math.ceil(output.byteLength / BYTES_PER_KB)} KB`;
  return lines.length <= OUTCOME_LINES ? lines.join(" · ") : `${lines.length} lines`;
}

function patchSummary(patch: Payload): string {
  if (patch.truncated) return outputSummary(patch);
  const count = (mark: string) => patch.head.split("\n").filter((line) => line.startsWith(mark) && !line.startsWith(mark.repeat(3))).length;
  return `+${count("+")} −${count("-")}`;
}

export function requestTitle(body: Extract<ItemBody, { kind: "approval" | "question" }>): string {
  if (body.kind === "approval") return body.title;
  const count = body.questions?.length ?? 1;
  return count > 1 ? `${count} questions` : body.question;
}

export function resolutionLabel(body: Extract<ItemBody, { kind: "approval" | "question" }>): string {
  const { resolution } = body;
  if (resolution.state === "pending") return "waiting for you";
  if (resolution.state === "cancelled") return "withdrawn";
  if (body.kind === "question") return "answered";
  return body.options.find((option) => option.id === resolution.selectedOptionId)?.label ?? "answered";
}
