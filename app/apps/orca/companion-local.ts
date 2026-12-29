/** Phone tasks about this phone and its layout, and the two that only read or type for a chat. */
import { text, type Block, type TaskFactory } from "./companion";
import { DEFAULT_PREFERENCES, SECTION_LABELS, SECTIONS, type ListWidth, type Preferences, type Section, type TextSize } from "./preferences";
import type { OpeningPreference } from "./conversation";
import type { JournalItem } from "./protocol/wire";

const OPENINGS: Record<OpeningPreference, string> = { resume: "Resume where I was", latest: "Always latest", request: "Latest request" };
const SIZES: Record<TextSize, string> = { compact: "Compact", standard: "Standard", large: "Large" };
const WIDTHS: Record<ListWidth, string> = { narrow: "Narrow", balanced: "Balanced", wide: "Wide" };
const options = <T extends string>(labels: Record<T, string>) => (Object.keys(labels) as T[]).map((value) => ({ value, label: labels[value] }));

export const layoutTask: TaskFactory = (page) => {
  const { layout } = page.options;
  let edit = layout.saved(), trying = false;
  const same = () => JSON.stringify({ ...edit, version: 0 }) === JSON.stringify({ ...layout.saved(), version: 0 });
  const set = (patch: Partial<Preferences>) => { edit = { ...edit, ...patch }; if (trying) layout.trial(edit); page.options.changed(); };
  const move = (section: Section, by: number) => {
    const order = [...edit.order], at = order.indexOf(section);
    order.splice(at, 1);
    order.splice(at + by, 0, section);
    set({ order });
  };
  return {
    close: () => layout.trial(),
    blocks: () => {
      const saved = layout.saved(), applied = layout.applied();
      const status = !same() ? "Changes not saved yet" : applied === saved.version ? "In use on the glasses" : "Saved. The glasses will use it when Orca is next open there.";
      return [
        text(trying && !same() ? "Showing on the glasses now. Not saved yet." : status, "strong"),
        { kind: "choice", id: "home", label: "Start on", value: edit.home, options: options(SECTION_LABELS), pick: (value) => set({ home: value as Section }) },
        { kind: "choice", id: "opening", label: "Open a chat at", value: edit.opening, options: options(OPENINGS), pick: (value) => set({ opening: value as OpeningPreference }) },
        { kind: "choice", id: "size", label: "Text size", value: edit.size, options: options(SIZES), pick: (value) => set({ size: value as TextSize }) },
        { kind: "choice", id: "list", label: "List width", value: edit.list, options: options(WIDTHS), pick: (value) => set({ list: value as ListWidth }) },
        { kind: "switch", id: "hosts", label: "Computer names in lists", on: edit.hosts, set: (hosts) => set({ hosts }) },
        { kind: "switch", id: "thinking", label: "Shared thinking", on: edit.thinking, set: (thinking) => set({ thinking }) },
        { kind: "switch", id: "expand", label: "Always expand tools", on: edit.alwaysExpand, set: (alwaysExpand) => set({ alwaysExpand }) },
        text(edit.order.map((section) => SECTION_LABELS[section]).join(", "), undefined, "Order"),
        ...SECTIONS.filter((section) => edit.order.indexOf(section) > 0).map((section): Block => ({ kind: "button", id: "up-" + section, label: `Move ${SECTION_LABELS[section]} earlier`, run: () => move(section, -1) })),
        { kind: "switch", id: "try", label: "Try it on the glasses", on: trying, set: (on) => { trying = on; layout.trial(on ? edit : undefined); page.options.changed(); } },
        { kind: "button", id: "save", label: "Save", primary: true, disabled: same(), run: () => { layout.save({ ...edit, version: saved.version + 1 }); edit = layout.saved(); trying = false; layout.trial(); page.options.changed(); } },
        { kind: "button", id: "undo", label: "Undo changes", disabled: same(), run: () => { edit = layout.saved(); if (trying) layout.trial(edit); page.options.changed(); } },
        { kind: "button", id: "defaults", label: "Back to defaults", run: () => set({ ...DEFAULT_PREFERENCES, version: edit.version }) },
      ];
    },
  };
};

export const computersTask: TaskFactory = (page) => {
  const { computers } = page.options;
  return { blocks: () => {
    const list = computers.list();
    return [
      ...(list.length ? [] : [text("No computer is paired. In Orca on your computer, open Settings, then Mobile, and show the pairing code.")]),
      { kind: "button", id: "pair", label: "Pair a computer", primary: true, run: () => computers.pair() },
      ...list.flatMap((entry): Block[] => [text(`Fingerprint ${entry.fingerprint}`, "dim", entry.label),
        { kind: "button", id: "forget-" + entry.id, label: `Forget ${entry.label}`, confirm: `Forget ${entry.label} on this phone? To revoke this phone as well, open Orca’s Mobile settings on that computer.`, run: () => { computers.forget(entry.id); page.options.changed(); } }]),
      ...(page.options.openLayout ? [{ kind: "button" as const, id: "layout", label: "Glasses layout", run: () => page.options.openLayout!() }] : []),
    ];
  } };
};

export const typeTask: TaskFactory = (page) => {
  let draft = page.task.text ?? "";
  return { blocks: () => [
    { kind: "input", id: "text", hint: "Reply", value: draft, lines: true, changed: (value) => { draft = value; } },
    { kind: "button", id: "use", label: "Use on the glasses", primary: true, run: () => { page.options.answer({ action: "done", text: draft }); page.options.leave(); } },
    text("Nothing is sent until you choose Send on the glasses.", "dim"),
  ] };
};

/** One tool call in full, or the exact patch it made. */
export const toolTask: TaskFactory = (page) => {
  let item: JournalItem | undefined;
  return {
    load: async () => { ({ item } = await page.call("agentSession.item", { sessionId: page.task.session, itemId: page.task.item })); },
    blocks: () => {
      if (!item) return [];
      const { body } = item;
      if (body.kind === "diff") return [text(body.path, "strong", "The agent’s patch"), ...patchLines(body.patch.head), ...cut(body.patch.truncated)];
      if (body.kind !== "tool-call") return [text("This is no longer a tool result.")];
      const input = typeof body.input === "string" ? body.input : JSON.stringify(body.input, null, 2);
      return [text(body.name, "strong", body.state), ...(input ? [text(input, "code", "Input")] : []),
        ...(body.output ? [text(body.output.head, "code", "Output"), ...cut(body.output.truncated)] : [text("It has no output")])];
    },
  };
};

const cut = (truncated: boolean): Block[] => truncated ? [text("The computer kept only this much.", "dim")] : [];

function patchLines(patch: string): Block[] {
  return patch.split("\n").map((line) => text(line, line.startsWith("+") && !line.startsWith("+++") ? "added" : line.startsWith("-") && !line.startsWith("---") ? "removed" : "code"));
}
