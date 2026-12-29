/**
 * One paired computer: its connection, what it has, the conversations open on
 * it, and every write sent to it. Each successful connection gets a new epoch;
 * an action prepared under another epoch is stale.
 */
import { Conversation, type Position } from "./conversation";
import { type DeliveryLedger, type PendingWrite } from "./delivery";
import { EMPTY_INVENTORY, readAccess, readAgents, readBots, readWorkspaces, type AgentRow, type Inventory, type Thread } from "./inventory";
import { CLIENT_CAPABILITIES, CURRENT_REQUESTS, HostCapability } from "./protocol/capabilities";
import { type OrcaRpc, PairingError, RpcError } from "./protocol/rpc";
import { isRequest, mutationParams, operationId, settle, type Answer, type JournalItem, type WriteOutcome } from "./protocol/wire";

const POLL_MS = 15_000;
const COALESCE_MS = 400;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 60_000;
const RETRY_JITTER = 0.2;
const HISTORY_PAGE = 60;
const HISTORY_TAIL_CHECK = 100;
const REQUEST_BYTES_MAX = 4 * 1024 * 1024;
const TERMINAL_LINES = 200;
const TERMINAL_POLL_MS = 2_000;
const CONVERSATIONS_KEPT = 24;
/** Waits between read-only delivery lookups after an answer is lost. The last one leaves the check to a reconnect or the wearer. */
const CHECK_DELAYS_MS = [0, 1_500, 4_000];

export type HostStatus = "connecting" | "online" | "offline" | "pairing";
export type Clock = { now(): number; setTimeout(fn: () => void, ms: number): any; clearTimeout(timer: any): void };
export type PositionStore = { load(hostId: string, sessionId: string): Position | undefined; save(hostId: string, sessionId: string, position: Position): void };
export type HostOptions = {
  id: string; label: string;
  dial(closed: (error: Error) => void, tryRelay: boolean): OrcaRpc;
  ledger: DeliveryLedger; positions: PositionStore; clock: Clock;
  changed(): void;
  attention?(row: AgentRow): void;
};

type Stream = { conversation: Conversation; viewers: number; cancel?: () => void; requests: JournalItem[]; version?: string; timer?: any };

export class HostSession {
  status: HostStatus = "offline";
  /** Shown beside an offline or unpaired computer. */
  problem = "";
  epoch = 0;
  inventory: Inventory = EMPTY_INVENTORY;
  capabilities: ReadonlySet<string> = new Set();
  /** Per agent: whether a steer joins the running turn or has to end it first. */
  readonly steering = new Map<string, string>();
  machineName = "";
  /** Every chat this computer keeps, by session id. */
  readonly threads = new Map<string, Thread>();
  private limited = new Set<string>();
  private rpc?: OrcaRpc;
  private socket?: OrcaRpc;
  private streams = new Map<string, Stream>();
  private attempts = 0;
  private dials = 0;
  private retryTimer: any;
  private pollTimer: any;
  private refreshTimer: any;
  private refreshing?: OrcaRpc;
  private known?: Set<string>;
  private running = false;

  constructor(private readonly options: HostOptions) {}
  get id(): string { return this.options.id; }
  get label(): string { return this.options.label; }
  get online(): boolean { return this.status === "online"; }
  has(capability: string): boolean { return this.capabilities.has(capability); }

  // Connection

  start(): void {
    this.running = true;
    if (this.socket) return;
    this.status = "connecting";
    let rpc: OrcaRpc;
    try { rpc = this.options.dial((error) => this.lost(rpc, error), this.dials++ % 2 === 1); }
    catch { this.status = "pairing"; this.problem = "Pair this computer again on the phone"; this.options.changed(); return; }
    this.socket = rpc;
    void rpc.connect().then(async (status) => {
      await rpc.call("runtime.clientCapabilities.update", { clientCapabilities: CLIENT_CAPABILITIES });
      if (this.socket !== rpc) return;
      this.rpc = rpc;
      this.capabilities = new Set(status?.capabilities ?? []);
      this.machineName = typeof status?.machineName === "string" ? status.machineName : "";
      void rpc.call("agentSession.agents").then((result) => {
        for (const entry of result?.agents ?? []) this.steering.set(entry.agent, entry.capabilities?.steering ?? "queue");
      }).catch(() => {});
      await this.refresh();
      if (this.socket !== rpc) return;
      this.epoch++;
      this.attempts = 0;
      this.status = "online";
      this.problem = "";
      rpc.subscribe("runtime.clientEvents.subscribe", {}, () => this.invalidate(), () => {});
      this.followStatus(rpc);
      this.schedulePoll();
      for (const [id, stream] of this.streams) if (stream.viewers > 0) this.connectStream(id, stream);
      for (const write of this.options.ledger.unconfirmed(this.id)) void this.check(write.id);
      this.options.changed();
    }).catch((error) => { rpc.close(); this.lost(rpc, error); });
  }

  stop(): void {
    this.running = false;
    this.disconnect();
    this.status = "offline";
  }

  private lost(rpc: OrcaRpc, error: Error): void {
    if (this.socket !== rpc) return;
    this.disconnect();
    if (error instanceof PairingError) { this.status = "pairing"; this.problem = error.message; }
    else {
      this.status = "offline";
      this.problem = "Disconnected";
      if (this.running) {
        const delay = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** this.attempts++) * (1 - RETRY_JITTER + Math.random() * 2 * RETRY_JITTER);
        this.retryTimer = this.options.clock.setTimeout(() => this.start(), delay);
      }
    }
    this.options.changed();
  }

  private disconnect(): void {
    const { clock } = this.options;
    for (const timer of [this.retryTimer, this.pollTimer, this.refreshTimer]) clock.clearTimeout(timer);
    this.refreshTimer = undefined;
    const socket = this.socket;
    this.socket = this.rpc = undefined;
    for (const stream of this.streams.values()) {
      stream.cancel = undefined;
      clock.clearTimeout(stream.timer);
      // A request read before the drop may since have been answered elsewhere.
      stream.requests = [];
      stream.version = undefined;
      stream.conversation.streamProblem = "Disconnected";
    }
    socket?.close();
  }

  // Inventory

  private schedulePoll(): void { this.pollTimer = this.options.clock.setTimeout(() => { this.invalidate(); this.schedulePoll(); }, POLL_MS); }

  invalidate(): void {
    if (this.refreshTimer || !this.rpc) return;
    this.refreshTimer = this.options.clock.setTimeout(() => { this.refreshTimer = undefined; void this.refresh().catch(() => {}); }, COALESCE_MS);
  }

  async refresh(): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || this.refreshing === rpc) return;
    this.refreshing = rpc;
    try {
      const optional = (method: string, params: object = {}) => rpc.call(method, params).catch(() => undefined);
      const [ps, terminals, tabs, botList, access, automations] = await Promise.all([
        rpc.call("worktree.ps"), rpc.call("terminal.list"), optional("session.tabs.listAll"), optional("bots.list"), optional("bots.access.list"), optional("automation.list"),
      ]);
      const trees = new Map<string, any>(), items = new Map<string, any>();
      await Promise.all((botList?.bots ?? []).flatMap((bot: any) => [
        optional("bots.chatTree", { botId: bot.id }).then((tree) => trees.set(bot.id, tree)),
        optional("bots.items.owner.list", { botId: bot.id }).then((list) => items.set(bot.id, list)),
      ]));
      if (this.rpc !== rpc) return;
      const bots = readBots(botList, trees, items);
      const { agents, panes } = readAgents(this.id, ps, terminals, tabs, bots, this.limited);
      this.inventory = {
        agents, panes, bots, workspaces: readWorkspaces(ps),
        access: readAccess(access),
        automations: (automations?.automations ?? []).map((entry: any) => ({ id: String(entry.id), name: String(entry.name ?? "Automation"), enabled: entry.enabled !== false })),
      };
      const waiting = new Set(agents.filter((row) => row.state === "waiting").map((row) => row.key));
      if (this.known) for (const row of agents) if (waiting.has(row.key) && !this.known.has(row.key)) this.options.attention?.(row);
      this.known = waiting;
      if (this.online) this.followStatus(rpc);
    } finally { if (this.refreshing === rpc) this.refreshing = undefined; }
    this.options.changed();
  }

  /** The connection whose status feed is live or being opened. */
  private following?: OrcaRpc;

  private followStatus(rpc: OrcaRpc): void {
    // Orca refuses this feed until the computer has made its first chat, so each refresh asks again until it holds.
    if (this.following === rpc) return;
    this.following = rpc;
    // The names arrive over several snapshots, so only a new feed starts the list again.
    this.threads.clear();
    this.limited.clear();
    rpc.subscribe("agentSession.subscribeStatus", {}, (event) => { this.applyStatus(event); this.invalidate(); }, () => { if (this.following === rpc) this.following = undefined; });
  }

  private async confirmRemoved(id: string): Promise<void> {
    // Orca says "removed" when a chat is only closed, too. The chat is gone once its record is.
    this.limited.delete(id);
    try { await this.rpc?.call("agentSession.history", { sessionId: id, direction: "tail", limit: 1 }); }
    catch (error) {
      if (!recordMissing(error)) return;
      this.threads.delete(id);
      this.options.changed();
    }
  }

  private applyStatus(event: any): void {
    if (event?.type === "removed") for (const id of event.sessionIds ?? []) void this.confirmRemoved(id);
    for (const entry of [...(event?.conversationNames ?? []), ...(event?.sessions ?? []), ...(event?.session ? [event.session] : [])]) {
      if (typeof entry?.sessionId !== "string") continue;
      const old = this.threads.get(entry.sessionId);
      this.threads.set(entry.sessionId, { session: entry.sessionId, name: entry.conversationName || old?.name || "", agent: entry.agent ?? old?.agent ?? "" });
      if (!("status" in entry)) continue;
      if (entry.usageLimitContinue || entry.usageLimitSwitch) this.limited.add(entry.sessionId);
      else this.limited.delete(entry.sessionId);
    }
  }

  agent(key: string): AgentRow | undefined { return this.inventory.agents.find((row) => row.key === key); }

  // Conversations

  /** The conversation, kept live until a matching release. */
  open(id: string): Conversation {
    let stream = this.streams.get(id);
    if (!stream) {
      stream = { conversation: new Conversation(this.id, id), viewers: 0, requests: [] };
      const saved = this.options.positions.load(this.id, id);
      if (saved) stream.conversation.position = saved;
      this.streams.set(id, stream);
      this.trim();
    }
    if (stream.viewers++ === 0 && this.rpc) {
      this.connectStream(id, stream);
    }
    return stream.conversation;
  }

  release(id: string): void {
    const stream = this.streams.get(id);
    if (!stream || stream.viewers === 0) return;
    this.options.positions.save(this.id, id, stream.conversation.position);
    if (--stream.viewers > 0) return;
    stream.cancel?.();
    stream.cancel = undefined;
    this.options.clock.clearTimeout(stream.timer);
  }

  private trim(): void {
    for (const [id, stream] of this.streams) {
      if (this.streams.size <= CONVERSATIONS_KEPT) return;
      if (stream.viewers === 0) this.streams.delete(id);
    }
  }

  /** Requests the host says may be answered now. */
  requests(id: string): JournalItem[] { return this.streams.get(id)?.requests ?? []; }

  private connectStream(id: string, stream: Stream): void {
    const rpc = this.rpc!;
    stream.cancel?.();
    const { conversation } = stream;
    if (isTerminal(id)) { this.readTerminal(id, stream); return; }
    const cancel = rpc.subscribe("agentSession.subscribe", { sessionId: id }, (event) => {
      if (this.rpc !== rpc || stream.cancel !== stop) return;
      if (event?.type === "end") { conversation.streamProblem = "This chat’s stream ended"; stream.requests = []; }
      else if (event?.sessionId === id) {
        try { conversation.apply(event); }
        catch { conversation.streamProblem = "This chat’s history could not be read"; }
        this.options.ledger.observe(this.id, id, conversation.submissions, conversation.queued);
        if (event.currentRequests && event.currentRequests.version !== stream.version) void this.readRequests(id, stream, event.currentRequests).catch(() => { stream.requests = []; });
      }
      this.options.changed();
    }, (error) => {
      if (stream.cancel !== stop) return;
      stream.requests = [];
      conversation.streamProblem = recordMissing(error) ? "This chat is no longer on this computer" : "This chat could not be followed";
      this.options.changed();
    }, (subscriptionId) => { if (this.rpc === rpc) void rpc.call("agentSession.unsubscribe", { sessionId: id, subscriptionId }).catch(() => {}); });
    const stop = cancel;
    stream.cancel = stop;
  }

  private async readRequests(id: string, stream: Stream, marker: any): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || marker.sessionId !== id || marker.contract !== CURRENT_REQUESTS) throw Error("Unsupported request version");
    stream.version = marker.version;
    let cursor = 0, size = 0, json = "";
    while (this.rpc === rpc && stream.version === marker.version) {
      const part = await rpc.call("agentSession.currentRequests", { sessionId: id, version: marker.version, cursor });
      if (this.rpc !== rpc || stream.version !== marker.version) return;
      if (part.restart && part.marker?.version !== marker.version) return this.readRequests(id, stream, part.marker);
      if (part.marker?.version !== marker.version || typeof part.json !== "string" || (size += part.json.length) > REQUEST_BYTES_MAX) throw Error("Chat request changed");
      json += part.json;
      if (part.nextCursor === null) {
        stream.requests = (JSON.parse(json) as JournalItem[]).filter((item) => !item.shortened && isRequest(item.body) && item.body.resolution?.state === "pending");
        this.options.changed();
        return;
      }
      if (!Number.isSafeInteger(part.nextCursor) || part.nextCursor <= cursor) throw Error("Invalid request cursor");
      cursor = part.nextCursor;
    }
  }

  async older(id: string): Promise<void> {
    const conversation = this.streams.get(id)?.conversation, cursor = conversation?.oldest();
    if (!conversation || !cursor || !this.rpc || conversation.loadingOlder) return;
    conversation.loadingOlder = true;
    this.options.changed();
    try { conversation.older((await this.rpc.call("agentSession.history", { sessionId: id, direction: "before", cursor, limit: HISTORY_PAGE })).page); }
    finally { conversation.loadingOlder = false; this.options.changed(); }
  }

  /** A tool's complete output. A failure keeps the summary and can be retried. */
  async fetchFull(id: string, itemId: string): Promise<void> {
    const conversation = this.streams.get(id)?.conversation;
    if (!conversation || conversation.full.get(itemId)?.state === "loading") return;
    conversation.full.set(itemId, { state: "loading" });
    conversation.version++;
    this.options.changed();
    try {
      if (!this.rpc) throw Error("Disconnected");
      const { item } = await this.rpc.call("agentSession.item", { sessionId: id, itemId });
      const payload = item?.body?.output ?? item?.body?.patch;
      if (item?.itemId !== itemId || typeof payload?.head !== "string") throw Error("This computer no longer has the full output");
      conversation.full.set(itemId, { state: "ready", text: payload.head });
    } catch (error) {
      conversation.full.set(itemId, { state: "failed", error: error instanceof Error ? error.message : "Could not load" });
    }
    conversation.version++;
    this.options.changed();
  }

  private readTerminal(handle: string, stream: Stream): void {
    const rpc = this.rpc!;
    let stopped = false;
    const poll = async () => {
      try {
        const { terminal } = await rpc.call("terminal.read", { terminal: handle, limit: TERMINAL_LINES });
        if (stopped || this.rpc !== rpc) return;
        stream.conversation.terminal((terminal.tail as string[]).join("\n"), terminal.status === "running");
      } catch { if (!stopped) stream.conversation.streamProblem = "This terminal could not be read"; }
      if (stopped || this.rpc !== rpc) return;
      this.options.changed();
      stream.timer = this.options.clock.setTimeout(() => { void poll(); }, TERMINAL_POLL_MS);
    };
    stream.cancel = () => { stopped = true; };
    void poll();
  }

  // Reads the phone and the glasses share

  read(method: string, params: object = {}): Promise<any> {
    return this.rpc ? this.rpc.call(method, params) : Promise.reject(Error("Disconnected"));
  }

  // Writes. Callers revalidate their target first; nothing here is ever repeated.

  private async mutate(method: string, domain: string, sessionId: string, fields: object, id = this.newId()): Promise<WriteOutcome> {
    const rpc = this.rpc, fence = this.streams.get(sessionId)?.conversation.fence ?? 0;
    if (!rpc) return { kind: "not-sent" };
    if (fence < 1) return { kind: "refused", code: "no_fence", message: "This chat has not loaded yet" };
    return settle(rpc.call(method, mutationParams(domain, sessionId, fence, fields, id)));
  }

  newId(): string { return operationId(this.options.clock.now()); }

  /** Send one message once. The ledger holds it from before dispatch until the host accounts for it. */
  async sendMessage(sessionId: string, text: string, timing: "queue" | "steer"): Promise<WriteOutcome> {
    const { ledger, clock } = this.options;
    const id = this.newId();
    const trimmed = text.trimEnd();
    ledger.begin({ id, hostId: this.id, target: sessionId, kind: "message", text: trimmed, timing, sentAt: clock.now() });
    const conversation = this.streams.get(sessionId)?.conversation;
    conversation?.own.add("orca:" + id);
    const body = { kind: "message", role: "user", blocks: [{ type: "text", text: trimmed }] };
    const outcome = await this.mutate("agentSession.send", "agentSession.send", sessionId, { ...(timing === "queue" ? { delivery: "queue-if-active" } : {}), body }, id);
    ledger.settle(id, outcome);
    if (conversation) ledger.observe(this.id, sessionId, conversation.submissions, conversation.queued);
    if (ledger.blocking(this.id, sessionId)?.id === id) void this.check(id);
    return outcome;
  }

  /** Lookups under way, and whether the computer came back during one. */
  private checks = new Map<string, { again: boolean }>();

  /** Ask the host, read-only, whether it has this exact write. Bounded, and never a resend. */
  async check(id: string): Promise<void> {
    const { ledger, clock } = this.options;
    const write = ledger.unconfirmed(this.id).find((entry) => entry.id === id);
    const running = this.checks.get(id);
    if (running) running.again = true;
    if (!write || running) return;
    const check = { again: false };
    this.checks.set(id, check);
    ledger.checking(id);
    let note = "This computer is offline. It will be checked again on reconnect.";
    try {
      for (const delay of CHECK_DELAYS_MS) {
        if (delay) await new Promise<void>((resolve) => clock.setTimeout(resolve, delay));
        const rpc = this.rpc;
        if (!rpc) break;
        try { note = write.kind === "launch" ? await this.checkLaunch(rpc, write) : await this.checkMessage(rpc, write); }
        catch { note = "The check was interrupted. Nothing was resent."; }
        if (!ledger.unconfirmed(this.id).some((entry) => entry.id === id)) return;
      }
    } finally {
      this.checks.delete(id);
      ledger.inconclusive(id, note);
      this.options.changed();
      if (check.again) void this.check(id);
    }
  }

  private async checkMessage(rpc: OrcaRpc, write: PendingWrite): Promise<string> {
    const { page } = await rpc.call("agentSession.history", { sessionId: write.target, direction: "tail", limit: HISTORY_TAIL_CHECK });
    if (page?.sessionId !== write.target) return "This computer answered for another chat";
    this.options.ledger.observe(this.id, write.target, page.submissions ?? [], page.queuedMessages ?? []);
    if (!this.has(HostCapability.SendRecorded)) return "This computer cannot look up a single message";
    const { recorded } = await rpc.call("agentSession.sendRecorded", { sessionId: write.target, clientMessageId: write.id });
    return recorded === true ? "This computer has a record of the message, but not of what became of it" : "This computer has no record of the message yet";
  }

  private async checkLaunch(rpc: OrcaRpc, write: PendingWrite): Promise<string> {
    const reserved = launchSession(write);
    const { page } = await rpc.call("agentSession.history", { sessionId: reserved, direction: "tail", limit: 1 });
    if (page?.sessionId === reserved) { this.options.ledger.launched(write.id); return ""; }
    return "This computer has not listed the new chat";
  }

  respond(sessionId: string, item: JournalItem, choice: { optionId: string } | { answers: Answer[] }): Promise<WriteOutcome> {
    const kind = item.body.kind as "approval" | "question";
    return this.mutate(kind === "approval" ? "agentSession.respondToApproval" : "agentSession.respondToQuestion", "agentSession.respondTo:" + kind, sessionId,
      { itemId: item.itemId, expectedRevision: item.revision, ...choice });
  }

  /** Reopen a closed chat on its computer. It keeps its id and history. */
  async reopen(sessionId: string): Promise<WriteOutcome> {
    const outcome = this.rpc ? await settle(this.rpc.call("agentSession.reveal", { sessionId })) : { kind: "not-sent" as const };
    this.invalidate();
    return outcome;
  }

  async bot(method: "mark" | "comment" | "status" | "snooze", params: object): Promise<WriteOutcome> {
    const outcome = this.rpc ? await settle(this.rpc.call("bots.items.owner." + method, params)) : { kind: "not-sent" as const };
    this.invalidate();
    return outcome;
  }

  /** Stop exactly this turn. Without a turn id Orca would stop whatever is running, so there is no such call here. */
  cancelTurn(sessionId: string, turnId: string): Promise<WriteOutcome> {
    return this.mutate("agentSession.cancel", "agentSession.cancel", sessionId, { turnId });
  }

  /** Start a chat under an id reserved here, so a lost answer can be matched to the one chat it made. */
  async launch(workspaceId: string, agent: string): Promise<{ outcome: WriteOutcome; sessionId: string }> {
    const { ledger, clock } = this.options;
    const id = this.newId(), sessionId = crypto.randomUUID();
    ledger.begin({ id, hostId: this.id, target: workspaceId, kind: "launch", text: `${agent}\n${sessionId}`, sentAt: clock.now() });
    const outcome: WriteOutcome = this.rpc ? await settle(this.rpc.call("agent.launch", { agent, operationId: id, sessionId, surface: "chat", presentation: "background",
      target: { kind: "existing", worktree: "id:" + workspaceId } })) : { kind: "not-sent" };
    ledger.settle(id, outcome);
    if (ledger.blocking(this.id, workspaceId)?.id === id) void this.check(id);
    this.invalidate();
    return { outcome, sessionId: outcome.kind === "done" ? outcome.value?.outcome?.sessionId ?? sessionId : sessionId };
  }

  /** Type into a CLI agent's pane. A terminal has no message ids, so an unproven write stays locked until a person looks. */
  async sendTerminal(handle: string, text: string): Promise<WriteOutcome> {
    const { ledger, clock } = this.options;
    const id = this.newId();
    ledger.begin({ id, hostId: this.id, target: handle, kind: "message", text, sentAt: clock.now() });
    let outcome: WriteOutcome = this.rpc ? await settle(this.rpc.call("terminal.send", { terminal: handle, text, enter: true, agentPrompt: true, requireWriteSettlement: true, requireAgentStatus: "sendable" })) : { kind: "not-sent" };
    outcome = terminalOutcome(outcome, id);
    ledger.settle(id, outcome);
    return outcome;
  }
}

/** A launch write's text is its agent and, on the next line, the session id reserved for it. */
export function launchSession(write: PendingWrite): string { return write.text.split("\n")[1] ?? ""; }

function terminalOutcome(outcome: WriteOutcome, id: string): WriteOutcome {
  if (outcome.kind !== "done") return outcome;
  const send = outcome.value?.send, settlement = send?.writeSettlement?.outcome;
  if (settlement === "unverifiable") return { kind: "unknown", message: "The text may be in the terminal without Enter" };
  if (send?.accepted === true && settlement !== "refused") return { kind: "done", value: { clientMessageId: id } };
  if (settlement === "refused" || send?.refusedReason) return { kind: "refused", code: send.refusedReason ?? send.writeSettlement.reason, message: "The terminal did not take the text" };
  return { kind: "unknown", message: "The terminal did not confirm the text" };
}

function recordMissing(error: unknown): boolean { return error instanceof RpcError && error.data?.refusal?.details?.reason === "recordMissing"; }

const TERMINAL_HANDLE = "term_";
/** Orca prefixes terminal handles; a session id is a bare UUID. */
export function isTerminal(id: string): boolean { return id.startsWith(TERMINAL_HANDLE); }
