import { ActionBar, Button, Dialogs, Frame, Image, ImageSource, Label, Page, ScrollView, StackLayout, Switch, TextField, TextView, WrapLayout, type NavigatedData, type TapGestureEventData, type View } from "@nativescript/core";

import { base64 } from "@scure/base";

import type { Block, Companion } from "../apps/orca/companion";
import { createCompanion, isWaiting } from "../apps/orca/phone-companion";
import type { PhoneTask } from "../apps/orca/phone-task";

/**
 * The phone's Orca page: one task from the glasses, or the phone's own list of
 * computers and layout. It draws the blocks apps/orca/companion.ts gives it.
 * Built in code because every task has a different shape.
 */
class OrcaPage extends Page {
  /** The task on screen, so a repeat of it doesn't open twice. */
  orcaTask?: PhoneTask;
  private companion?: Companion;
  private readonly bar = new ActionBar();
  private readonly status = label("", "orca-status");
  private readonly body = new StackLayout();
  private shape = "";
  private updates: ((block: Block) => void)[] = [];

  constructor() {
    super();
    this.actionBar = this.bar;
    const content = new StackLayout(), scroll = new ScrollView();
    content.className = "settings-form";
    content.addChild(this.status);
    content.addChild(this.body);
    scroll.content = content;
    this.content = scroll;
    this.on("navigatedTo", (args) => this.open((args as NavigatedData).context as PhoneTask));
    this.on("navigatedFrom", (args) => { if ((args as NavigatedData).isBackNavigation) this.companion?.close(); });
  }

  private open(task: PhoneTask): void {
    if (this.companion || !task) { this.draw(); return; }
    this.orcaTask = task;
    this.companion = createCompanion(task, () => this.draw(), () => { Frame.topmost()?.goBack(); });
    this.bar.title = task.title;
    this.draw();
    void this.companion.refresh();
  }

  private draw(): void {
    const { companion } = this;
    if (!companion || companion.closed) return;
    const { task } = companion, blocks = companion.blocks();
    this.status.text = [companion.context, task.from && (isWaiting(task) ? `The glasses return to ${task.from}` : "The glasses have moved on. Nothing here changes what they show."), companion.busy ? "Working…" : companion.notice].filter(Boolean).join("\n");
    this.status.visibility = this.status.text ? "visible" : "collapse";
    const shape = JSON.stringify(blocks.map((block) => block.kind === "input" || block.kind === "page" ? [block.kind, block.id] : block.kind === "text" ? [block.kind, block.tone, !!block.label] : [block.kind, block.id]));
    if (shape !== this.shape) {
      this.shape = shape;
      this.body.removeChildren();
      this.updates = blocks.map((block) => { const { view, update } = build(block, companion); this.body.addChild(view); return update; });
    }
    blocks.forEach((block, index) => this.updates[index]!(block));
  }
}

type Built = { view: View; update(block: Block): void };

function build(first: Block, companion: Companion): Built {
  switch (first.kind) {
    case "text": {
      const box = new StackLayout(), title = first.label ? label("", "settings-form-hint") : undefined, value = label("", `orca-text orca-${first.tone ?? "plain"}`);
      if (title) box.addChild(title);
      box.addChild(value);
      return { view: box, update: (block) => { if (block.kind === "text") { value.text = block.text; if (title) title.text = block.label ?? ""; } } };
    }
    case "button": {
      const button = new Button();
      button.className = first.primary ? "orca-button orca-button-primary" : "orca-button";
      button.textWrap = true;
      let current = first;
      button.on("tap", () => { void confirmed(current.confirm, current.label).then((yes) => { if (yes && !companion.closed) current.run(); }); });
      return { view: button, update: (block) => { if (block.kind === "button") { current = block; button.text = block.label; button.isEnabled = !block.disabled && !companion.busy; } } };
    }
    case "input": {
      const field = first.lines ? new TextView() : new TextField();
      field.className = "orca-input";
      let current = first;
      field.on("textChange", () => current.changed(field.text ?? ""));
      return { view: field, update: (block) => { if (block.kind === "input") { current = block; field.hint = block.hint; field.accessibilityLabel = block.hint; if (field.text !== block.value) field.text = block.value; } } };
    }
    case "choice": {
      const button = new Button();
      button.className = "orca-button";
      button.textWrap = true;
      let current = first;
      button.on("tap", () => { void Dialogs.action({ title: current.label, actions: current.options.map((option) => option.label), cancelButtonText: "Cancel" }).then((picked) => {
        const option = current.options.find((candidate) => candidate.label === picked);
        if (option && !companion.closed) current.pick(option.value);
      }); });
      return { view: button, update: (block) => { if (block.kind === "choice") { current = block; button.text = `${block.label}: ${block.options.find((option) => option.value === block.value)?.label ?? "Choose"}`; button.isEnabled = !companion.busy; } } };
    }
    case "switch": {
      const row = new WrapLayout(), control = new Switch();
      let current = first;
      control.on("checkedChange", () => { if (control.checked !== current.on) current.set(control.checked); });
      control.accessibilityLabel = first.label;
      row.className = "settings-form-row";
      row.addChild(control);
      row.addChild(label(first.label, "settings-form-label"));
      return { view: row, update: (block) => { if (block.kind === "switch") { current = block; if (control.checked !== block.on) control.checked = block.on; } } };
    }
    case "page": return buildPage(first);
  }
}

/** Where a scroll button turns the wheel, and how far, as shares of the page. */
const SCROLL_CENTRE = 0.5;
const SCROLL_SHARE = 0.6;

function buildPage(first: Extract<Block, { kind: "page" }>): Built {
  const box = new StackLayout(), image = new Image(), buttons = new WrapLayout();
  let current = first, shown: Uint8Array | undefined;
  image.stretch = "aspectFit";
  image.on("tap", (args) => {
    const { width, height } = image.getActualSize(), touch = args as TapGestureEventData;
    if (width > 0 && height > 0) current.tap(Math.round(touch.getX() / width * current.width), Math.round(touch.getY() / height * current.height));
  });
  for (const [name, direction] of [["Scroll up", -1], ["Scroll down", 1]] as const) {
    const button = new Button();
    button.text = name;
    button.className = "orca-button";
    button.on("tap", () => current.scroll(Math.round(current.width * SCROLL_CENTRE), Math.round(current.height * SCROLL_CENTRE), Math.round(direction * current.height * SCROLL_SHARE)));
    buttons.addChild(button);
  }
  box.addChild(image);
  box.addChild(buttons);
  return { view: box, update: (block) => {
    if (block.kind !== "page") return;
    current = block;
    if (shown === block.image) return;
    shown = block.image;
    image.src = ImageSource.fromBase64Sync(base64.encode(block.image));
  } };
}

function label(text: string, className: string): Label {
  const view = new Label();
  view.text = text;
  view.textWrap = true;
  view.className = className;
  return view;
}

function confirmed(question: string | undefined, action: string): Promise<boolean> {
  return question ? Dialogs.confirm({ title: action, message: question, okButtonText: action, cancelButtonText: "Cancel" }).then(Boolean) : Promise.resolve(true);
}

export function createPage(): Page { return new OrcaPage(); }
