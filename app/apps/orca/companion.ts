/**
 * The phone's side of one task handed over by the glasses, as a list of blocks
 * for a page to draw. Each task reads its target from the computer itself, and
 * re-reads it before every write; what the glasses last showed is never
 * trusted. NativeScript-free, so the same code runs against a real host in tests.
 */
import type { DeliveryView, PhoneAnswer } from "./handoff";
import type { PhoneTask } from "./phone-task";
import type { Preferences } from "./preferences";
import type { OrcaRpc } from "./protocol/rpc";
import { settle, type WriteOutcome } from "./protocol/wire";
import { changesTask } from "./companion-changes";
import { accessTask, automationTask, deliveryTask, quotaTask, terminalTask } from "./companion-recovery";
import { computersTask, layoutTask, toolTask, typeTask } from "./companion-local";
import { newWorkspaceTask, previewTask } from "./companion-workspace";

export type Tone = "strong" | "code" | "added" | "removed" | "dim";
export type Block =
  | { kind: "text"; text: string; label?: string; tone?: Tone }
  /** `confirm`: the question asked first, naming what will happen and where. */
  | { kind: "button"; id: string; label: string; run(): void; confirm?: string; primary?: boolean; disabled?: boolean }
  | { kind: "input"; id: string; hint: string; value: string; lines?: boolean; changed(value: string): void }
  | { kind: "choice"; id: string; label: string; value: string; options: { value: string; label: string }[]; pick(value: string): void }
  | { kind: "switch"; id: string; label: string; on: boolean; set(on: boolean): void }
  /** A live page. Taps and scrolls are given in the page's own pixels. */
  | { kind: "page"; id: string; image: Uint8Array; width: number; height: number; tap(x: number, y: number): void; scroll(x: number, y: number, dy: number): void };

export type Computer = { id: string; label: string; fingerprint: string };
export type CompanionOptions = {
  task: PhoneTask;
  connect(): Promise<OrcaRpc>;
  changed(): void;
  answer(answer: Omit<PhoneAnswer, "id" | "at">): void;
  /** Leave the page. The glasses go back to what they showed. */
  leave(): void;
  delivery(write: string): DeliveryView | undefined;
  layout: { saved(): Preferences; save(next: Preferences): void; trial(next?: Preferences): void; applied(): number | undefined };
  computers: { list(): Computer[]; pair(): void; forget(id: string): void };
  /** Open Glasses layout, when this page was opened from the phone rather than for the glasses. */
  openLayout?(): void;
};

export type TaskView = { load?(): Promise<void>; blocks(): Block[]; close?(): void };
export type TaskFactory = (page: Companion) => TaskView;

const TASKS: Record<PhoneTask["kind"], TaskFactory> = {
  pair: computersTask, layout: layoutTask, tool: toolTask, type: typeTask, changes: changesTask, workspace: newWorkspaceTask, "new-workspace": newWorkspaceTask,
  preview: previewTask, quota: quotaTask, access: accessTask, automation: automationTask, terminal: terminalTask, delivery: deliveryTask,
};

export const UNCONFIRMED = "No answer came back, so this may have happened. What is below was read afterwards.";
const CHANGED = "This changed since you read it, so nothing was done. Read it again.";

export class Companion {
  readonly task: PhoneTask;
  /** The result of the last action, or why the page has nothing to show. */
  notice = "";
  busy = false;
  closed = false;
  private readonly view: TaskView;
  private connection?: Promise<OrcaRpc>;

  constructor(readonly options: CompanionOptions) {
    this.task = options.task;
    this.view = TASKS[options.task.kind](this);
  }

  get title(): string { return this.task.title; }
  get context(): string { return this.task.host ?? ""; }
  blocks(): Block[] { return this.view.blocks(); }

  async rpc(): Promise<OrcaRpc> {
    this.connection ??= this.options.connect();
    try { return await this.connection; }
    catch (error) { this.connection = undefined; throw error; }
  }
  async call(method: string, params: object = {}): Promise<any> { return (await this.rpc()).call(method, params); }

  /** The connection dropped. The next read makes another. */
  lost(): void { this.connection = undefined; if (!this.closed) { this.notice = `${this.task.host ?? "The computer"} disconnected`; this.options.changed(); } }

  async refresh(): Promise<void> {
    if (!this.view.load || this.busy) return;
    await this.during(async () => { this.notice = ""; await this.view.load!(); });
  }

  /**
   * One write. `guard` re-reads the target and says whether it is still what
   * the person was looking at. The page is read again whatever the outcome.
   */
  async write(guard: () => Promise<boolean>, send: () => Promise<any>, done: string | ((value: any) => string)): Promise<WriteOutcome | undefined> {
    if (this.busy) return undefined;
    let outcome: WriteOutcome | undefined;
    await this.during(async () => {
      if (!await guard()) this.notice = CHANGED;
      else {
        outcome = await settle(send());
        this.notice = outcome.kind === "done" ? typeof done === "string" ? done : done(outcome.value) : outcome.kind === "unknown" ? UNCONFIRMED
          : outcome.kind === "refused" ? outcome.message || "This computer refused" : "Not sent. This phone was offline.";
      }
      await this.view.load?.();
    });
    return outcome;
  }

  private async during(work: () => Promise<void>): Promise<void> {
    this.busy = true;
    this.options.changed();
    try { await work(); }
    catch (error) { this.notice ||= reason(error); }
    this.busy = false;
    if (!this.closed) this.options.changed();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.view.close?.();
    void this.connection?.then((rpc) => rpc.close(), () => {});
  }
}

export function reason(error: unknown): string {
  const detail = (error as { detail?: string })?.detail;
  return detail || (error instanceof Error ? error.message : "Something went wrong");
}
export const text = (value: string, tone?: Tone, label?: string): Block => ({ kind: "text", text: value, tone, label });
export function branchName(ref: string | undefined): string { return (ref ?? "").replace(/^refs\/heads\//, ""); }
