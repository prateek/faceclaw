/**
 * What became of every write this phone sent. A write is saved here before it
 * is dispatched, so losing the answer, the connection or the whole app leaves
 * a record that blocks a second send until the host's own records settle it.
 * Nothing in this file sends a write.
 */
import type { QueuedMessage, Submission, WriteOutcome } from "./protocol/wire";

export type WriteKind = "message" | "launch";
export type DeliveryState =
  /** Dispatched, or about to be. After a restart this means the same as unconfirmed. */
  | "sending"
  /** The host's answer never came. */
  | "unconfirmed"
  | "queued"
  | "received"
  /** The host has it, and its agent refused it. That is proof, so nothing is locked. */
  | "rejected";

export type PendingWrite = {
  id: string; hostId: string;
  /** The conversation, or for a launch the workspace, this write is for. */
  target: string; kind: WriteKind;
  text: string; timing?: "queue" | "steer"; sentAt: number;
  state: DeliveryState;
  /** A read-only lookup is under way. */
  checking?: boolean;
  /** Its answer was lost at some point, so the proof that followed is worth showing. */
  doubted?: boolean;
  /** What the last lookup established, for the Status screen. */
  note?: string;
};

export type LedgerStore = { load(): string; save(value: string): void };

/** Settled rows stay briefly so the transcript can show them until the host's own row arrives. */
const SETTLED_KEPT = 20;

export class DeliveryLedger {
  private writes: PendingWrite[] = [];

  constructor(private readonly store: LedgerStore, private readonly changed: () => void = () => {}) {
    try {
      const saved = JSON.parse(store.load() || "[]");
      if (Array.isArray(saved)) this.writes = saved.map((write) => ({ ...write, checking: false,
        ...(write.state === "sending" ? { state: "unconfirmed", doubted: true } : {}) }));
    } catch { this.writes = []; }
  }

  /** Save first, dispatch second. Throws, and nothing may be sent, when it cannot be saved. */
  begin(write: Omit<PendingWrite, "state">): PendingWrite {
    if (this.blocking(write.hostId, write.target)) throw Error("An earlier message is still unconfirmed");
    const entry: PendingWrite = { ...write, state: "sending" };
    this.writes.push(entry);
    try { this.persist(); }
    catch (error) { this.writes.pop(); throw error; }
    this.changed();
    return entry;
  }

  /** The write that forbids another one to this target. */
  blocking(hostId: string, target: string): PendingWrite | undefined {
    return this.writes.find((write) => write.hostId === hostId && write.target === target && (write.state === "sending" || write.state === "unconfirmed"));
  }

  for(hostId: string, target: string): PendingWrite[] {
    return this.writes.filter((write) => write.hostId === hostId && write.target === target);
  }

  all(): readonly PendingWrite[] { return this.writes; }

  unconfirmed(hostId: string): PendingWrite[] {
    return this.writes.filter((write) => write.hostId === hostId && write.state === "unconfirmed");
  }

  settled(hostId: string): PendingWrite[] {
    return this.writes.filter((write) => write.hostId === hostId && write.state !== "unconfirmed" && write.state !== "sending");
  }

  /** Apply the answer to the dispatch itself. Returns true when the write is known not to have happened. */
  settle(id: string, outcome: WriteOutcome): boolean {
    const write = this.find(id);
    if (!write || write.state !== "sending") return false;
    if (outcome.kind === "refused" || outcome.kind === "not-sent") { this.remove(id); return true; }
    if (outcome.kind === "unknown") this.update(write, { state: "unconfirmed", note: outcome.message });
    else if (write.kind === "launch") this.update(write, { state: "received", note: undefined });
    else if (outcome.value?.queued?.messageId) this.update(write, { state: "queued", note: undefined });
    else if (outcome.value?.submission?.dispatchState === "rejected") { this.remove(id); return true; }
    else if (outcome.value?.clientMessageId === id && outcome.value?.submission?.dispatchState !== "unknown") this.update(write, { state: "received", note: undefined });
    else this.update(write, { state: "unconfirmed", note: "The answer did not name this message" });
    return false;
  }

  /**
   * Match the host's journal against what was sent. Only an exact operation id
   * counts. Text, time and absence prove nothing.
   */
  observe(hostId: string, target: string, submissions: readonly Submission[], queued: readonly QueuedMessage[]): void {
    for (const write of this.for(hostId, target)) {
      if (write.kind !== "message") continue;
      const submission = submissions.find((entry) => entry.clientMessageId === write.id || entry.queuedMessageId === write.id);
      const state: DeliveryState | undefined = queued.some((entry) => entry.messageId === write.id) ? "queued"
        : submission && (submission.dispatchState === "accepted" || (submission.dispatchState === "pending" && submission.clientMessageId === write.id)) ? "received" : undefined;
      if (submission?.dispatchState === "rejected") {
        if (write.state !== "rejected") this.update(write, { state: "rejected", checking: false, note: submission.reason ?? undefined });
      }
      else if (state && state !== write.state) this.update(write, { state, checking: false, note: undefined });
    }
  }

  checking(id: string): void { const write = this.find(id); if (write?.state === "unconfirmed") this.update(write, { checking: true }); }

  /** A finished lookup that proved nothing. The lock stays. */
  inconclusive(id: string, note: string): void {
    const write = this.find(id);
    if (write?.state === "unconfirmed") this.update(write, { checking: false, note });
  }

  /** A launch the host has since listed under the id this phone reserved for it. */
  launched(id: string): void { const write = this.find(id); if (write && write.kind === "launch") this.update(write, { state: "received", checking: false, note: undefined }); }

  /** Drop a write the host's transcript now shows, or one it has promised never to run. */
  remove(id: string): PendingWrite | undefined {
    const write = this.find(id);
    if (!write) return undefined;
    this.writes = this.writes.filter((entry) => entry !== write);
    this.persist();
    this.changed();
    return write;
  }

  forgetHost(hostId: string): void {
    this.writes = this.writes.filter((write) => write.hostId !== hostId);
    this.persist();
  }

  private find(id: string): PendingWrite | undefined { return this.writes.find((write) => write.id === id); }

  private update(write: PendingWrite, patch: Partial<PendingWrite>): void {
    Object.assign(write, patch, patch.state === "unconfirmed" ? { doubted: true } : {});
    this.persist();
    this.changed();
  }

  private persist(): void {
    const settled = this.writes.filter((write) => write.state === "queued" || write.state === "received" || write.state === "rejected");
    const dropped = new Set(settled.slice(0, Math.max(0, settled.length - SETTLED_KEPT)));
    this.writes = this.writes.filter((write) => !dropped.has(write));
    this.store.save(JSON.stringify(this.writes.map(({ checking: _checking, ...write }) => write)));
  }
}

/** Whether a write's state still tells the wearer something its message doesn't. */
export function worthShowing(write: PendingWrite): boolean { return write.state !== "received" || write.doubted === true; }

/** The words a wearer sees for a write's state. */
export function deliveryLabel(write: PendingWrite): string {
  if (write.kind === "launch" && write.state === "sending") return "Starting…";
  if (write.kind === "launch" && write.state === "unconfirmed") return "Start unconfirmed. Don’t start another.";
  switch (write.state) {
    case "sending": return "Sending…";
    case "unconfirmed": return write.checking ? "Checking delivery… Don’t resend." : "Reply unconfirmed. Don’t resend.";
    case "queued": return "Queued once";
    case "received": return "Received once";
    case "rejected": return "Not delivered. The agent refused it.";
  }
}
