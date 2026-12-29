/**
 * The glasses client: a stack of screens over the paired computers. Every
 * screen that can write names its target by identity, and re-reads it when the
 * press arrives. Nothing here knows about workers, sockets or the phone's UI.
 */
import type { GrayImage } from "../../graphics/image";
import { Chat } from "./chat";
import { requestTitle, resolutionLabel, type Conversation } from "./conversation";
import { deliveryLabel, type DeliveryLedger } from "./delivery";
import { Home, type HomeFilter, type Target } from "./home";
import { isTerminal, type HostSession } from "./host-session";
import { eventNumber, NEEDS_YOU, type AgentRow, type BotItem } from "./inventory";
import { Panel, type Paragraph, type PanelAction, type PanelOptions, type PanelView } from "./panel";
import type { PhoneTask } from "./phone-task";
import type { Preferences } from "./preferences";
import type { OrcaInput, Screen, Surface } from "./screen";
import type { Answer, ItemBody, JournalItem, Option, Question, WriteOutcome } from "./protocol/wire";

export type Draft = { text: string; timing: "queue" | "steer" };
export type DraftStore = { load(key: string): Draft | undefined; save(key: string, draft: Draft | undefined): void };
export type ClientOptions = {
  hosts(): HostSession[];
  ledger: DeliveryLedger; drafts: DraftStore;
  preferences(): Preferences;
  now(): number;
  changed(): void;
  /** Open the system's voice dialog. Its text comes back through text(). */
  dictate(): void;
  phone(task: PhoneTask | undefined): void;
};

type Answers = { chosen: Map<string, string[]>; other: Map<string, string> };
type RequestBody = Extract<ItemBody, { kind: "approval" | "question" }>;
const BACK: Pick<PanelAction, "id" | "label"> = { id: "back", label: "Back" };
const SNOOZE_MS = 24 * 60 * 60 * 1000;
const CONTEXT_CHARS = 280;
const RUNS_SHOWN = 10;
const UNSUPPORTED_ANSWER = "Answer this one on the computer.";

export class OrcaClient {
  readonly home: Home;
  private readonly stack: Screen[];
  /** A result worth one line on the screen it is about, until the next input there. */
  private flash?: { text: string; on: Screen };
  private readonly answers = new Map<string, Answers>();
  /** Answers whose outcome never came, by request and the connection they went out on. */
  private readonly unanswered = new Map<string, number>();
  private task?: PhoneTask;
  /** From the clock, so an answer to an earlier run's task can't match one of this run's. */
  private tasks: number;
  private surface?: Surface;

  constructor(private readonly options: ClientOptions) {
    this.home = new Home({
      hosts: options.hosts, preferences: options.preferences, open: (target) => this.open(target), find: () => this.find(), notice: () => this.flashOn(this.home) ?? "",
      unconfirmed: () => options.hosts().flatMap((host) => options.ledger.unconfirmed(host.id)),
    });
    this.stack = [this.home];
    this.tasks = options.now();
  }

  get top(): Screen { return this.stack[this.stack.length - 1]!; }
  get depth(): number { return this.stack.length; }

  // The four inputs

  /** False: Back at the root, which leaves the app. */
  input(input: OrcaInput, at: number, surface: Surface): boolean {
    this.surface = surface;
    const { top } = this;
    if (this.flash?.on === top) this.flash = undefined;
    if (!top.input(input, at, surface)) {
      if (this.stack.length === 1) return false;
      if (this.top === top) this.pop();
    }
    this.options.changed();
    return true;
  }

  text(text: string): void { if (text.trim()) this.top.text?.(text.trim()); this.options.changed(); }

  refresh(): void { for (const screen of this.stack) screen.refresh?.(); }

  paint(image: GrayImage, surface: Surface): void { this.surface = surface; this.top.paint(image, surface); }

  private push(screen: Screen): void { this.stack.push(screen); }
  private pop(): void { this.stack.pop()?.closed?.(); this.top.refresh?.(); this.top.resumed?.(); }
  private popTo(screen: Screen): void { while (this.top !== screen && this.stack.length > 1) this.pop(); }
  close(): void { while (this.stack.length > 1) this.pop(); }

  private panel(options: Omit<PanelOptions, "changed">): Panel {
    const panel = new Panel({ ...options, changed: this.options.changed }, this.options.now());
    this.push(panel);
    return panel;
  }
  private back(): PanelAction { return { ...BACK, run: () => this.pop() }; }

  // Identity

  private host(id: string): HostSession | undefined { return this.options.hosts().find((host) => host.id === id); }
  private agent(hostId: string, target: string): AgentRow | undefined {
    return this.host(hostId)?.inventory.agents.find((row) => row.session === target || row.terminal === target || row.key === target);
  }
  private place(host: HostSession, row?: AgentRow): string { return row ? `${host.label} / ${row.workspace}` : host.label; }
  private name(host: HostSession, target: string): string { return this.agent(host.id, target)?.name ?? (host.threads.get(target)?.name || "Chat"); }
  private offline(host: HostSession): string | undefined { return host.online ? undefined : `${host.label} is offline`; }

  // Navigation

  open(target: Target): void {
    if (target.kind === "pair") return this.phone({ kind: "pair", title: "Pair a computer" });
    const host = this.host(target.hostId);
    if (!host) return;
    switch (target.kind) {
      case "agent": {
        const row = host.agent(target.key), id = row?.session ?? row?.terminal;
        if (id) this.chat(host, id);
        return;
      }
      case "thread": return this.chat(host, target.session);
      case "request": return this.pendingRequest(host, target.key);
      case "unconfirmed": return this.status(host, target.id);
      case "workspace": return this.workspace(host, target.id);
      case "shell": return this.shell(host, target.handle);
      case "bot": return this.bot(host, target.id);
      case "item": return this.item(host, target.botId, target.uid);
      case "automation": return void this.automation(host, target.id);
      case "access": {
        const request = host.inventory.access.find((entry) => entry.id === target.id);
        if (!request) return;
        const bot = host.inventory.bots.find((entry) => entry.id === request.botId)?.name ?? "a bot";
        this.panel({ build: () => ({ title: "Access request", context: host.label, body: [{ text: `${request.requester} asks to use ${bot}.`, strong: true }, { label: "From", text: `${request.source}, ${request.workspace}` },
          { text: "Decide on your phone. It stays pending until you do." }], actions: [{ id: "phone", label: "Review on phone", run: () => this.phone({ kind: "access", title: request.requester, access: request.id, bot: request.botId }, host) }, this.back()] }) });
      }
    }
  }

  /** Open a conversation. Only an ordinary opening applies the opening preference. */
  chat(host: HostSession, id: string, { ordinary = true, backLabel = "Back" } = {}): void {
    const conversation = host.open(id);
    let positioned = !ordinary;
    const position = () => {
      if (positioned || !conversation.loaded) return;
      positioned = true;
      conversation.opened(this.options.preferences().opening);
    };
    position();
    const chat: Chat = new Chat({
      conversation, preferences: this.options.preferences, backLabel,
      heading: () => ({ title: this.name(host, id), context: this.place(host, this.agent(host.id, id)) }),
      speaker: () => { position(); return speakerName(this.agent(host.id, id)?.agent ?? host.threads.get(id)?.agent ?? ""); },
      writes: () => this.options.ledger.for(host.id, id),
      notice: () => this.flashOn(chat) ?? this.notice(host, id, conversation),
      replyLabel: () => this.options.ledger.blocking(host.id, id) ? "Status" : this.agent(host.id, id)?.state === "paused" ? "Account" : "Reply",
      reply: () => this.reply(host, id),
      more: () => this.more(host, id, conversation),
      request: (itemId) => this.request(host, id, itemId),
      older: () => { void host.older(id).catch(() => this.say("Earlier messages could not be loaded", chat, this.name(host, id))); },
      load: (itemId) => { void host.fetchFull(id, itemId); },
      inspect: (itemId) => this.phone({ kind: "tool", title: this.name(host, id), session: id, item: itemId, workspace: this.agent(host.id, id)?.workspaceId }, host),
      closed: () => host.release(id),
    });
    this.push(chat);
  }

  private notice(host: HostSession, id: string, conversation: Conversation): string | undefined {
    const write = this.options.ledger.blocking(host.id, id);
    // While following, the message itself is in view and says so.
    if (write && write.state !== "sending" && !conversation.position.following) return deliveryLabel(write);
    if (!host.online) return `${host.label} is offline. This is the last it sent.`;
    return conversation.streamProblem;
  }

  private say(text: string, on: Screen = this.top, about = ""): void {
    this.flash = this.stack.includes(on) ? { text, on } : { text: about ? `${about}: ${text}` : text, on: this.home };
    this.options.changed();
  }
  private flashOn(screen: Screen): string | undefined { return this.flash?.on === screen ? this.flash.text : undefined; }

  // Commands for one conversation

  private more(host: HostSession, id: string, conversation: Conversation): void {
    const chat = this.top as Chat;
    this.panel({ build: (): PanelView => {
      const row = this.agent(host.id, id), epoch = String(host.epoch), offline = this.offline(host), actions: PanelAction[] = [];
      const workers = row ? host.inventory.agents.filter((entry) => entry.parentPaneKey === row.paneKey) : [];
      if (workers.length) actions.push({ id: "workers", label: `Workers (${workers.length})`, run: () => this.workers(host, row!.key) });
      const write = this.options.ledger.blocking(host.id, id);
      actions.push(write ? { id: "status", label: "Delivery status", run: () => this.status(host, write.id) } : { id: "reply", label: "Reply", run: () => this.reply(host, id) });
      const [request] = host.requests(id);
      if (request) actions.push({ id: "request", label: "Review request", run: () => this.request(host, id, request.itemId) });
      const parent = row?.parentPaneKey ? host.inventory.agents.find((entry) => entry.paneKey === row.parentPaneKey) : undefined;
      const parentId = parent?.session ?? parent?.terminal;
      if (parentId) actions.push({ id: "parent", label: `Go to ${parent!.name}`, run: () => this.chat(host, parentId) });
      const bot = row?.bot && host.inventory.bots.find((entry) => entry.id === row.bot!.id);
      if (bot) actions.push({ id: "bot", label: `${bot.name}’s chats and work`, run: () => this.bot(host, bot.id) });
      actions.push({ id: "latest-request", label: "Go to my last message", run: () => { conversation.opened("request"); this.popTo(chat); } });
      if (row) actions.push({ id: "changes", label: "Review changes on phone", run: () => this.phone({ kind: "changes", title: row.workspace, workspace: row.workspaceId, session: row.session }, host) },
        { id: "workspace", label: "Workspace", run: () => this.workspace(host, row.workspaceId) });
      if (isTerminal(id)) actions.push({ id: "terminal", label: "Terminal on phone", run: () => this.phone({ kind: "terminal", title: this.name(host, id), terminal: id, incarnation: row?.incarnation }, host) });
      else if (!row && host.threads.has(id)) actions.push({ id: "reopen", label: "Reopen on the computer", unavailable: offline, run: () => { this.popTo(chat); void host.reopen(id).then((outcome) => this.say(outcome.kind === "done" ? "Reopened" : "It could not be reopened", chat, this.name(host, id))); } });
      if (conversation.turn && conversation.working) actions.push({ id: "stop", label: "Stop", binding: `${epoch}/${id}/${conversation.turn.turnId}`, unavailable: offline, run: () => this.stop(host, id, conversation, chat) });
      actions.push(this.back());
      return { title: `More · ${this.name(host, id)}`, context: this.place(host, row), body: [], actions,
        expired: !host.online ? offline : request ? "The agent is waiting for you, so there is no turn to stop." : "That turn has ended." };
    } });
  }

  private stop(host: HostSession, id: string, conversation: Conversation, chat: Chat): void {
    const turn = conversation.turn;
    if (!turn) return;
    this.panel({ build: (): PanelView => {
      const live = conversation.turn?.turnId === turn.turnId && host.online;
      return {
        title: "Stop this turn?", context: this.place(host, this.agent(host.id, id)), expired: host.online ? "That turn has ended." : `${host.label} is offline`,
        body: [{ text: this.name(host, id), strong: true }, { label: "Working on", text: excerpt(conversation.lastExchange().user ?? "") || "No instruction shown" }, { text: "Only this turn stops. Other agents keep working." }],
        actions: [{ id: "cancel", label: "Keep it running", first: true, run: () => this.pop() },
          ...(live ? [{ id: "confirm", label: "Stop this turn", consequence: true, binding: `${host.epoch}/${turn.turnId}`, run: () => {
            this.popTo(chat);
            this.say("Stopping…");
            void host.cancelTurn(id, turn.turnId).then((outcome) => this.say(outcome.kind === "done" ? (outcome.value?.cancelled ? "Stopped" : "That turn had already ended")
              : outcome.kind === "unknown" ? "No answer. Check whether it is still working." : "It was not stopped", chat, this.name(host, id)));
          } }] : [])],
      };
    } });
  }

  private workers(host: HostSession, key: string): void {
    this.panel({ build: () => {
      const row = host.agent(key), workers = row ? host.inventory.agents.filter((entry) => entry.parentPaneKey === row.paneKey) : [];
      return { title: `Workers · ${row?.name ?? ""}`, context: this.place(host, row), body: workers.length ? [] : [{ text: "No workers now" }], expired: "This worker is gone",
        actions: [...workers.map((worker): PanelAction => ({ id: worker.key, label: `${worker.name} · ${worker.state}`, run: () => { const id = worker.session ?? worker.terminal; if (id) this.chat(host, id); } })), this.back()] };
    } });
  }

  // Replies

  reply(host: HostSession, id: string): void {
    const blocking = this.options.ledger.blocking(host.id, id);
    if (blocking) return this.status(host, blocking.id);
    const row = this.agent(host.id, id);
    if (row?.state === "paused") return this.quota(host, row);
    const key = `${host.id}/${id}`, conversation = host.open(id), chat = [...this.stack].reverse().find((screen) => screen instanceof Chat) ?? this.top;
    const draft: Draft = this.options.drafts.load(key) ?? { text: "", timing: "queue" };
    const keep = () => this.options.drafts.save(key, draft.text ? { ...draft } : undefined);
    const send = async () => {
      const { text, timing } = draft;
      let outcome: WriteOutcome;
      this.popTo(chat);
      this.options.drafts.save(key, undefined);
      try { outcome = await (isTerminal(id) ? host.sendTerminal(id, text) : host.sendMessage(id, text, timing)); }
      catch { this.options.drafts.save(key, { text, timing }); return this.say("It could not be saved on this phone, so it was not sent", chat, this.name(host, id)); }
      if (outcome.kind === "refused" || outcome.kind === "not-sent") {
        // Known not to have happened: the words come back.
        this.options.drafts.save(key, { text, timing });
        this.say(outcome.kind === "not-sent" ? "Not sent. Your draft is saved." : `Refused: ${outcome.message || outcome.code}. Your draft is saved.`, chat, this.name(host, id));
      } else this.options.changed();
    };
    const panel: Panel = this.panel({
      closed: () => { keep(); host.release(id); },
      text: (text) => { draft.text = draft.text ? `${draft.text} ${text}` : text; keep(); panel.select("send", this.options.now()); },
      build: (): PanelView => {
        const now = this.agent(host.id, id), running = !isTerminal(id) && conversation.working && !!conversation.turn;
        const steering = host.steering.get(now?.agent ?? "") === "inject" ? "It joins the turn that is running." : "This agent ends its current turn to read it.";
        const actions: PanelAction[] = [];
        const closed = !now && !isTerminal(id);
        if (draft.text) {
          actions.push({ id: "send", label: !running ? "Send" : draft.timing === "queue" ? "Queue for after this turn" : "Steer this turn", consequence: true,
            binding: JSON.stringify([host.epoch, conversation.turn?.turnId, draft, now?.incarnation]),
            unavailable: this.offline(host) ?? (closed ? "This chat is closed. Reopen it from More." : undefined), run: () => { void send(); } });
          if (running) actions.push({ id: "timing", label: draft.timing === "queue" ? "Steer instead" : "Queue instead", run: () => { draft.timing = draft.timing === "queue" ? "steer" : "queue"; keep(); panel.select("timing", this.options.now()); } });
        }
        actions.push({ id: "dictate", label: draft.text ? "Say more" : "Speak", first: true, run: this.options.dictate },
          { id: "type", label: draft.text ? "Edit on phone" : "Type on phone", run: () => this.phone({ kind: "type", title: this.name(host, id), session: id, text: draft.text }, host) });
        if (draft.text) actions.push({ id: "clear", label: "Delete draft", run: () => { draft.text = ""; keep(); panel.select("dictate", this.options.now()); } });
        actions.push({ ...this.back(), label: draft.text ? "Keep draft and go back" : "Back" });
        const body: Paragraph[] = draft.text ? [{ text: draft.text, strong: true }] : [];
        if (draft.text && running) body.push({ text: draft.timing === "queue" ? "It waits until this turn ends." : steering });
        return { title: `Reply · ${this.name(host, id)}`, context: this.place(host, now), body, actions, expired: "That turn has ended. Choose again." };
      },
    });
    this.editing = { panel, set: (text) => { draft.text = text; keep(); panel.select(text ? "send" : "dictate", this.options.now()); } };
  }
  /** The draft a phone edit replaces, as opposed to dictation, which adds. */
  private editing?: { panel: Panel; set(text: string): void };

  private quota(host: HostSession, row: AgentRow): void {
    this.panel({ build: () => ({ title: "Paused by a usage limit", context: this.place(host, row), body: [{ text: `${row.name} cannot take a reply until its account has room.` }],
      actions: [{ id: "phone", label: "Fix on phone", run: () => this.phone({ kind: "quota", title: row.name, session: row.session, workspace: row.workspaceId, agent: row.agent }, host) }, this.back()] }) });
  }

  // Delivery

  status(host: HostSession, writeId: string): void {
    this.panel({ build: (): PanelView => {
      const write = [...this.options.ledger.unconfirmed(host.id), ...this.options.ledger.settled(host.id)].find((entry) => entry.id === writeId);
      const terminal = write && isTerminal(write.target), row = write && this.agent(host.id, write.target);
      const actions: PanelAction[] = [];
      if (write?.state === "unconfirmed") {
        if (!terminal) actions.push({ id: "check", label: write.checking ? "Checking…" : "Check again", unavailable: this.offline(host), run: () => { void host.check(write.id); } });
        actions.push({ id: "phone", label: terminal ? "Inspect the terminal on phone" : "Inspect on phone", run: () => this.phone({ kind: terminal ? "terminal" : "delivery", title: write.text.split("\n")[0]!, session: terminal ? undefined : write.target,
          terminal: terminal ? write.target : undefined, incarnation: row?.incarnation, write: write.id, text: write.text }, host) });
      }
      actions.push({ ...this.back(), first: !write });
      return { title: write?.kind === "launch" ? "Starting a chat" : "Delivery", context: this.place(host, row), actions, expired: write ? deliveryLabel(write) : "This has been settled",
        body: write ? [{ text: deliveryLabel(write), strong: true }, ...(write.note ? [{ text: write.note }] : []),
          { label: write.kind === "launch" ? "Agent" : "Message", text: write.text.split("\n")[0]! }, { text: "Nothing is sent again by checking." }] : [{ text: "This has been settled." }] };
    } });
  }

  // Requests

  private pendingRequest(host: HostSession, key: string): void {
    const row = host.agent(key), id = row?.session;
    if (!id) return;
    const conversation = host.open(id);
    const find = () => host.requests(id)[0];
    if (find()) { this.request(host, id, find()!.itemId); host.release(id); return; }
    let shown: string | undefined;
    const panel = this.panel({
      closed: () => host.release(id),
      build: () => {
        const item = find();
        if (item && shown === undefined) shown = item.itemId;
        return shown === undefined ? { title: row.name, context: this.place(host, row), body: [{ text: host.online ? conversation.streamProblem ?? "Loading the request…" : `${host.label} is offline` }], actions: [{ id: "chat", label: "Full chat", run: () => this.chat(host, id) }, this.back()] }
          : this.requestView(host, id, shown, () => panel);
      },
      above: () => { if (shown) this.chat(host, id, { ordinary: false, backLabel: "To request" }); },
    });
  }

  private request(host: HostSession, id: string, itemId: string): void {
    host.open(id);
    const panel: Panel = this.panel({ build: () => this.requestView(host, id, itemId, () => panel), closed: () => host.release(id),
      above: () => this.chat(host, id, { ordinary: false, backLabel: "To request" }) });
  }

  private lookup(host: HostSession, id: string, itemId: string): { live?: JournalItem & { body: RequestBody }; seen?: RequestBody } {
    const live = host.requests(id).find((item) => item.itemId === itemId) as (JournalItem & { body: RequestBody }) | undefined;
    const conversation = host.open(id), body = conversation.item(itemId)?.body;
    host.release(id);
    const seen = body?.kind === "approval" || body?.kind === "question" ? body : undefined;
    return seen && seen.resolution.state !== "pending" ? { seen } : { live, seen };
  }

  private requestBinding(host: HostSession, item: JournalItem): string { return JSON.stringify([host.epoch, item.itemId, item.revision, item.body]); }

  private requestView(host: HostSession, id: string, itemId: string, panel: () => Panel): PanelView {
    const { live, seen } = this.lookup(host, id, itemId), row = this.agent(host.id, id), context = this.place(host, row), title = this.name(host, id);
    const chat: PanelAction = { id: "chat", label: "Full chat", run: () => this.chat(host, id, { ordinary: false, backLabel: "To request" }) };
    if (!live) {
      const done = seen && seen.resolution.state !== "pending";
      return { title, context, body: [{ text: seen ? requestTitle(seen) : "Request" }, { text: done ? handled(seen) : host.online ? "This request is not waiting any more." : `${host.label} is offline. It cannot be answered now.`, strong: true }],
        actions: [chat, this.back()], expired: done ? handled(seen) : host.online ? "This request is not waiting any more." : `${host.label} is offline` };
    }
    const conversation = host.open(id), { user, assistant } = conversation.lastExchange();
    host.release(id);
    const exchange: Paragraph[] = [...(user ? [{ label: "You", text: excerpt(user) }] : []), ...(assistant ? [{ label: speakerName(row?.agent ?? ""), text: excerpt(assistant) }] : [])];
    const binding = this.requestBinding(host, live), { body } = live;
    const pending = this.unanswered.get(`${itemId}/${live.revision}`) === host.epoch ? "Your answer is unconfirmed. Check the chat before answering again." : undefined;
    if (body.kind === "approval") return {
      title, context, expired: "This request changed. Read it again.",
      body: [...exchange, { label: "Asks", text: body.title, strong: true }, ...approvalDetail(body)],
      actions: [...body.options.map((option): PanelAction => ({ id: option.id, label: option.label, binding, unavailable: pending, run: () => this.confirmApproval(host, id, live, option, panel()) })), chat, this.back()],
    };
    if (!body.questions?.length) return { title, context, body: [...exchange, { label: "Asks", text: body.question, strong: true }, { text: UNSUPPORTED_ANSWER }], actions: [chat, this.back()] };
    const saved = this.saved(host, live);
    return {
      title, context, expired: "These questions changed. Read them again.", body: [...exchange, { label: "Asks", text: requestTitle(body), strong: true }],
      actions: [...body.questions.map((question): PanelAction => ({ id: question.id, label: `${question.header || question.question}: ${answerText(question, saved) || "choose"}`, binding, run: () => this.question(host, id, live, question) })),
        { id: "review", label: "Review answers", binding, unavailable: pending ?? (body.questions.every((question) => answerText(question, saved)) ? undefined : "Answer every question first."), run: () => this.confirmAnswers(host, id, live, panel()) }, chat, this.back()],
    };
  }

  private confirmApproval(host: HostSession, id: string, item: JournalItem & { body: RequestBody }, option: Option, origin: Panel): void {
    const binding = this.requestBinding(host, item), body = item.body as Extract<ItemBody, { kind: "approval" }>;
    this.review(host, id, item, binding, origin, option.label, [{ label: "Asks", text: body.title, strong: true }, ...approvalDetail(body), { label: "Your answer", text: `${option.label}. ${scope(option)}` }], { optionId: option.id }, option.label);
  }

  private saved(host: HostSession, item: JournalItem): Answers {
    const key = `${host.id}/${item.itemId}/${JSON.stringify(item.body)}`;
    let saved = this.answers.get(key);
    if (!saved) this.answers.set(key, saved = { chosen: new Map(), other: new Map() });
    return saved;
  }

  private question(host: HostSession, id: string, item: JournalItem, question: Question): void {
    const binding = this.requestBinding(host, item), saved = this.saved(host, item);
    const panel: Panel = this.panel({
      ...(question.freeTextQuestionId ? { text: (text: string) => { saved.other.set(question.id, text); if (!question.multiSelect) saved.chosen.delete(question.id); panel.select("done", this.options.now()); } } : {}),
      build: () => {
        const { live } = this.lookup(host, id, item.itemId), valid = live && this.requestBinding(host, live) === binding, chosen = saved.chosen.get(question.id) ?? [];
        const actions: PanelAction[] = !valid ? [] : question.options.map((option) => ({ id: option.id, label: option.label + (option.description ? `. ${option.description}` : ""), checked: chosen.includes(option.id), run: () => {
          const next = chosen.includes(option.id) ? chosen.filter((entry) => entry !== option.id) : question.multiSelect ? [...chosen, option.id] : [option.id];
          saved.chosen.set(question.id, next);
          if (!question.multiSelect) saved.other.delete(question.id);
          panel.select(option.id, this.options.now());
        } }));
        if (valid && question.freeTextQuestionId) actions.push({ id: "other", label: saved.other.has(question.id) ? "Say it again" : "Say another answer", run: this.options.dictate });
        actions.push({ id: "done", label: "Done", run: () => this.pop() });
        return { title: question.header || "Question", context: this.place(host, this.agent(host.id, id)), actions, expired: "This request changed. Go back to it.",
          body: [{ text: question.question, strong: true }, ...(question.multiSelect ? [{ text: "Choose any that apply." }] : []), ...(saved.other.has(question.id) ? [{ label: "Your words", text: saved.other.get(question.id)! }] : [])] };
      },
    });
  }

  private confirmAnswers(host: HostSession, id: string, item: JournalItem & { body: RequestBody }, origin: Panel): void {
    const body = item.body as Extract<ItemBody, { kind: "question" }>, saved = this.saved(host, item), questions = body.questions ?? [];
    const answers: Answer[] = questions.map((question) => ({ questionId: question.id, optionIds: question.options.filter((option) => saved.chosen.get(question.id)?.includes(option.id)).map((option) => option.id),
      ...(saved.other.has(question.id) ? { other: saved.other.get(question.id)! } : {}) }));
    this.review(host, id, item, this.requestBinding(host, item), origin, "Send these answers", questions.map((question) => ({ label: question.question, text: answerText(question, saved), strong: true })), { answers }, "Answered");
  }

  private review(host: HostSession, id: string, item: JournalItem & { body: RequestBody }, binding: string, origin: Panel, label: string, body: Paragraph[], choice: { optionId: string } | { answers: Answer[] }, done: string): void {
    this.panel({ build: (): PanelView => {
      const { live, seen } = this.lookup(host, id, item.itemId), valid = live && this.requestBinding(host, live) === binding;
      const why = !host.online ? `${host.label} is offline` : seen && seen.resolution.state !== "pending" ? handled(seen) : live ? "This request changed. Go back and read it again." : "This request is not waiting any more.";
      return { title: "Check before sending", context: this.place(host, this.agent(host.id, id)), expired: why, body: valid ? body : [{ text: why, strong: true }],
        actions: [{ id: "cancel", label: "Go back", first: true, run: () => this.pop() }, ...(valid ? [{ id: "confirm", label, consequence: true, binding, run: () => { void this.answer(host, id, live, origin, choice, done); } }] : [])] };
    } });
  }

  private async answer(host: HostSession, id: string, item: JournalItem, origin: Panel, choice: { optionId: string } | { answers: Answer[] }, done: string): Promise<void> {
    const key = `${item.itemId}/${item.revision}`;
    this.unanswered.set(key, host.epoch);
    this.popTo(origin);
    this.pop();
    const under = this.top;
    this.say("Sending your answer…");
    const outcome = await host.respond(id, item, choice);
    if (outcome.kind !== "unknown") this.unanswered.delete(key);
    this.say(outcome.kind === "done" ? done : outcome.kind === "unknown" ? "Your answer is unconfirmed" : outcome.kind === "not-sent" ? "Not sent. Nothing was answered." : outcome.details?.reason === "promptMoved" ? "Already handled elsewhere" : `Refused: ${outcome.message || outcome.code}`, under, this.name(host, id));
  }

  // Workspaces

  private workspace(host: HostSession, workspaceId: string): void {
    this.panel({ build: (): PanelView => {
      const tree = host.inventory.workspaces.find((entry) => entry.id === workspaceId);
      if (!tree) return { title: "Workspace", context: host.label, body: [{ text: "This workspace is no longer here." }], actions: [this.back()] };
      const agents = host.inventory.agents.filter((row) => row.workspaceId === workspaceId), children = host.inventory.workspaces.filter((entry) => entry.parentId === workspaceId);
      const starting = this.options.ledger.blocking(host.id, workspaceId);
      return { title: tree.name, context: `${host.label} / ${tree.branch}`, body: [], expired: starting ? deliveryLabel(starting) : "This is no longer here", actions: [
        ...agents.map((row): PanelAction => ({ id: row.key, label: `${row.session ? "Chat" : "Terminal agent"}: ${row.name} · ${row.state}`, run: () => { const id = row.session ?? row.terminal; if (id) this.chat(host, id); } })),
        ...host.inventory.panes.filter((pane) => pane.workspaceId === workspaceId && pane.kind === "shell").map((pane): PanelAction => ({ id: pane.handle, label: `Shell: ${pane.title}`, run: () => this.shell(host, pane.handle) })),
        ...children.map((child): PanelAction => ({ id: child.id, label: `Workspace: ${child.name}`, run: () => this.workspace(host, child.id) })),
        starting ? { id: "starting", label: starting.state === "sending" ? "Starting a chat…" : "Start unconfirmed", run: () => this.status(host, starting.id) } : { id: "launch", label: "Start a chat", unavailable: this.offline(host), run: () => this.launch(host, workspaceId) },
        { id: "changes", label: "Review changes on phone", run: () => this.phone({ kind: "changes", title: tree.name, workspace: workspaceId }, host) },
        { id: "preview", label: "Browser preview on phone", run: () => this.phone({ kind: "preview", title: tree.name, workspace: workspaceId }, host) },
        { id: "new", label: "New workspace on phone", run: () => this.phone({ kind: "new-workspace", title: tree.repo, workspace: workspaceId }, host) },
        this.back(),
      ] };
    } });
  }

  private shell(host: HostSession, handle: string): void {
    this.panel({ build: () => {
      const pane = host.inventory.panes.find((entry) => entry.handle === handle);
      return { title: pane?.title ?? "Shell", context: host.label, body: [{ text: pane?.preview || (pane ? "No output yet" : "This terminal has closed.") }, ...(pane ? [{ text: "A plain shell takes no replies from the glasses." }] : [])],
        actions: [...(pane ? [{ id: "phone", label: "Open on phone", run: () => this.phone({ kind: "terminal", title: pane.title, terminal: handle, incarnation: pane.incarnation }, host) }] : []), this.back()] };
    } });
  }

  private launch(host: HostSession, workspaceId: string): void {
    const origin = this.top;
    this.panel({ build: () => ({ title: "Start a chat", context: host.label, expired: "This agent is not offered any more", body: host.steering.size ? [] : [{ text: "This computer offers no agents for chat." }],
      actions: [...[...host.steering.keys()].map((agent): PanelAction => ({ id: agent, label: speakerName(agent), run: () => this.confirmLaunch(host, workspaceId, agent, origin) })), this.back()] }) });
  }

  private confirmLaunch(host: HostSession, workspaceId: string, agent: string, origin: Screen): void {
    this.panel({ build: (): PanelView => {
      const tree = host.inventory.workspaces.find((entry) => entry.id === workspaceId), ready = tree && host.online && !this.options.ledger.blocking(host.id, workspaceId);
      return { title: `Start ${speakerName(agent)}?`, context: host.label, expired: host.online ? "This workspace changed. Go back to it." : `${host.label} is offline`,
        body: [{ label: "Workspace", text: tree?.name ?? "No longer here", strong: true }, { label: "Branch", text: tree?.branch ?? "" }],
        actions: [{ id: "cancel", label: "Go back", first: true, run: () => this.pop() }, ...(ready ? [{ id: "confirm", label: "Start chat", consequence: true, binding: JSON.stringify([host.epoch, tree.id, tree.instance, tree.branch]), run: () => {
          this.popTo(origin);
          this.say("Starting…");
          void host.launch(workspaceId, agent).then(({ outcome, sessionId }) => {
            if (outcome.kind === "done") { if (this.top === origin) this.chat(host, sessionId); this.options.changed(); }
            else if (outcome.kind === "unknown") { const write = this.options.ledger.blocking(host.id, workspaceId); if (write && this.top === origin) this.status(host, write.id); this.options.changed(); }
            else this.result("Chat not started", host, outcome.kind === "not-sent" ? "The computer was disconnected. Nothing was started." : outcome.message || outcome.code);
          });
        } }] : [])] };
    } });
  }

  private result(title: string, host: HostSession, text: string): void {
    this.panel({ build: () => ({ title, context: host.label, body: [{ text }], actions: [this.back()] }) });
    this.options.changed();
  }

  // Bots

  private bot(host: HostSession, botId: string): void {
    this.panel({ build: (): PanelView => {
      const bot = host.inventory.bots.find((entry) => entry.id === botId);
      if (!bot) return { title: "Bot", context: host.label, body: [{ text: "This bot is no longer here." }], actions: [this.back()] };
      return { title: bot.name, context: host.label, body: [], expired: "This is no longer here", actions: [
        ...[...bot.chats].sort((a, b) => Number(b.home) - Number(a.home)).flatMap((chat): PanelAction[] => [
          { id: chat.id, label: `${chat.home ? "Home Chat" : `Side chat: ${chat.title}`}${chat.closed ? " · closed" : ""}`, run: () => this.chat(host, chat.id) },
          ...(chat.workers.length ? [{ id: `${chat.id}/workers`, label: `Workers of ${chat.home ? "Home Chat" : chat.title} (${chat.workers.length})`, run: () => this.botWorkers(host, botId, chat.id) }] : []),
        ]),
        ...bot.items.map((item): PanelAction => ({ id: item.uid, label: `${item.ask ? "Asks" : "Item"} #${item.number}: ${item.title}`, run: () => this.item(host, botId, item.uid) })), this.back()] };
    } });
  }

  private botWorkers(host: HostSession, botId: string, chatId: string): void {
    this.panel({ build: () => {
      const chat = host.inventory.bots.find((entry) => entry.id === botId)?.chats.find((entry) => entry.id === chatId);
      return { title: `Workers · ${chat?.title ?? "Chat"}`, context: host.label, body: chat?.workers.length ? [] : [{ text: "No workers now" }], expired: "This worker is gone", actions: [
        ...(chat?.workers ?? []).map((worker): PanelAction => {
          // Only its own pane or session will do. A similar name is another worker.
          const row = host.inventory.agents.find((entry) => worker.session ? entry.session === worker.session : !!worker.paneKey && entry.paneKey === worker.paneKey), id = row?.session ?? row?.terminal;
          return { id: worker.key, label: worker.title, unavailable: id ? undefined : "This worker is not open on the computer", run: () => { if (id) this.chat(host, id); } };
        }), this.back()] };
    } });
  }

  private item(host: HostSession, botId: string, uid: string): void {
    const find = () => host.inventory.bots.find((entry) => entry.id === botId)?.items.find((entry) => entry.uid === uid);
    const act = async (label: string, method: "mark" | "comment" | "status" | "snooze", params: object, saved = "Nothing was answered.") => {
      const outcome = await host.bot(method, { botId, ...params });
      this.result(outcome.kind === "done" ? label : "Not confirmed", host, outcome.kind === "done" ? saved : outcome.kind === "unknown" ? "The computer did not say whether this was saved." : "It was not saved.");
    };
    this.panel({ build: (): PanelView => {
      const item = find();
      if (!item) return { title: "Item", context: host.label, body: [{ text: "This item is closed or gone." }], actions: [this.back()] };
      const binding = `${host.epoch}/${item.lastEventId}`, offline = this.offline(host);
      return { title: `#${item.number}`, context: host.label, expired: "There is newer activity. Read it again.", body: [{ text: item.title, strong: true }, ...(item.ask ? [{ label: "Asks you", text: item.ask }] : []), { label: "Status", text: ITEM_STATUS[item.status] ?? item.status }], actions: [
        ...(item.chatId ? [{ id: "chat", label: "Open its chat", run: () => this.chat(host, item.chatId!) }] : []),
        { id: "comment", label: item.ask ? "Answer in a comment" : "Comment", binding, unavailable: offline, run: () => this.comment(host, item, () => find()?.lastEventId === item.lastEventId,
          (text) => act("Comment posted", "comment", { item: uid, text }, item.ask ? "Your comment answers its question." : "The bot will read it.")) },
        { id: "read", label: "Mark read", binding, unavailable: offline ?? (item.status === NEEDS_YOU ? undefined : "From a phone, Orca marks only items that need you."),
          // A phone may only clear, up to the last event it was shown. The item and its question stay as they are.
          run: () => { void act("Marked read", "mark", { marks: { [uid]: { cleared: eventNumber(item.othersLastEventId) } } }, "Orca’s Activity hides it until something new happens. It still needs you."); } },
        { id: "snooze", label: "Snooze for a day", binding, unavailable: offline, run: () => this.confirm(host, "Snooze for a day?", item.title, "Snooze", () => find()?.lastEventId === item.lastEventId, () => act("Snoozed", "snooze", { items: [{ item: uid, othersLastEventId: item.othersLastEventId }], until: this.options.now() + SNOOZE_MS })) },
        { id: "done", label: "Mark done", binding, unavailable: offline, run: () => this.confirm(host, "Mark done?", item.title, "Mark done", () => find()?.lastEventId === item.lastEventId, () => act("Marked done", "status", { items: [uid], status: "done" })) },
        this.back()] };
    } });
  }

  private comment(host: HostSession, item: BotItem, valid: () => boolean, post: (text: string) => unknown): void {
    // Orca takes an owner's comment as the answer to whatever the item asks, so newer activity stops it.
    const epoch = host.epoch;
    let text = "";
    const set = (next: string) => { text = next; panel.select(text ? "post" : "speak", this.options.now()); };
    const panel: Panel = this.panel({
      text: (spoken) => set(text ? `${text} ${spoken}` : spoken),
      build: (): PanelView => ({
        title: item.ask ? "Answer in a comment" : "Comment", context: `${host.label} / #${item.number}`, expired: "This changed. Go back and read it again.",
        body: [{ text: item.title }, ...(item.ask ? [{ label: "Asks you", text: item.ask }] : []), ...(text ? [{ label: "Your comment", text, strong: true }] : [])],
        actions: [...(text && host.online && host.epoch === epoch && valid() ? [{ id: "post", label: "Post comment", consequence: true, run: () => { this.pop(); post(text); } }] : []),
          { id: "speak", label: text ? "Say more" : "Speak", first: true, run: this.options.dictate },
          { id: "type", label: text ? "Edit on phone" : "Type on phone", run: () => this.phone({ kind: "type", title: item.title, text }, host) }, this.back()],
      }),
    });
    this.editing = { panel, set };
  }

  private confirm(host: HostSession, title: string, what: string, label: string, valid: () => boolean, run: () => unknown): void {
    const epoch = host.epoch;
    this.panel({ build: () => ({ title, context: host.label, expired: "This changed. Go back and read it again.", body: [{ text: what, strong: true }],
      actions: [{ id: "cancel", label: "Go back", first: true, run: () => this.pop() }, ...(host.online && host.epoch === epoch && valid() ? [{ id: "confirm", label, consequence: true, run: () => { this.pop(); run(); } }] : [])] }) });
  }

  private async automation(host: HostSession, id: string): Promise<void> {
    let runs: any[] | undefined, problem = "";
    const name = host.inventory.automations.find((entry) => entry.id === id)?.name ?? "Automation";
    const panel = this.panel({ build: () => ({ title: name, context: host.label, body: problem ? [{ text: problem }] : !runs ? [{ text: "Loading runs…" }] : runs.length ? [] : [{ text: "It has not run yet" }],
      actions: [...(runs ?? []).map((run): PanelAction => ({ id: run.id, label: `Run ${run.runNumber ?? ""} · ${run.status}`, run: () => this.run(host, name, run) })),
        { id: "phone", label: "Inspect on phone", run: () => this.phone({ kind: "automation", title: name, automation: id }, host) }, this.back()] }) });
    try { runs = ((await host.read("automation.runs", { automationId: id, limit: RUNS_SHOWN })).runs ?? []).slice(0, RUNS_SHOWN); }
    catch { problem = "Its runs could not be read"; }
    panel.select(runs?.[0]?.id ?? "phone", this.options.now());
    this.options.changed();
  }

  private run(host: HostSession, name: string, run: any): void {
    this.panel({ build: () => {
      const row = host.inventory.agents.find((entry) => (run.chatSessionId && entry.session === run.chatSessionId) || (run.terminalPaneKey && entry.paneKey === run.terminalPaneKey)), id = row?.session ?? row?.terminal ?? run.chatSessionId;
      return { title: `${name} · run ${run.runNumber ?? ""}`, context: host.label, body: [{ label: "Recorded result", text: [run.status, run.error].filter(Boolean).join(". "), strong: true }, { label: "Its worker now", text: row ? `${row.name}, ${row.state}` : "Not open" }],
        actions: [...(id ? [{ id: "worker", label: "Open its chat", run: () => this.chat(host, id) }] : []), this.back()] };
    } });
  }

  // Finding

  private find(): void {
    const { home } = this, set = (filter: HomeFilter) => { home.filter = filter; };
    const panel: Panel = this.panel({
      text: (text) => { set({ ...home.filter, text }); this.popTo(home); },
      build: () => ({ title: "Find", context: "", body: home.filter.text ? [{ label: "Showing", text: home.filter.text }] : [], actions: [
        { id: "speak", label: "Say what to find", run: this.options.dictate },
        ...(this.options.hosts().length > 1 ? this.options.hosts().map((host): PanelAction => ({ id: host.id, label: `Only ${host.label}`, checked: home.filter.hostId === host.id, run: () => {
          set({ ...home.filter, hostId: home.filter.hostId === host.id ? undefined : host.id });
          panel.select(host.id, this.options.now());
        } })) : []),
        ...(home.filter.text || home.filter.hostId ? [{ id: "clear", label: "Show everything", run: () => { set({ text: "" }); this.popTo(home); } }] : []),
        { id: "layout", label: "Glasses layout on phone", run: () => this.phone({ kind: "layout", title: "Glasses layout" }) },
        { id: "pair", label: "Computers on phone", run: () => this.phone({ kind: "pair", title: "Computers" }) }, this.back()] }),
    });
  }

  // The phone

  private phone(task: Omit<PhoneTask, "id" | "from">, host?: HostSession): void {
    const id = ++this.tasks, { top } = this;
    const from = top instanceof Panel ? top.current.title : top instanceof Chat ? top.options.heading().title : "Home";
    this.task = { ...task, id, from, hostId: host?.id, host: host?.label };
    this.options.phone(this.task);
    this.panel({ closed: () => { if (this.task?.id === id) { this.task = undefined; this.options.phone(undefined); } },
      build: () => ({ title: "On your phone", context: host?.label ?? "", body: [{ text: task.title, strong: true }, { text: "Your place here is kept." }], actions: [{ id: "back", label: "Return here", run: () => this.pop() }] }) });
  }

  /** The phone finished or dismissed a task. A late answer to an earlier task does nothing. */
  phoneDone(id: number, text?: string): void {
    if (this.task?.id !== id) return;
    this.task = undefined;
    this.pop();
    if (text !== undefined && this.editing?.panel === this.top) this.editing.set(text.trim());
    this.options.changed();
  }
}

function excerpt(text: string): string { return text.length > CONTEXT_CHARS ? text.slice(0, CONTEXT_CHARS).trimEnd() + "…" : text; }

const ITEM_STATUS: Record<string, string> = { planned: "Planned", working: "In progress", waiting: "Waiting", [NEEDS_YOU]: "Needs you", done: "Done", canceled: "Canceled" };
const AGENT_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini", "qwen-code": "Qwen", opencode: "OpenCode" };
function speakerName(agent: string): string { return AGENT_NAMES[agent] ?? (agent ? agent[0]!.toUpperCase() + agent.slice(1) : "Agent"); }

function approvalDetail(body: Extract<ItemBody, { kind: "approval" }>): Paragraph[] {
  return [...(body.detail ? [{ label: "Exactly", text: body.detail, strong: true }] : []), ...(body.description ? [{ label: "Why", text: body.description }] : []),
    ...(body.decisionReason ? [{ label: "Why it asks", text: body.decisionReason }] : []), ...(body.blockedPath ? [{ label: "Path", text: body.blockedPath }] : [])];
}

function scope(option: Option): string {
  switch (option.intent) {
    case "allow_once": return "This one time only.";
    case "allow_always": return option.sessionOnly ? "For the rest of this chat, without asking again." : "From now on, without asking again.";
    case "reject_once": return "Refuses this one. The agent keeps working.";
    case "reject_always": return "Refuses this from now on.";
    default: return "The computer does not say how far this reaches.";
  }
}

function handled(body: RequestBody): string {
  const kind = body.resolution.resolvedByDevice?.kind, device = body.resolution.resolvedByDevice?.label;
  return `Already handled${kind === "current" ? " from this phone" : device ? ` from ${device}` : " elsewhere"}: ${resolutionLabel(body)}`;
}

function answerText(question: Question, saved: Answers): string {
  return [...question.options.filter((option) => saved.chosen.get(question.id)?.includes(option.id)).map((option) => option.label), saved.other.get(question.id)].filter(Boolean).join(", ");
}
