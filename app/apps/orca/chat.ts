/**
 * The transcript, and the bar of controls beneath it that never scrolls away.
 *
 * Each row can take focus. While following, the newest content stays in view;
 * any move back in time holds the view on a row and a character within it, so
 * streaming, paging and a change of text size leave the same words in place.
 */
import type { GrayImage, UiFont } from "../../graphics/image";
import { truncateText, wrapText } from "../../graphics/textwrap";
import type { Conversation, Row } from "./conversation";
import { deliveryLabel, worthShowing, type PendingWrite } from "./delivery";
import type { Preferences } from "./preferences";
import { headerBottom, paintFocus, paintHeader, Shade, type OrcaInput, type Screen, type Surface } from "./screen";

export type ChatOptions = {
  conversation: Conversation;
  heading(): { title: string; context: string };
  speaker(): string;
  preferences(): Preferences;
  /** Messages sent from this phone, whether or not the host shows them yet. */
  writes(): PendingWrite[];
  /** One line above the controls: a lost connection, an unconfirmed reply. */
  notice(): string | undefined;
  replyLabel(): string;
  backLabel: string;
  reply(): void;
  more(): void;
  request(itemId: string): void;
  older(): void;
  load(itemId: string): void;
  inspect(itemId: string): void;
  closed(): void;
};

export const BAR = { Reply: 0, Latest: 1, More: 2, Back: 3 } as const;
const BAR_LAST = BAR.Back;
const PAGE_SHARE = 0.75;
const ROW_GAP = 3;
const BAR_PAD = 3;
const INDENT = 10;
const FOLDED = "+ ";
const OPENED = "− ";
const OLDER_KEY = "older";
const GAP_KEY = "gap";
const LOAD = "/load";
const PHONE = "/phone";
const OWN_PREFIX = "orca:";

type EntryKind = "older" | "gap" | "row" | "load" | "phone";
type Entry = { key: string; kind: EntryKind; row?: Row; y: number; height: number };
type Line = { text: string; x: number; y: number; font: UiFont; value: number; row?: string; at: number; rule?: boolean };
type Layout = { entries: Entry[]; lines: Line[]; height: number };

export class Chat implements Screen {
  /** The focused control, while focus is in the bar. */
  bar?: number;
  private cache?: { key: string; layout: Layout };

  constructor(readonly options: ChatOptions) {}

  closed(): void { this.options.closed(); }
  private get conversation(): Conversation { return this.options.conversation; }

  /** The focused row, or row action, while focus is in the transcript. */
  focused(surface: Surface): string | undefined { return this.bar === undefined ? this.focusEntry(this.layout(surface))?.key : undefined; }

  labels(): string[] {
    const { position } = this.conversation;
    const unread = this.conversation.unread(this.options.preferences().thinking);
    return [this.options.replyLabel(), position.following ? "Following ↓" : unread ? `${unread} new ↓` : "Latest ↓", "More", this.options.backLabel];
  }

  input(input: OrcaInput, _at: number, surface: Surface): boolean {
    if (this.bar !== undefined) return this.barInput(input);
    if (input === "back") return false;
    const layout = this.layout(surface), room = this.room(surface);
    const entry = this.focusEntry(layout);
    if (input === "select") { this.activate(entry); return true; }
    if (!entry) {
      if (input === "down") this.bar = BAR.Reply;
      else this.focusOn(layout, layout.entries.length - 1, this.scrollTop(layout, room), room);
      return true;
    }
    const index = layout.entries.indexOf(entry), top = this.scrollTop(layout, room), bottom = top + room;
    const step = Math.floor(room * PAGE_SHARE);
    if (input === "down") {
      if (entry.y + entry.height > bottom) this.settle(layout, Math.min(top + step, entry.y + entry.height - room), room);
      else if (index === layout.entries.length - 1) { this.follow(); this.bar = BAR.Reply; }
      else this.focusOn(layout, index + 1, top, room);
    } else if (entry.y < top) this.settle(layout, Math.max(top - step, entry.y), room);
    else if (index === 0) this.bar = BAR.Reply;
    else this.focusOn(layout, index - 1, top, room);
    return true;
  }

  private barInput(input: OrcaInput): boolean {
    const bar = this.bar!;
    if (input === "back") this.bar = undefined;
    else if (input === "down") this.bar = Math.min(BAR_LAST, bar + 1);
    else if (input === "up") this.bar = bar === 0 ? undefined : bar - 1;
    else if (bar === BAR.Reply) this.options.reply();
    else if (bar === BAR.Latest) { this.follow(); this.bar = undefined; }
    else if (bar === BAR.More) this.options.more();
    else { this.bar = undefined; return false; }
    return true;
  }

  private follow(): void {
    this.conversation.follow();
    this.conversation.missingAnchor = false;
  }

  private activate(entry: Entry | undefined): void {
    const { conversation } = this, row = entry?.row;
    if (entry?.kind === "older") { conversation.hold(); this.options.older(); }
    else if (entry?.kind === "load") this.options.load(row!.id);
    else if (entry?.kind === "phone") this.options.inspect(row!.id);
    else if (entry?.kind === "row" && row!.kind === "tool") conversation.toggle(row!.id, this.options.preferences().alwaysExpand);
    else if (entry?.kind === "row" && row!.kind === "request") this.options.request(row!.id);
    else this.bar = BAR.Reply;
  }

  private focusEntry(layout: Layout): Entry | undefined {
    const { focus, following } = this.conversation.position;
    if (!focus) return undefined;
    const index = layout.entries.findIndex((entry) => entry.key === focus);
    // Followed content has moved on past the row that had focus.
    if (following && index !== layout.entries.length - 1) return undefined;
    if (index >= 0) return layout.entries[index];
    // A finished action such as Load full output gives focus back to its tool.
    return layout.entries.find((entry) => entry.row && focus.startsWith(entry.row.id + "/"));
  }

  private focusOn(layout: Layout, index: number, top: number, room: number): void {
    const entry = layout.entries[index];
    if (!entry) { this.bar = BAR.Reply; return; }
    const { conversation } = this, last = index === layout.entries.length - 1;
    let next = top;
    if (entry.y < top) next = Math.max(entry.y, entry.y + entry.height - room);
    else if (entry.y + entry.height > top + room) next = Math.min(entry.y, entry.y + entry.height - room);
    if (last && next + room >= layout.height) this.follow();
    else conversation.hold();
    conversation.position = { ...conversation.position, focus: entry.key };
    if (!conversation.position.following) this.settle(layout, next, room);
  }

  private settle(layout: Layout, top: number, room: number): void {
    const { conversation } = this;
    conversation.hold();
    const scroll = Math.max(0, Math.min(top, layout.height - room));
    const line = layout.lines.find((entry) => entry.y >= scroll && entry.row !== undefined);
    conversation.missingAnchor = false;
    conversation.position = { ...conversation.position, anchor: line && { id: line.row!, at: line.at, above: line.y - scroll } };
  }

  private scrollTop(layout: Layout, room: number): number {
    const end = Math.max(0, layout.height - room);
    const { following, anchor } = this.conversation.position;
    if (following || !anchor) return end;
    let lines = layout.lines.filter((line) => line.row === anchor.id);
    if (!lines.length) {
      // Hidden thinking has no line of its own; the next row that shows stands in for it.
      const rows = this.conversation.rows(), from = rows.findIndex((row) => row.id === anchor.id);
      const next = from < 0 ? undefined : rows.slice(from).find((row) => layout.entries.some((entry) => entry.row?.id === row.id));
      if (!next) return from < 0 ? 0 : end;
      lines = layout.lines.filter((line) => line.row === next.id).slice(0, 1);
    }
    const line = lines.reduce((best, entry) => entry.at <= anchor.at && entry.at >= best.at ? entry : best);
    return Math.max(0, Math.min(end, line.y - (anchor.above ?? 0)));
  }

  private noticeHeight({ fonts }: Surface): number { return this.options.notice() ? fonts.small.lineHeight : 0; }
  private barHeight({ fonts }: Surface): number { return fonts.small.lineHeight + BAR_PAD * 2; }
  private room(surface: Surface): number {
    const { viewport } = surface;
    return viewport.height - viewport.padding.bottom - headerBottom(surface) - this.barHeight(surface) - this.noticeHeight(surface);
  }

  private layout(surface: Surface): Layout {
    const { conversation, options } = this, preferences = options.preferences(), writes = options.writes();
    const { viewport, fonts } = surface;
    const key = JSON.stringify([conversation.version, conversation.hasOlder, conversation.loadingOlder, conversation.missingAnchor, conversation.loaded, conversation.position.open,
      preferences.thinking, preferences.alwaysExpand, options.speaker(), viewport.width, fonts.body.lineHeight, fonts.small.lineHeight, writes.map((write) => [write.id, deliveryLabel(write)])]);
    if (this.cache?.key !== key) this.cache = { key, layout: this.build(surface, preferences, writes) };
    return this.cache.layout;
  }

  private build({ viewport, fonts }: Surface, preferences: Preferences, writes: PendingWrite[]): Layout {
    const { conversation } = this, { body, small } = fonts;
    const width = viewport.width - viewport.padding.left - viewport.padding.right;
    const entries: Entry[] = [], lines: Line[] = [];
    let y = 0;
    const entry = (key: string, kind: EntryKind, row: Row | undefined, draw: () => void) => {
      const start = y;
      draw();
      y += ROW_GAP;
      entries.push({ key, kind, row, y: start, height: y - start });
    };
    /** Wrapped text whose lines know which character of the row they start at. */
    const paragraph = (text: string, base: number, font: UiFont, value: number, x: number, row?: string) => {
      let from = 0;
      for (const wrapped of wrapText(font, text, width - x, { breakLongWords: true })) {
        const found = wrapped ? text.indexOf(wrapped.trim(), from) : -1;
        const at = found < 0 ? from : found;
        lines.push({ text: wrapped, x, y, font, value, row, at: base + at });
        from = found < 0 ? from : found + wrapped.trim().length;
        y += font.lineHeight;
      }
    };
    const single = (text: string, font: UiFont, value: number, x: number, row?: string, at = 0) => {
      lines.push({ text: truncateText(font, text, width - x), x, y, font, value, row, at });
      y += font.lineHeight;
    };

    if (conversation.missingAnchor) entry(GAP_KEY, "gap", undefined, () => paragraph("Your place is no longer in the saved history. This is the nearest that is.", 0, small, Shade.Dim, 0));
    if (conversation.hasOlder) entry(OLDER_KEY, "older", undefined, () => single(conversation.loadingOlder ? "Loading earlier messages…" : "Load earlier messages", small, Shade.Dim, 0));

    const receipts = new Map<string, PendingWrite>();
    for (const write of writes) {
      const submission = conversation.submissions.find((item) => item.clientMessageId === write.id || item.queuedMessageId === write.id);
      receipts.set(OWN_PREFIX + (submission?.clientMessageId ?? write.id), write);
    }
    const rows = conversation.rows().filter((row) => preferences.thinking || row.kind !== "thinking");
    let speaker = "";
    const label = (name: string, row: string, first: boolean) => {
      if (name === speaker) return;
      if (!first && name === "You") { lines.push({ text: "", x: 0, y, font: small, value: Shade.Rule, at: -1, rule: true }); y += ROW_GAP; }
      speaker = name;
      single(name, small, Shade.Dim, 0, row, -1);
    };

    for (const row of rows) {
      const receipt = receipts.get(row.id);
      receipts.delete(row.id);
      const first = entries.length === 0;
      if (row.kind !== "tool") {
        entry(row.id, "row", row, () => {
          if (row.kind === "user") { speaker = ""; label("You", row.id, first); speaker = "You"; if (receipt && worthShowing(receipt)) single(deliveryLabel(receipt), small, Shade.Dim, 0, row.id, -1); }
          else if (row.kind === "assistant") label(this.options.speaker(), row.id, first);
          else if (row.kind === "thinking") label("Thinking", row.id, first);
          else if (row.kind === "terminal") label("Terminal", row.id, first);
          else speaker = "";
          if (row.kind === "request") paragraph(`Asks: ${row.text} · ${row.outcome}`, 0, body, Shade.Strong, 0, row.id);
          else paragraph(row.text, 0, body, row.kind === "thinking" || (row.kind === "status" && !row.failed) ? Shade.Dim : row.kind === "user" ? Shade.Strong : Shade.Text, row.kind === "thinking" ? INDENT : 0, row.id);
        });
        continue;
      }
      speaker = "";
      const open = conversation.isOpen(row.id, preferences.alwaysExpand);
      const heading = (open ? OPENED : FOLDED) + row.text;
      const outcome = row.outcome ? ` · ${row.outcome}` : "";
      if (!open) {
        // The outcome matters more than the end of a long command.
        entry(row.id, "row", row, () => single(truncateText(body, heading, Math.max(width / 2, width - body.measureText(outcome))) + outcome, body, row.failed ? Shade.Strong : Shade.Text, 0, row.id));
        continue;
      }
      const full = conversation.full.get(row.id);
      const output = full?.text ?? row.output?.head ?? "";
      entry(row.id, "row", row, () => {
        paragraph(heading + (row.failed || row.running ? outcome : ""), 0, body, Shade.Strong, 0, row.id);
        if (output.trim()) paragraph(output.trimEnd(), heading.length, small, Shade.Text, INDENT, row.id);
        else single(row.running ? "No output yet" : "No output", small, Shade.Dim, INDENT, row.id, heading.length);
      });
      if (row.output?.truncated && full?.state !== "ready") {
        const text = full?.state === "loading" ? "Loading…" : full?.state === "failed" ? `Retry · ${full.error}` : `Load all ${row.outcome}`;
        entry(row.id + LOAD, "load", row, () => paragraph(text, heading.length + output.length, body, Shade.Text, INDENT, row.id));
      }
      if (row.output) entry(row.id + PHONE, "phone", row, () => single("Inspect on phone", body, Shade.Text, INDENT, row.id, heading.length + output.length + 1));
    }

    // What this phone sent and the host has not shown yet.
    for (const [id, write] of receipts) {
      if (conversation.submissions.some((item) => OWN_PREFIX + item.clientMessageId === id && item.dispatchState === "accepted")) continue;
      entry(id, "row", { id, kind: "user", text: write.text, sequence: Number.MAX_SAFE_INTEGER }, () => {
        speaker = "";
        label("You", id, entries.length === 0);
        single(deliveryLabel(write), small, Shade.Strong, 0, id, -1);
        paragraph(write.text, 0, body, Shade.Text, 0, id);
      });
    }
    if (!entries.length) single(conversation.loaded ? "No messages yet" : conversation.streamProblem ? "Nothing to show" : "Loading…", body, Shade.Dim, 0);
    return { entries, lines, height: y };
  }

  paint(image: GrayImage, surface: Surface): void {
    const { viewport, fonts } = surface, { padding } = viewport;
    const { title, context } = this.options.heading();
    const top = paintHeader(image, surface, title, context);
    const layout = this.layout(surface), room = this.room(surface), scroll = this.scrollTop(layout, room);
    const inner = viewport.width - padding.left - padding.right;
    const entry = this.bar === undefined ? this.focusEntry(layout) : undefined;
    if (entry) {
      const from = Math.max(0, entry.y - scroll), to = Math.min(room, entry.y + entry.height - scroll);
      if (to > from) paintFocus(image, padding.left, top + from, inner, to - from);
    }
    for (const line of layout.lines) {
      const y = line.y - scroll;
      if (y < 0 || y + (line.rule ? 1 : line.font.lineHeight) > room) continue;
      if (line.rule) image.drawLine(padding.left, top + y, viewport.width - padding.right - 1, top + y, line.value);
      else image.drawText(line.font, padding.left + line.x, top + y, line.text, line.value);
    }
    const notice = this.options.notice();
    if (notice) image.drawText(fonts.small, padding.left, top + room, truncateText(fonts.small, notice, inner), Shade.Strong);
    this.paintBar(image, surface);
  }

  private paintBar(image: GrayImage, surface: Surface): void {
    const { viewport, fonts } = surface, { padding } = viewport, font = fonts.small;
    const labels = this.labels(), y = viewport.height - padding.bottom - this.barHeight(surface);
    const inner = viewport.width - padding.left - padding.right;
    const widths = labels.map((text) => font.measureText(text) + BAR_PAD * 4);
    const space = Math.max(0, Math.floor((inner - widths.reduce((sum, width) => sum + width, 0)) / (labels.length - 1)));
    let x = padding.left;
    image.drawLine(padding.left, y, viewport.width - padding.right - 1, y, Shade.Rule);
    labels.forEach((text, index) => {
      if (this.bar === index) paintFocus(image, x, y + 1, widths[index]!, this.barHeight(surface) - 1);
      image.drawText(font, x + BAR_PAD * 2, y + BAR_PAD, text, this.bar === index ? Shade.Strong : Shade.Dim);
      x += widths[index]! + space;
    });
  }
}
