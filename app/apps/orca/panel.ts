/**
 * A titled page of text and choices: menus, reviews, questions, receipts.
 *
 * Focus belongs to an action's identity and to what that action would act on,
 * never to a row number. When data changes under a focused action, the action
 * stays where it was, struck through, and pressing it only explains why.
 */
import type { GrayImage } from "../../graphics/image";
import { wrapText } from "../../graphics/textwrap";
import { headerBottom, paintFocus, paintHeader, Shade, strikeThrough, type OrcaInput, type Screen, type Surface } from "./screen";

export type Paragraph = { text: string; label?: string; strong?: boolean };
export type PanelAction = {
  id: string; label: string;
  /** Everything this action depends on: target, turn, revision, displayed content, connection. */
  binding?: string;
  /** It writes to a computer. Needs a press of its own, separate from the one that got here. */
  consequence?: boolean;
  /** Focused when the page opens. */
  first?: boolean;
  checked?: boolean;
  /** Shown but cannot be used, and why. */
  unavailable?: string;
  run?(): void;
};
export type PanelView = { title: string; context: string; body: Paragraph[]; actions: PanelAction[]; /** Why a focused action disappeared. */ expired?: string };
export type PanelOptions = { build(): PanelView; changed(): void; /** Up from the first choice, when that means something. */ above?(): void; closed?(): void; text?(text: string): void };

/** A press this soon after the page opened, or after the last press, is the same gesture still arriving. */
export const ARM_MS = 350;
const ROW_PAD = 3;
const PAGE_SHARE = 0.75;
const LABEL_INDENT = 10;
const DEFAULT_EXPIRED = "No longer available";

type Retired = { index: number; label: string; reason: string };
type Line = { text: string; value: number; x: number; y: number; small?: boolean; strike?: boolean };
type Layout = { lines: Line[]; boxes: { id: string; y: number; height: number }[]; height: number };

export class Panel implements Screen {
  private view: PanelView;
  private focus?: string;
  private binding?: string;
  private retired?: Retired;
  private notice = "";
  private scroll = 0;
  /** Reading the text above the choices; undefined until the first layout says whether it all fits. */
  private reading?: boolean;
  private readyAt: number;

  constructor(private readonly options: PanelOptions, openedAt: number) {
    this.view = options.build();
    this.readyAt = openedAt + ARM_MS;
    this.focusOn(this.preferred());
  }

  get current(): PanelView { return this.view; }
  get focused(): string | undefined { return this.retired ? undefined : this.focus; }
  get retirement(): string | undefined { return this.retired?.reason; }
  get message(): string { return this.notice; }

  private preferred(): PanelAction | undefined { return this.view.actions.find((action) => action.first) ?? this.view.actions[0]; }
  private focusOn(action: PanelAction | undefined): void { this.focus = action?.id; this.binding = action?.binding; this.retired = undefined; }

  /** Move focus after the page's own state changed, such as a finished dictation. */
  select(id: string, at: number): void {
    this.view = this.options.build();
    this.focusOn(this.view.actions.find((action) => action.id === id) ?? this.preferred());
    this.reading = undefined;
    this.readyAt = at + ARM_MS;
  }

  refresh(): void {
    const before = this.view;
    this.view = this.options.build();
    if (this.retired || this.focus === undefined) return;
    const now = this.view.actions.find((action) => action.id === this.focus);
    if (now && now.binding === this.binding) return;
    const index = before.actions.findIndex((action) => action.id === this.focus);
    this.retired = { index: Math.max(0, index), label: before.actions[index]?.label ?? "", reason: now ? "This changed. Read it again." : this.view.expired ?? DEFAULT_EXPIRED };
  }

  text(text: string): void { this.options.text?.(text); }
  closed(): void { this.options.closed?.(); }

  input(input: OrcaInput, at: number, surface: Surface): boolean {
    // The press must meet the data as it is now, not as it was last painted.
    this.refresh();
    if (input === "back") return false;
    const { actions } = this.view;
    if (input === "select") {
      const early = at < this.readyAt;
      this.readyAt = Math.max(this.readyAt, at + ARM_MS);
      if (this.retired) { this.notice = this.retired.reason; return true; }
      if (this.reading) { this.reading = false; return true; }
      const action = actions.find((entry) => entry.id === this.focus);
      if (!action) return true;
      if (action.unavailable) { this.notice = action.unavailable; return true; }
      if (action.consequence && early) return true;
      this.notice = "";
      action.run?.();
      return true;
    }
    this.notice = "";
    const layout = this.layout(surface), room = this.room(surface);
    const step = Math.floor(room * PAGE_SHARE);
    const actionsTop = layout.boxes[0]?.y ?? layout.height;
    if (this.reading) {
      if (input === "up") this.scroll = Math.max(0, this.scroll - step);
      else if (this.scroll + room < actionsTop) this.scroll = Math.min(this.scroll + step, Math.max(0, layout.height - room));
      else this.reading = false;
      return true;
    }
    if (this.retired) {
      const index = this.retired.index + (input === "up" ? -1 : 0);
      this.focusOn(actions[Math.max(0, Math.min(actions.length - 1, index))]);
      return true;
    }
    const index = actions.findIndex((action) => action.id === this.focus);
    if (input === "up" && index <= 0) {
      if (layout.height > room && this.scroll > 0) this.reading = true;
      else this.options.above?.();
      return true;
    }
    this.focusOn(actions[Math.max(0, Math.min(actions.length - 1, index + (input === "up" ? -1 : 1)))]);
    return true;
  }

  private room({ viewport, fonts }: Surface): number {
    return viewport.height - viewport.padding.bottom - headerBottom({ viewport, fonts });
  }

  private layout({ viewport, fonts }: Surface): Layout {
    const width = viewport.width - viewport.padding.left - viewport.padding.right;
    const lines: Line[] = [], boxes: Layout["boxes"] = [];
    let y = 0;
    for (const paragraph of this.view.body) {
      if (paragraph.label) { lines.push({ text: paragraph.label, value: Shade.Dim, x: 0, y, small: true }); y += fonts.small.lineHeight; }
      for (const text of wrapText(fonts.body, paragraph.text, width, { breakLongWords: true })) {
        lines.push({ text, value: paragraph.strong ? Shade.Strong : Shade.Text, x: 0, y });
        y += fonts.body.lineHeight;
      }
      y += ROW_PAD * 2;
    }
    const rows: { id: string; label: string; strike?: boolean; note?: string }[] = this.view.actions.map((action) => ({
      id: action.id, label: (action.checked === undefined ? "" : action.checked ? "[x] " : "[ ] ") + action.label, note: action.unavailable ? "Unavailable" : undefined,
    }));
    if (this.retired) rows.splice(this.retired.index, 0, { id: RETIRED_ID, label: this.retired.label, strike: true, note: "Unavailable" });
    for (const row of rows) {
      const start = y;
      y += ROW_PAD;
      const full = row.note ? `${row.label} · ${row.note}` : row.label;
      for (const text of wrapText(fonts.body, full, width - LABEL_INDENT * 2, { breakLongWords: true })) {
        lines.push({ text, value: row.note ? Shade.Dim : Shade.Text, x: LABEL_INDENT, y, strike: row.strike });
        y += fonts.body.lineHeight;
      }
      y += ROW_PAD;
      boxes.push({ id: row.id, y: start, height: y - start });
    }
    return { lines, boxes, height: y };
  }

  paint(image: GrayImage, surface: Surface): void {
    const { viewport, fonts } = surface, { padding } = viewport;
    const top = paintHeader(image, surface, this.view.title, this.view.context);
    const layout = this.layout(surface);
    const noticeHeight = this.notice || this.retired ? fonts.small.lineHeight + ROW_PAD : 0;
    const room = viewport.height - padding.bottom - top - noticeHeight;
    const box = layout.boxes.find((entry) => entry.id === (this.retired ? RETIRED_ID : this.focus));
    // Text that doesn't fit is read from its top before any choice takes focus.
    if (this.reading === undefined) this.reading = layout.height > room && (layout.boxes[0]?.y ?? 0) > room;
    if (!this.reading && box) {
      if (box.y < this.scroll) this.scroll = box.y;
      if (box.y + box.height > this.scroll + room) this.scroll = box.y + box.height - room;
    }
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, layout.height - room)));
    if (!this.reading && box) paintFocus(image, padding.left, top + box.y - this.scroll, viewport.width - padding.left - padding.right, Math.min(box.height, room));
    for (const line of layout.lines) {
      const font = line.small ? fonts.small : fonts.body, y = line.y - this.scroll;
      if (y < 0 || y + font.lineHeight > room) continue;
      image.drawText(font, padding.left + line.x, top + y, line.text, line.value);
      if (line.strike) strikeThrough(image, font, padding.left + line.x, top + y, line.text, line.value);
    }
    if (noticeHeight) image.drawText(fonts.small, padding.left, viewport.height - padding.bottom - fonts.small.lineHeight, this.notice || this.retired!.reason, Shade.Strong);
    else if (this.scroll + room < layout.height) image.drawText(fonts.small, viewport.width - padding.right - fonts.small.measureText("▼"), viewport.height - padding.bottom - fonts.small.lineHeight, "▼", Shade.Strong);
  }
}

const RETIRED_ID = " retired";
