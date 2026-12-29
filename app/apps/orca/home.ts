/** The five destinations, across every paired computer: a list and a preview of the row in focus. */
import type { GrayImage } from "../../graphics/image";
import { truncateText, wrapText } from "../../graphics/textwrap";
import type { HostSession } from "./host-session";
import { sortAgents, type AgentRow, type AgentState, type Workspace } from "./inventory";
import { LIST_SHARE, SECTION_LABELS, type Preferences, type Section } from "./preferences";
import { paintFocus, Shade, type OrcaInput, type Screen, type Surface } from "./screen";

export type Target =
  | { kind: "agent"; hostId: string; key: string }
  | { kind: "request"; hostId: string; key: string }
  | { kind: "unconfirmed"; hostId: string; id: string }
  | { kind: "workspace"; hostId: string; id: string }
  | { kind: "shell"; hostId: string; handle: string }
  | { kind: "bot"; hostId: string; id: string }
  | { kind: "item"; hostId: string; botId: string; uid: string }
  | { kind: "access"; hostId: string; id: string }
  | { kind: "automation"; hostId: string; id: string }
  | { kind: "thread"; hostId: string; session: string }
  | { kind: "pair" };
export type HomeRow = {
  key: string; label: string; depth?: number; mark?: string; hostId?: string;
  /** Selecting it folds or unfolds the rows beneath. */
  folds?: boolean;
  target?: Target;
  preview: { heading: string; state: string; text: string };
};
export type HomeOptions = {
  hosts(): HostSession[];
  preferences(): Preferences;
  unconfirmed(): { id: string; hostId: string; text: string }[];
  open(target: Target): void;
  find(): void;
  /** The outcome of something just done from here. */
  notice(): string;
};
export type HomeFilter = { text: string; hostId?: string };

const STATE_WORDS: Record<AgentState, string> = { working: "Working", waiting: "Needs you", paused: "Paused by a usage limit", failed: "Failed", finished: "Finished", new: "Nothing sent yet", unknown: "Unknown" };
const STATE_MARKS: Record<AgentState, string> = { working: "●", waiting: "?", paused: "‖", failed: "!", finished: "✓", new: "○", unknown: "…" };
const OFFLINE_MARK = "×";
const FIND = "Find";
const GAP = 8;
const STRIP_GAP = 16;
const ROW_PAD = 2;
const DEPTH_INDENT = 10;

export class Home implements Screen {
  section: Section;
  filter: HomeFilter = { text: "" };
  /** The section strip has focus rather than the list. */
  strip?: number;
  private readonly selected = new Map<Section, string>();
  private readonly scroll = new Map<Section, number>();
  private readonly folded = new Set<string>();
  private last = new Map<Section, HomeRow[]>();
  private gone?: { row: HomeRow; index: number };

  constructor(private readonly options: HomeOptions) { this.section = options.preferences().home; }

  // Rows

  private hosts(): HostSession[] { return this.options.hosts().filter((host) => !this.filter.hostId || host.id === this.filter.hostId); }

  agentRow(host: HostSession, row: AgentRow, extra: Partial<HomeRow> = {}): HomeRow {
    const stale = !host.online;
    return {
      key: row.key, hostId: host.id, label: row.name, mark: stale ? OFFLINE_MARK : STATE_MARKS[row.state], target: { kind: "agent", hostId: host.id, key: row.key },
      preview: { heading: `${row.workspace}${row.branch ? " · " + row.branch : ""}`, state: stale ? `${host.label} is offline. Last seen ${STATE_WORDS[row.state].toLowerCase()}.` : STATE_WORDS[row.state],
        text: (row.state === "working" && row.tool) || row.preview || row.prompt || "No update yet" }, ...extra,
    };
  }

  private build(section: Section): HomeRow[] {
    const hosts = this.hosts();
    if (!this.options.hosts().length) return [{ key: "pair", label: "Pair a computer", target: { kind: "pair" }, preview: { heading: "", state: "No computer is paired", text: "Set one up on your phone." } }];
    const rows = hosts.flatMap((host): HomeRow[] => {
      const { agents, workspaces, panes, bots, access, automations } = host.inventory;
      const keyed = (kind: string, id: string) => `${host.id}/${kind}/${id}`;
      switch (section) {
        case "active": return [];
        case "needs": return [
          ...this.options.unconfirmed().filter((write) => write.hostId === host.id).map((write): HomeRow => ({ key: keyed("write", write.id), hostId: host.id, mark: "!", label: "Unconfirmed: " + write.text.split("\n")[0],
            target: { kind: "unconfirmed", hostId: host.id, id: write.id }, preview: { heading: host.label, state: "Don’t resend", text: write.text } })),
          ...sortAgents(agents.filter((row) => row.state === "waiting" || row.state === "paused"))
            .map((row) => this.agentRow(host, row, { target: { kind: row.state === "waiting" && row.session ? "request" : "agent", hostId: host.id, key: row.key } })),
          ...bots.flatMap((bot) => bot.items.filter((item) => item.ask || item.unread).map((item): HomeRow => this.itemRow(host, bot.id, bot.name, item))),
          ...access.map((request): HomeRow => ({ key: keyed("access", request.id), hostId: host.id, mark: "?", label: `${request.requester} asks for access`, target: { kind: "access", hostId: host.id, id: request.id },
            preview: { heading: bots.find((bot) => bot.id === request.botId)?.name ?? "A bot", state: "Access request", text: `From ${request.source}, ${request.workspace}` } })),
        ];
        case "projects": {
          const names = new Map(workspaces.map((tree) => [tree.repoId, tree.repo]));
          return [...names].flatMap(([repoId, repo]) => {
            const trees = workspaces.filter((tree) => tree.repoId === repoId), key = keyed("repo", repoId);
            const head: HomeRow = { key, hostId: host.id, label: repo, folds: true, mark: this.folded.has(key) ? "+" : "−", preview: { heading: host.label, state: plural(trees.length, "workspace"), text: trees.map((tree) => tree.name).join("\n") } };
            const nested = (parent: string | undefined, depth: number): HomeRow[] => trees
              .filter((tree) => parent === undefined ? !trees.some((other) => other.id === tree.parentId) : tree.parentId === parent)
              .flatMap((tree) => [this.workspaceRow(host, tree, depth, agents, panes.filter((pane) => pane.workspaceId === tree.id).length), ...nested(tree.id, depth + 1)]);
            return [head, ...(this.folded.has(key) ? [] : nested(undefined, 1))];
          });
        }
        case "bots": return [
          ...bots.flatMap((bot): HomeRow[] => {
            const key = keyed("bot", bot.id), running = bot.chats.reduce((sum, chat) => sum + chat.workers.length, 0);
            return [{ key, hostId: host.id, label: bot.name, mark: bot.paused ? "‖" : "●", target: { kind: "bot", hostId: host.id, id: bot.id },
              preview: { heading: host.label, state: bot.paused ? "Paused" : `${plural(bot.chats.length, "chat")}, ${plural(running, "worker")}`, text: bot.chats.find((chat) => chat.home)?.preview || "No messages yet" } },
            ...bot.items.filter((item) => item.ask || item.unread).map((item) => ({ ...this.itemRow(host, bot.id, bot.name, item), depth: 1 }))];
          }),
          ...automations.map((entry): HomeRow => ({ key: keyed("automation", entry.id), hostId: host.id, mark: entry.enabled ? "●" : "‖", label: entry.name, target: { kind: "automation", hostId: host.id, id: entry.id },
            preview: { heading: host.label, state: entry.enabled ? "Automation" : "Automation, off", text: "" } })),
        ];
        case "threads": return [...new Map([...agents.filter((row) => row.session).map((row) => [row.session!, { session: row.session!, name: row.name, agent: row.agent }] as const), ...host.threads]).values()].map((thread): HomeRow => {
          const live = agents.find((row) => row.session === thread.session);
          return live ? this.agentRow(host, live, { key: keyed("thread", thread.session), label: thread.name || live.name })
            : { key: keyed("thread", thread.session), hostId: host.id, mark: "○", label: thread.name || "Untitled chat", target: { kind: "thread", hostId: host.id, session: thread.session }, preview: { heading: host.label, state: "Closed", text: thread.agent } };
        });
      }
    });
    if (section === "active") {
      const all = hosts.flatMap((host) => host.inventory.agents.map((row) => ({ host, row })));
      const order = new Map(sortAgents(all.map((entry) => entry.row)).map((row, index) => [row.key, index]));
      rows.push(...all.sort((a, b) => order.get(a.row.key)! - order.get(b.row.key)!).map(({ host, row }) => this.agentRow(host, row)));
    }
    const words = this.filter.text.toLowerCase().split(/\s+/).filter(Boolean);
    return words.length ? rows.filter((row) => { const text = `${row.label} ${row.preview.heading} ${row.preview.text}`.toLowerCase(); return words.every((word) => text.includes(word)); }) : rows;
  }

  private itemRow(host: HostSession, botId: string, bot: string, item: { uid: string; number: number; title: string; ask?: string }): HomeRow {
    return { key: `${host.id}/item/${item.uid}`, hostId: host.id, mark: item.ask ? "?" : "•", label: `#${item.number} ${item.title}`, target: { kind: "item", hostId: host.id, botId, uid: item.uid },
      preview: { heading: bot, state: item.ask ? "Asks you" : "New activity", text: item.ask ?? item.title } };
  }

  private workspaceRow(host: HostSession, tree: Workspace, depth: number, agents: readonly AgentRow[], panes: number): HomeRow {
    const own = agents.filter((row) => row.workspaceId === tree.id), working = own.filter((row) => row.state === "working").length;
    return { key: `${host.id}/workspace/${tree.id}`, hostId: host.id, depth, label: tree.name, mark: working ? "●" : "○", target: { kind: "workspace", hostId: host.id, id: tree.id },
      preview: { heading: `${host.label} · ${tree.branch}`, state: `${plural(own.length, "agent")}, ${plural(panes, "terminal")}`, text: own.map((row) => `${STATE_MARKS[row.state]} ${row.name}`).join("\n") } };
  }

  /** The section's rows. A selected row that disappears keeps its slot until the wearer moves. */
  rows(): HomeRow[] {
    const rows = this.build(this.section), key = this.selected.get(this.section);
    const before = this.last.get(this.section);
    if (key && !rows.some((row) => row.key === key)) {
      const index = before?.findIndex((row) => row.key === key) ?? -1;
      if (index >= 0 && this.gone?.row.key !== key) this.gone = { row: { ...before![index]!, target: undefined, folds: false, mark: OFFLINE_MARK, preview: { heading: before![index]!.preview.heading, state: "No longer here", text: "" } }, index };
      if (this.gone?.row.key === key) rows.splice(Math.min(this.gone.index, rows.length), 0, this.gone.row);
      else this.selected.delete(this.section);
    }
    this.last.set(this.section, rows);
    return rows;
  }

  current(rows = this.rows()): HomeRow | undefined {
    return rows.find((row) => row.key === this.selected.get(this.section)) ?? rows[0];
  }

  // Input

  private strips(): (Section | typeof FIND)[] { return [...this.options.preferences().order, FIND]; }

  show(section: Section, key?: string): void {
    this.section = section;
    this.strip = undefined;
    if (key) this.selected.set(section, key);
  }

  input(input: OrcaInput): boolean {
    const strips = this.strips();
    if (this.strip !== undefined) {
      if (input === "up" || input === "down") {
        this.strip = (this.strip + (input === "down" ? 1 : strips.length - 1)) % strips.length;
        const next = strips[this.strip]!;
        if (next !== FIND) this.section = next;
      } else {
        const find = input === "select" && strips[this.strip] === FIND;
        this.strip = undefined;
        if (find) this.options.find();
      }
      return true;
    }
    const rows = this.rows(), current = this.current(rows), index = current ? rows.indexOf(current) : -1;
    if (input === "back") {
      if (this.filter.text || this.filter.hostId) { this.filter = { text: "" }; return true; }
      const { home } = this.options.preferences();
      if (this.section !== home) { this.section = home; return true; }
      return false;
    }
    if (input === "select") {
      if (current?.folds) { if (!this.folded.delete(current.key)) this.folded.add(current.key); this.selected.set(this.section, current.key); }
      else if (current?.target) { this.selected.set(this.section, current.key); this.options.open(current.target); }
      return true;
    }
    const next = index + (input === "down" ? 1 : -1);
    if (next < 0 || next >= rows.length) { this.strip = strips.indexOf(this.section); return true; }
    this.selected.set(this.section, rows[next]!.key);
    if (this.gone && rows[next]!.key !== this.gone.row.key) this.gone = undefined;
    return true;
  }

  // Painting

  private count(section: Section): string {
    if (section !== "active" && section !== "needs") return "";
    const count = section === "active" ? this.hosts().reduce((sum, host) => sum + host.inventory.agents.filter((row) => row.state === "working").length, 0) : this.build("needs").length;
    return count ? ` ${count}` : "";
  }

  paint(image: GrayImage, { viewport, fonts }: Surface): void {
    const { padding, width, height } = viewport, { small, body } = fonts, inner = width - padding.left - padding.right;
    const rows = this.rows(), current = this.current(rows), preferences = this.options.preferences();
    if (current && !this.selected.has(this.section)) this.selected.set(this.section, current.key);

    let x = padding.left;
    const strips = this.strips(), labels = strips.map((entry) => entry === FIND ? FIND : SECTION_LABELS[entry] + this.count(entry));
    const natural = labels.reduce((sum, label) => sum + small.measureText(label) + STRIP_GAP, 0);
    const gap = natural > inner ? GAP : STRIP_GAP;
    strips.forEach((entry, index) => {
      const focused = this.strip === index, active = entry === this.section;
      const label = natural > inner && !active && !focused ? truncateText(small, labels[index]!, Math.floor((inner - small.measureText(SECTION_LABELS[this.section] + " 99")) / strips.length) - gap) : labels[index]!;
      const labelWidth = small.measureText(label);
      if (x + labelWidth > width - padding.right) return;
      if (focused) paintFocus(image, x - 2, padding.top - 1, labelWidth + 4, small.lineHeight + 2);
      image.drawText(small, x, padding.top, label, active || focused ? Shade.Strong : Shade.Dim);
      if (active) image.drawLine(x, padding.top + small.lineHeight, x + labelWidth, padding.top + small.lineHeight, Shade.Dim);
      x += labelWidth + gap;
    });
    const top = padding.top + small.lineHeight + 5;

    const offline = this.options.hosts().filter((host) => !host.online).map((host) => `${host.label}: ${host.status === "connecting" ? "connecting" : host.problem || "offline"}`);
    const filter = [this.filter.text && `“${this.filter.text}”`, this.filter.hostId && this.options.hosts().find((host) => host.id === this.filter.hostId)?.label].filter(Boolean).join(", ");
    const footer = this.options.notice() || [filter && `Showing ${filter}. Back clears.`, ...offline].filter(Boolean).join("  ");
    const bottom = height - padding.bottom - (footer ? small.lineHeight + 2 : 0);
    if (footer) image.drawText(small, padding.left, bottom + 2, truncateText(small, footer, inner), Shade.Dim);

    if (!current) { image.drawText(body, padding.left, top + ROW_PAD, this.empty(), Shade.Dim); return; }
    const listWidth = Math.floor(inner * LIST_SHARE[preferences.list]), rowHeight = body.lineHeight + ROW_PAD * 2;
    const visible = Math.max(1, Math.floor((bottom - top) / rowHeight)), index = rows.indexOf(current);
    const scroll = Math.max(0, Math.min(rows.length - visible, Math.max(index - visible + 1, Math.min(index, this.scroll.get(this.section) ?? 0))));
    this.scroll.set(this.section, scroll);
    const tags = preferences.hosts && this.options.hosts().length > 1;
    rows.slice(scroll, scroll + visible).forEach((row, offset) => {
      const y = top + offset * rowHeight, left = padding.left + 4 + (row.depth ?? 0) * DEPTH_INDENT, focused = row === current && this.strip === undefined;
      const host = this.options.hosts().find((entry) => entry.id === row.hostId);
      if (focused) paintFocus(image, padding.left, y, listWidth, rowHeight);
      const tag = tags && host && !row.depth ? truncateText(small, host.label, Math.floor(listWidth / 4)) : "", tagWidth = tag ? small.measureText(tag) + 6 : 0;
      const value = row === current ? Shade.Strong : host?.online === false ? Shade.Faint : Shade.Text;
      image.drawText(body, left, y + ROW_PAD, truncateText(body, `${row.mark ?? " "} ${row.label}`, padding.left + listWidth - left - tagWidth - 4), value);
      if (tag) image.drawText(small, padding.left + listWidth - tagWidth + 2, y + ROW_PAD, tag, Shade.Dim);
    });
    if (scroll + visible < rows.length) image.drawText(small, padding.left + listWidth - small.measureText("▼"), bottom - small.lineHeight, "▼", Shade.Strong);

    const divider = padding.left + listWidth + GAP / 2, side = divider + GAP, sideWidth = width - padding.right - side;
    image.drawLine(divider, top, divider, bottom - 1, Shade.Rule);
    let y = top + ROW_PAD;
    const write = (text: string, value: number, font = body) => {
      for (const line of wrapText(font, text, sideWidth, { breakLongWords: true })) {
        if (y + font.lineHeight > bottom) return;
        image.drawText(font, side, y, line, value);
        y += font.lineHeight;
      }
    };
    write(current.label, Shade.Strong);
    write(current.preview.heading, Shade.Dim, small);
    write(current.preview.state, Shade.Strong, small);
    y += ROW_PAD * 2;
    write(current.preview.text, Shade.Text);
  }

  private empty(): string {
    if (this.filter.text || this.filter.hostId) return "Nothing matches";
    if (this.hosts().some((host) => host.status === "connecting" && !host.epoch)) return "Connecting…";
    return this.section === "needs" ? "Nothing needs you" : "Nothing here yet";
  }
}

function plural(count: number, word: string): string { return `${count} ${word}${count === 1 ? "" : "s"}`; }
