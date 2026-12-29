/** What one computer has: agents, workspaces, panes and bots, keyed by the host's own identities. */

/** `new`: open, with nothing said in it yet. */
export type AgentState = "working" | "waiting" | "paused" | "failed" | "finished" | "new" | "unknown";
export type AgentRow = {
  /** Stable across refreshes and reordering. */
  key: string; hostId: string;
  session?: string;
  terminal?: string;
  /** Which process a terminal handle meant when it was read; a reused handle has another. */
  incarnation?: string;
  paneKey: string; parentPaneKey?: string;
  workspaceId: string; workspace: string; branch: string; repo: string;
  name: string; agent: string; state: AgentState; preview: string; prompt: string; tool: string; updatedAt: number;
  /** The bot chat this session is, when it is one. */
  bot?: { id: string; name: string; home: boolean };
};
export type Workspace = { id: string; instance: string; repoId: string; repo: string; name: string; branch: string; path: string; parentId?: string; updatedAt: number };
export type Pane = { handle: string; incarnation: string; workspaceId: string; title: string; paneKey: string; preview: string; kind: "agent" | "shell"; live: boolean };
export type BotChat = { id: string; title: string; home: boolean; closed: boolean; preview: string; updatedAt: number; workers: BotWorker[] };
export type BotWorker = { key: string; title: string; session?: string; paneKey?: string };
/** Orca's status for an item waiting on its owner. */
export const NEEDS_YOU = "needs_you";
export type BotItem = { uid: string; number: number; title: string; status: string; /** The bot's comment, then its questions and their choices. */ ask?: string; chatId?: string; lastEventId: string; othersLastEventId: string; snoozedUntil: number | null; unread: boolean };
export type Bot = { id: string; name: string; agent: string; paused: boolean; chats: BotChat[]; items: BotItem[] };
export type AccessRequest = { id: string; botId: string; requester: string; source: string; workspace: string; expiresAt: number };
export type Automation = { id: string; name: string; enabled: boolean };

/** A chat the computer keeps, whether or not it is open there. */
export type Thread = { session: string; name: string; agent: string };
export type Inventory = { agents: AgentRow[]; workspaces: Workspace[]; panes: Pane[]; bots: Bot[]; access: AccessRequest[]; automations: Automation[] };
export const EMPTY_INVENTORY: Inventory = { agents: [], workspaces: [], panes: [], bots: [], access: [], automations: [] };

const SESSION_ADDRESS = "orca_session_id:";
const STRUCTURED_PANE = /^structured-agent-session-(.+):[^:]+$/;
const BRANCH_REF = /^refs\/heads\//;
const text = (value: unknown): string => typeof value === "string" ? value : "";

function agentState(row: any, limited: ReadonlySet<string>): AgentState {
  if (limited.has(text(row.orcaSessionId)) || row.mainAgent?.failure?.usageLimit) return "paused";
  if (row.restoredUnconfirmed) return "unknown";
  switch (row.state) {
    case "working": return "working";
    case "blocked": case "waiting": case "permission": return "waiting";
    case "done": return row.mainAgent?.outcome === "failure" ? "failed" : "finished";
    default: return "unknown";
  }
}

export function readWorkspaces(ps: any): Workspace[] {
  if (!Array.isArray(ps?.worktrees)) throw Error("Unsupported Orca inventory");
  return ps.worktrees.filter((tree: any) => typeof tree?.worktreeId === "string" && !tree.isArchived).map((tree: any) => ({
    id: tree.worktreeId, instance: text(tree.worktreeInstanceId), repoId: text(tree.repoId), repo: text(tree.repo),
    name: text(tree.displayName) || text(tree.repo), branch: text(tree.branch).replace(BRANCH_REF, ""), path: text(tree.path),
    parentId: text(tree.parentWorktreeId) || undefined, updatedAt: Number(tree.lastActivityAt) || 0,
  }));
}

export function readPanes(list: any, agentHandles: ReadonlySet<string>): Pane[] {
  if (!Array.isArray(list?.terminals)) throw Error("Unsupported Orca terminals");
  return list.terminals.filter((pane: any) => typeof pane?.handle === "string").map((pane: any) => ({
    handle: pane.handle, incarnation: text(pane.incarnationId), workspaceId: text(pane.worktreeId), title: text(pane.title) || "Terminal",
    paneKey: `${pane.tabId}:${pane.leafId}`, preview: text(pane.preview), live: pane.connected === true && pane.verdict !== "lost",
    kind: agentHandles.has(pane.handle) || agentHandles.has(`${pane.tabId}:${pane.leafId}`) ? "agent" as const : "shell" as const,
  }));
}

export function readAgents(hostId: string, ps: any, list: any, tabs: any, bots: readonly Bot[], limited: ReadonlySet<string>): { agents: AgentRow[]; panes: Pane[] } {
  const chats = new Map(bots.flatMap((bot) => bot.chats.map((chat) => [chat.id, { id: bot.id, name: bot.name, home: chat.home }] as const)));
  const terminals = new Map<string, any>((list?.terminals ?? []).map((pane: any) => [`${pane.tabId}:${pane.leafId}`, pane]));
  const agents: AgentRow[] = [];
  const handles = new Set<string>();
  for (const tree of ps.worktrees) {
    for (const row of tree.agents ?? []) {
      if (typeof row?.paneKey !== "string") continue;
      const address = text(row.address);
      const session = address.startsWith(SESSION_ADDRESS) ? address.slice(SESSION_ADDRESS.length) : STRUCTURED_PANE.exec(row.paneKey)?.[1];
      const pane = session ? undefined : terminals.get(row.paneKey);
      if (!session) handles.add(row.paneKey);
      agents.push({
        key: session ? `${hostId}/session/${session}` : `${hostId}/pane/${row.paneKey}`,
        hostId, session, terminal: session ? undefined : text(pane?.handle) || address || undefined, incarnation: text(pane?.incarnationId) || undefined,
        paneKey: row.paneKey, parentPaneKey: text(row.parentPaneKey) || undefined, workspaceId: text(tree.worktreeId),
        workspace: text(tree.displayName) || text(tree.repo), branch: text(tree.branch).replace(BRANCH_REF, ""), repo: text(tree.repo),
        name: text(row.conversationName) || text(row.displayName) || text(row.taskTitle) || text(row.agentType) || "Agent", agent: text(row.agentType),
        state: agentState(row, limited), preview: text(row.lastAssistantMessage), prompt: text(row.prompt), tool: text(row.toolInput) || text(row.toolName),
        updatedAt: Number(row.updatedAt) || 0, bot: session ? chats.get(session) : undefined,
      });
    }
  }
  // Orca lists a chat with its workspace only once something has been said in it.
  const listed = new Set(agents.map((row) => row.session));
  for (const { worktree, tabs: open } of tabs?.snapshots ?? []) {
    const tree = ps.worktrees.find((entry: any) => entry.worktreeId === worktree);
    for (const tab of tree ? open ?? [] : []) {
      if (tab?.type !== "agent-session" || typeof tab.sessionId !== "string" || listed.has(tab.sessionId)) continue;
      listed.add(tab.sessionId);
      agents.push({ key: `${hostId}/session/${tab.sessionId}`, hostId, session: tab.sessionId, paneKey: text(tab.id), workspaceId: worktree, workspace: text(tree.displayName) || text(tree.repo),
        branch: text(tree.branch).replace(BRANCH_REF, ""), repo: text(tree.repo), name: text(tab.title) || "New chat", agent: text(tab.agent), state: "new", preview: "", prompt: "", tool: "", updatedAt: 0, bot: chats.get(tab.sessionId) });
    }
  }
  return { agents, panes: readPanes(list, handles) };
}

export function readBots(list: any, trees: ReadonlyMap<string, any>, items: ReadonlyMap<string, any>): Bot[] {
  return (Array.isArray(list?.bots) ? list.bots : []).filter((bot: any) => typeof bot?.id === "string").map((bot: any): Bot => {
    const seen = eventNumber(items.get(bot.id)?.seenEventId);
    return {
      id: bot.id, name: text(bot.name), agent: text(bot.chatAgent) || text(bot.agent), paused: bot.paused === true,
      chats: (trees.get(bot.id)?.chats ?? []).map((chat: any): BotChat => ({
        id: text(chat.chatId), title: text(chat.title) || "Chat", home: chat.origin === "home", closed: chat.closed === true, preview: text(chat.preview),
        updatedAt: Number(chat.lastActiveAt) || 0, workers: [...(chat.running ?? []), ...(chat.finished ?? [])].map(readWorker),
      })),
      items: (items.get(bot.id)?.items ?? []).map((item: any): BotItem => {
        const mark = bot.itemActivityMarks?.[item.uid];
        const latest = eventNumber(item.othersLastEventId);
        return { uid: text(item.uid), number: Number(item.number) || 0, title: text(item.title), status: text(item.status), ask: text(item.question?.text) || text(item.question?.gist) || undefined,
          chatId: text(item.chat?.id) || undefined, lastEventId: text(item.lastEventId), othersLastEventId: text(item.othersLastEventId), snoozedUntil: Number(item.snoozedUntil) || null,
          unread: latest > Math.max(seen, Number(mark?.seen) || 0, Number(mark?.cleared) || 0) };
      }),
    };
  });
}

function readWorker(worker: any): BotWorker {
  const paneKey = text(worker.paneKey) || undefined;
  return { key: text(worker.key) || paneKey || text(worker.title), title: text(worker.title) || text(worker.name) || "Worker", paneKey,
    session: text(worker.sessionId) || (paneKey ? STRUCTURED_PANE.exec(paneKey)?.[1] : undefined) };
}

/** Orca event ids are "e" and a counter. */
export function eventNumber(id: unknown): number { return Number(text(id).replace(/^e/, "")) || 0; }

const STATE_ORDER: Record<AgentState, number> = { waiting: 0, paused: 1, working: 2, failed: 3, new: 4, unknown: 5, finished: 6 };
export function sortAgents(rows: readonly AgentRow[]): AgentRow[] {
  return [...rows].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || b.updatedAt - a.updatedAt || a.key.localeCompare(b.key));
}

export function readAccess(result: any): AccessRequest[] {
  return (Array.isArray(result?.value) ? result.value : []).filter((entry: any) => typeof entry?.requestId === "string").map((entry: any) => ({
    id: entry.requestId, botId: text(entry.botId), requester: text(entry.requester?.name) || text(entry.requester?.handle) || "Someone",
    source: text(entry.source), workspace: text(entry.workspaceName), expiresAt: Number(entry.expiresAt) || 0,
  }));
}
