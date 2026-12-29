/** Phone tasks that settle something doubtful or sensitive: a pane, a delivery, an account, an access request, a run. */
import { text, UNCONFIRMED, type Block, type TaskFactory } from "./companion";
import { deliveryLabel } from "./delivery";
import type { OrcaRpc } from "./protocol/rpc";
import { messageText, type JournalItem } from "./protocol/wire";

const TAIL_SHOWN = 40;
const EXCHANGE_SHOWN = 12;
const RUNS_SHOWN = 10;
/** Ctrl+U: clears the line being typed, in shells and in the CLI agents Orca runs. */
const CLEAR_LINE = "\x15";
/** A chat missing from the feed after this long is not one of the open ones. */
const FEED_WAIT_MS = 3_000;
const LIMITED_PROVIDERS = ["claude", "codex"] as const;

const when = (at: number | null | undefined) => at ? new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "";
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function unlock(page: Parameters<TaskFactory>[0], what: string): Block[] {
  const write = page.task.write;
  return write ? [{ kind: "button", id: "unlock", label: "Unlock replies", confirm: `Orca could not prove what happened to this message. ${what} If you unlock it and send again, it may arrive twice.`,
    run: () => { page.options.answer({ action: "release", write }); page.options.leave(); } }] : [];
}

type Pane = { handle: string; incarnationId?: string; title?: string; connected?: boolean; writable?: boolean };
/** What would receive a key. An idle shell has no name of its own, only proof that nothing runs in it; "" means Orca can't tell. */
const running = (process: any): string => process?.foregroundProcess || (process?.foregroundProcessEvidence?.verdict === "live" && process.hasChildProcesses === false ? "the shell" : "");

type PaneView = { pane: Pane; process: string; tail: string[] };

/** One pane: read-only for a plain shell, and three separate repairs after an unproven paste. */
export const terminalTask: TaskFactory = (page) => {
  const { terminal, incarnation, write } = page.task;
  let view: PaneView | undefined, gone = "", spent = false;
  const read = async (): Promise<PaneView | undefined> => {
    const { terminals = [] } = await page.call("terminal.list", {});
    const pane = (terminals as Pane[]).find((entry) => entry.handle === terminal);
    if (!pane || (incarnation && pane.incarnationId !== incarnation)) return undefined;
    const [{ terminal: screen }, { process }] = await Promise.all([page.call("terminal.read", { terminal, limit: TAIL_SHOWN }), page.call("terminal.inspectProcess", { terminal })]);
    return { pane, process: running(process), tail: screen?.tail ?? [] };
  };
  const unchanged = (seen: PaneView) => async () => {
    const now = await read();
    return !!now && now.pane.connected !== false && now.pane.writable !== false && now.pane.incarnationId === seen.pane.incarnationId && now.process === seen.process && same(now.tail, seen.tail);
  };
  const send = (seen: PaneView, fields: object, done: string) => {
    void page.write(unchanged(seen), () => page.call("terminal.send", { terminal, ...fields, requireWriteSettlement: true }), (value) => {
      const outcome = value?.writeSettlement?.outcome ?? value?.send?.writeSettlement?.outcome;
      return outcome === "accepted" ? done : outcome === "refused" ? "The terminal refused it" : UNCONFIRMED;
    }).then((outcome) => {
      const settled = outcome?.kind === "done" && page.notice !== UNCONFIRMED;
      if (outcome && outcome.kind !== "refused" && outcome.kind !== "not-sent" && !settled) { spent = true; page.options.changed(); }
    });
  };
  return {
    load: async () => { view = await read(); gone = view ? "" : "This terminal has closed, or another has taken its place. Nothing can be sent to it from here."; },
    blocks: () => {
      if (gone) return [text(gone, "strong"), ...unlock(page, "Its terminal is gone.")];
      if (!view) return [];
      const seen = view, ready = seen.pane.connected !== false && seen.pane.writable !== false && !!seen.process && !spent;
      const repairs: Block[] = !write ? [] : [
        text(ready ? `The message may be sitting in ${seen.process}’s input. Read the last lines, then choose one.` : spent ? "The last key may or may not have landed. Finish on the computer." : "Orca can’t tell what is running here, so nothing can be sent safely. Finish on the computer.", "strong"),
        { kind: "button", id: "enter", label: "Press Enter only", primary: true, disabled: !ready, confirm: `Press Enter in ${seen.process} on ${page.context}? The text is not pasted again.`, run: () => send(seen, { enter: true }, "Pressed Enter") },
        { kind: "button", id: "clear", label: "Clear the typed line", disabled: !ready, confirm: `Clear what is typed in ${seen.process} on ${page.context}?`, run: () => send(seen, { text: CLEAR_LINE }, "Cleared") },
        ...unlock(page, "Unlock only after reading the terminal below."),
      ];
      return [text(seen.pane.title || seen.process || "Terminal", "strong", seen.process ? `Running ${seen.process}` : "Terminal"), ...repairs, text(seen.tail.join("\n") || "It is empty", "code"),
        { kind: "button", id: "again", label: "Read again", run: () => { void page.refresh(); } }];
    },
  };
};

/** The conversation as its computer has it, beside a message whose receipt never came. */
export const deliveryTask: TaskFactory = (page) => {
  let items: JournalItem[] | undefined;
  const write = page.task.write!;
  return {
    load: async () => { items = (await page.call("agentSession.history", { sessionId: page.task.session, direction: "tail", limit: 100 })).page.items; },
    blocks: () => {
      const view = page.options.delivery(write), settled = view && view.state !== "unconfirmed" && view.state !== "sending";
      const exchange = (items ?? []).filter((item) => item.body.kind === "message").slice(-EXCHANGE_SHOWN);
      return [
        text(view ? deliveryLabel({ id: write, hostId: "", target: "", kind: "message", text: "", sentAt: 0, state: view.state, checking: view.checking }) : "This has been settled", "strong"),
        ...(view?.note ? [text(view.note)] : []),
        ...(page.task.text ? [text(page.task.text, undefined, "Sent from the glasses")] : []),
        ...(view && !settled ? [{ kind: "button" as const, id: "check", label: "Check again", primary: true, disabled: view.checking, run: () => { page.options.answer({ action: "check", write }); void page.refresh(); } }, ...unlock(page, "A matching line below is not proof, and neither is its absence.")] : []),
        ...(items ? [text(`The chat on ${page.context}`, "dim")] : []),
        ...exchange.map((item) => item.body.kind === "message" ? text(messageText(item.body.blocks), undefined, item.body.role === "user" ? "You" : "Agent") : text("")),
      ];
    },
  };
};

type LimitedAgent = { id?: string; cutId?: string; title?: string; eligible?: boolean };

/** A chat stopped by a usage limit: whose account it is, when it resets, and the two ways on. Sign-in stays on the computer. */
export const quotaTask: TaskFactory = (page) => {
  const { session, agent } = page.task;
  const provider = LIMITED_PROVIDERS.find((entry) => entry === agent);
  let usage: any, accounts: any, waiting: any, cut: { switchedAt: number; agent: LimitedAgent } | undefined;
  let feed: { from: OrcaRpc; latest?: any; ready: Promise<void> } | undefined;
  /** One status feed per connection, kept open so that a decision is checked against the latest event. */
  const readWaiting = async () => {
    const rpc = await page.rpc();
    if (feed?.from !== rpc) {
      const next: NonNullable<typeof feed> = feed = { from: rpc, ready: Promise.resolve() };
      next.ready = new Promise<void>((resolve, reject) => {
        setTimeout(resolve, FEED_WAIT_MS);
        rpc.subscribe("agentSession.subscribeStatus", {}, (event) => {
          const entry = event?.type === "status" ? event.session : event?.sessions?.find((summary: any) => summary.sessionId === session);
          if (entry?.sessionId === session) { next.latest = entry; resolve(); }
        }, reject);
      });
    }
    await feed.ready;
    return feed.latest;
  };
  const readCut = async () => {
    if (!provider) return undefined;
    const limited = await page.call("accounts.usageLimitedAgents", { provider, accountId: accounts?.activeAccountId ?? null });
    const entry = (limited.agents as LimitedAgent[]).find((candidate) => candidate.id === session && candidate.cutId && candidate.eligible !== false);
    return entry && limited.switchedAt ? { switchedAt: limited.switchedAt, agent: entry } : undefined;
  };
  return {
    load: async () => {
      [usage, accounts, waiting] = await Promise.all([page.call("agentSession.accountUsage", { sessionId: session }).catch(() => undefined),
        provider ? page.call("accounts.list", { refreshProvider: provider }).then((list) => list[provider]) : undefined, readWaiting()]);
      cut = await readCut().catch(() => undefined);
    },
    blocks: () => {
      if (!waiting && !accounts && !usage) return [];
      const paused = waiting?.usageLimitContinue ?? undefined, limits = usage?.status === "ok" ? usage.rateLimits : undefined;
      const active = accounts?.activeAccountId ?? null;
      return [
        text(paused || waiting?.usageLimitSwitch ? "Paused by a usage limit" : "Not paused any more", "strong", page.context),
        ...(usage?.account?.email ? [text(usage.account.displayName ?? usage.account.email, undefined, "Account in this chat")] : []),
        ...[["5-hour limit", limits?.session], ["Weekly limit", limits?.weekly]].flatMap(([label, window]: any) => window ? [text(`${Math.round(window.usedPercent)}% used${window.resetsAt ? `, resets ${when(window.resetsAt)}` : ""}`, undefined, label)] : []),
        ...(paused ? [{ kind: "button" as const, id: "wait", label: `Continue when it resets, ${when(paused.continueAt ?? paused.resetsAt)}`, primary: true, confirm: `Let ${page.title} go on by itself on ${page.context} at ${when(paused.continueAt ?? paused.resetsAt)}?`, run: () => {
          void page.write(async () => { const now = await readWaiting(); return now?.usageLimitContinue?.turnItemId === paused.turnItemId && now.usageLimitContinue.resetsAt === paused.resetsAt; },
            () => page.call("agentSession.resumeUsageLimitContinue", { sessionId: session, turnItemId: paused.turnItemId, resetsAt: paused.resetsAt }), "It will continue when the limit resets");
        } }] : []),
        ...(cut ? [{ kind: "button" as const, id: "continue", label: "Continue on the chosen account", primary: true, confirm: `Continue ${page.title} on ${page.context} now?`, run: () => {
          const seen = cut!;
          void page.write(async () => same(await readCut(), seen), () => page.call("accounts.continueLimitedAgents", { provider, accountId: active, switchedAt: seen.switchedAt, cutIds: [seen.agent.cutId] }), "Asked it to continue");
        } }] : []),
        ...(accounts?.accounts ?? []).filter((entry: any) => entry.id !== active).map((entry: any): Block => ({ kind: "button", id: "use-" + entry.id, label: `Use ${entry.displayName ?? entry.email}`, confirm: `Switch ${agent} on ${page.context} to ${entry.email}? Other ${agent} chats on that computer use it too. Other computers don’t change.`, run: () => {
          void page.write(async () => { const now = (await page.call("accounts.list", {}))[provider!]; return (now.activeAccountId ?? null) === active && now.accounts.some((candidate: any) => candidate.id === entry.id); },
            () => page.call(provider === "claude" ? "accounts.selectClaude" : "accounts.selectCodex", { accountId: entry.id }), "Switched. The paused chat still needs to continue.");
        } })),
        text(`To sign in to another account, use Orca on ${page.context}.`, "dim"),
        { kind: "button", id: "again", label: "Read again", run: () => { void page.refresh(); } },
      ];
    },
  };
};

type Access = { requestId: string; botId: string; source: string; workspaceName?: string; requester: { id: string; name?: string; handle?: string; detail?: string }; expiresAt?: number };

export const accessTask: TaskFactory = (page) => {
  let request: Access | undefined, bot = "", read = false;
  const find = async (): Promise<Access | undefined> => {
    const reply = await page.call("bots.access.list", {});
    return (reply?.value as Access[] | undefined)?.find((entry) => entry.requestId === page.task.access);
  };
  const decide = (seen: Access, decision: "granted" | "declined") => {
    void page.write(async () => same(await find(), seen), () => page.call("bots.access.decide", { requestId: seen.requestId, decision }), decision === "granted" ? "Access granted" : "Access declined");
  };
  return {
    load: async () => {
      const [found, list] = await Promise.all([find(), page.call("bots.list", {})]);
      request = found; read = true;
      bot = list.bots?.find((entry: any) => entry.id === found?.botId)?.name ?? "";
    },
    blocks: () => {
      if (!read) return [];
      if (!request) return [text("This request has been decided or has expired.", "strong")];
      const seen = request, { requester } = seen, name = requester.name || requester.handle || requester.id;
      return [
        text(name, "strong", "Who is asking"), text([requester.handle, requester.detail, requester.id].filter(Boolean).join("\n"), "dim"),
        text(bot || "A bot this phone can’t see", "strong", "Wants to use"), text([seen.source, seen.workspaceName].filter(Boolean).join(", "), undefined, "From"),
        ...(seen.expiresAt ? [text(when(seen.expiresAt), undefined, "Expires")] : []),
        { kind: "button", id: "grant", label: "Grant access", disabled: !bot, confirm: `Let ${name} use ${bot} on ${page.context}?`, run: () => decide(seen, "granted") },
        { kind: "button", id: "decline", label: "Decline", confirm: `Decline ${name}’s request to use ${bot || "this bot"}?`, run: () => decide(seen, "declined") },
        { kind: "button", id: "later", label: "Decide later", primary: true, run: () => page.options.leave() },
      ];
    },
  };
};

/** The runs as they were recorded. Orca doesn't let a phone run one again. */
export const automationTask: TaskFactory = (page) => {
  let automation: any, runs: any[] | undefined;
  const id = page.task.automation;
  return {
    load: async () => { [{ automation }, { runs }] = await Promise.all([page.call("automation.show", { id }), page.call("automation.runs", { automationId: id, limit: RUNS_SHOWN })]); },
    blocks: () => !runs ? [] : [
      text(automation?.name ?? page.title, "strong", automation?.enabled === false ? "Off" : "On"), ...(automation?.prompt ? [text(automation.prompt, undefined, "Instruction now")] : []),
      ...(runs.length ? [] : [text("It has not run yet")]),
      ...runs.slice(0, RUNS_SHOWN).flatMap((run): Block[] => [
        text([run.status, run.error].filter(Boolean).join(". "), "strong", `Run ${run.runNumber ?? ""}, ${when(run.startedAt ?? run.scheduledFor)}`),
        ...(run.workspaceDisplayName ? [text(run.workspaceDisplayName, undefined, "Workspace then")] : []),
        ...(run.outputSnapshot?.content ? [text(run.outputSnapshot.content, "code", `Saved output${run.outputSnapshot.truncated ? ", shortened" : ""}`)] : [])]),
      text("To run it again, use Orca on the computer.", "dim"),
    ],
  };
};
