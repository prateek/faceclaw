/** Create a workspace, and look at a workspace's page in the computer's own browser. */
import { branchName, text, type TaskFactory } from "./companion";
import type { ScreencastFrame } from "./protocol/screencast";

const REFS_SHOWN = 40;
const ISSUES_SHOWN = 30;
const NO_ISSUE = "";

export const newWorkspaceTask: TaskFactory = (page) => {
  let repo = "", refs: string[] = [], issues: { number: number; title: string }[] = [], names: string[] = [];
  let name = "", base = "", issue = NO_ISSUE, spent = false, made: { name: string; branch: string; path: string; asked: string } | undefined;
  const list = async () => (await page.call("worktree.ps", {})).worktrees as any[];
  return {
    load: async () => {
      const trees = await list(), from = trees.find((tree) => tree.worktreeId === page.task.workspace);
      if (!from) throw Error("The project this started from is gone");
      repo = "id:" + from.repoId;
      names = trees.filter((tree) => tree.repoId === from.repoId).map((tree) => branchName(tree.branch));
      if (refs.length) return;
      const [fallback, found, work] = await Promise.all([page.call("repo.baseRefDefault", { repo }), page.call("repo.searchRefs", { repo, query: "", limit: REFS_SHOWN }),
        page.call("github.listWorkItems", { repo, query: "is:issue is:open", limit: ISSUES_SHOWN }).catch(() => ({ items: [] }))]);
      base = fallback.defaultBaseRef ?? "";
      refs = [...new Set([base, ...found.refs])].filter(Boolean);
      issues = (work.items ?? []).filter((item: any) => item.type === "issue");
    },
    blocks: () => {
      if (made) return [
        text(made.name, "strong", `Created on ${page.context}`), text(`${made.branch}\n${made.path}`, "dim"),
        ...(made.asked !== made.name ? [text(`“${made.asked}” was taken or can’t be a folder name, so Orca used “${made.name}”.`)] : []),
        text("No chat was started. Start one from Projects on the glasses."),
        { kind: "button", id: "leave", label: "Back to the glasses", primary: true, run: () => page.options.leave() },
      ];
      if (!repo) return [];
      return [
        ...(issues.length ? [{ kind: "choice" as const, id: "issue", label: "Issue", value: issue, options: [{ value: NO_ISSUE, label: "None" }, ...issues.map((entry) => ({ value: String(entry.number), label: `#${entry.number} ${entry.title}` }))],
          pick: (value: string) => { issue = value; const chosen = issues.find((entry) => String(entry.number) === value); if (chosen && !name) name = `${chosen.number}-${slug(chosen.title)}`; page.options.changed(); } }] : []),
        { kind: "input", id: "name", hint: "Name", value: name, changed: (value) => { name = value; } },
        { kind: "choice", id: "base", label: "Start from", value: base, options: refs.map((ref) => ({ value: ref, label: ref })), pick: (value) => { base = value; page.options.changed(); } },
        text(names.join(", "), "dim", "Already there"),
        ...(spent ? [text("Creating may have worked. Check the names above before making another.", "strong")] : []),
        { kind: "button", id: "create", label: spent ? "Create another" : "Create workspace", primary: true, confirm: spent ? "The last one may already exist. Create another anyway?" : undefined, run: () => {
          const asked = name.trim();
          if (!asked) { page.notice = "Give it a name first"; page.options.changed(); return; }
          void page.write(async () => (await list()).some((tree) => tree.worktreeId === page.task.workspace), () => page.call("worktree.create", { repo, name: asked, ...(base ? { baseBranch: base } : {}), ...(issue ? { linkedIssue: Number(issue) } : {}) }), "")
            .then((outcome) => {
              spent = outcome?.kind === "unknown";
              const tree = outcome?.kind === "done" ? outcome.value.worktree : undefined;
              if (tree) made = { name: tree.path.split(/[\\/]/).pop(), branch: branchName(tree.branch), path: tree.path, asked };
              page.options.changed();
            });
        } },
      ];
    },
  };
};

function slug(title: string): string { return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40); }

const VIEWPORTS = {
  phone: { label: "Phone", viewportWidth: 390, viewportHeight: 844, mobile: true },
  tablet: { label: "Tablet", viewportWidth: 820, viewportHeight: 1180, mobile: true },
  desktop: { label: "Desktop", viewportWidth: 1280, viewportHeight: 800, mobile: false },
} as const;
type ViewportName = keyof typeof VIEWPORTS;
const FRAME_MAX = 1200;
const JPEG_QUALITY = 72;
const FRAME_INTERVAL_MS = 200;

type Tab = { page: string; title: string; url: string };

export const previewTask: TaskFactory = (page) => {
  const worktree = "id:" + page.task.workspace;
  let tabs: Tab[] | undefined, watching: string | undefined, size: ViewportName = "phone", frame: ScreencastFrame | undefined, stop: (() => void) | undefined, address = "http://localhost:3000";
  const watch = async (tab: string) => {
    stop?.();
    watching = tab; frame = undefined;
    const rpc = await page.rpc(), { label: _label, ...viewport } = VIEWPORTS[size];
    let subscription = "";
    rpc.onFrame = (next) => { frame = next; if (subscription) void rpc.call("browser.screencast.ack", { subscriptionId: subscription, seq: next.sequence }).catch(() => {}); page.options.changed(); };
    const cancel = rpc.subscribe("browser.screencast", { worktree, page: tab, format: "jpeg", quality: JPEG_QUALITY, maxWidth: FRAME_MAX, maxHeight: FRAME_MAX, minFrameIntervalMs: FRAME_INTERVAL_MS, frameAck: 1, ...viewport },
      (event) => { if (event?.type === "ready") subscription = event.subscriptionId; if (event?.type === "end") { stop = undefined; watching = undefined; page.options.changed(); } },
      (error) => { page.notice = (error as { detail?: string }).detail || "This computer can’t show the page"; watching = undefined; page.options.changed(); });
    stop = () => { stop = undefined; rpc.onFrame = undefined; cancel(); if (subscription) void rpc.call("browser.screencast.unsubscribe", { subscriptionId: subscription }).catch(() => {}); };
  };
  const touch = (method: string, params: object) => { void page.call(method, { worktree, page: watching, ...params }).catch((error) => { page.notice = error.detail || "The page did not take that"; page.options.changed(); }); };
  return {
    close: () => stop?.(),
    load: async () => {
      const { snapshots } = await page.call("session.tabs.listAll", {});
      tabs = snapshots.filter((entry: any) => entry.worktree === page.task.workspace).flatMap((entry: any) => entry.tabs).filter((tab: any) => tab.type === "browser" && tab.browserPageId)
        .map((tab: any) => ({ page: tab.browserPageId, title: tab.title, url: tab.url }));
      if (!watching && tabs![0]) await watch(tabs![0].page);
    },
    blocks: () => {
      if (!tabs) return page.notice ? [text("Open the preview in Orca on the computer instead.")] : [];
      const tab = tabs.find((entry) => entry.page === watching);
      return [
        ...(tabs.length > 1 ? [{ kind: "choice" as const, id: "tab", label: "Page", value: watching ?? "", options: tabs.map((entry) => ({ value: entry.page, label: entry.title || entry.url })), pick: (value: string) => { void watch(value).then(() => page.options.changed()); } }] : []),
        ...(tab ? [text(tab.url, "dim", tab.title)] : [text("No page is open in this workspace’s browser.")]),
        ...(watching ? [{ kind: "choice" as const, id: "size", label: "View as", value: size, options: (Object.keys(VIEWPORTS) as ViewportName[]).map((value) => ({ value, label: VIEWPORTS[value].label })), pick: (value: string) => { size = value as ViewportName; void watch(watching!); page.options.changed(); } }] : []),
        ...(frame ? [{ kind: "page" as const, id: "page", image: frame.image, width: frame.width, height: frame.height, tap: (x: number, y: number) => touch("browser.mouseClick", { x, y }), scroll: (x: number, y: number, dy: number) => touch("browser.mouseWheel", { x, y, dy }) }]
          : watching ? [text("Waiting for the page. If it stays blank, open it in Orca on the computer.")] : []),
        ...(watching ? [{ kind: "button" as const, id: "reload", label: "Reload", run: () => touch("browser.reload", {}) }] : []),
        { kind: "input", id: "address", hint: "Address on that computer", value: address, changed: (value) => { address = value; } },
        { kind: "button", id: "open", label: "Open this address", run: () => {
          const url = address.trim(), target = watching;
          void page.write(async () => true, () => target ? page.call("browser.goto", { worktree, page: target, url }) : page.call("browser.tabCreate", { worktree, url }), "Opened").then((outcome) => {
            const created = outcome?.kind === "done" && outcome.value?.browserPageId;
            if (created && created !== watching) { tabs = tabs!.some((entry) => entry.page === created) ? tabs : [...tabs!, { page: created, title: "", url }]; void watch(created); }
          });
        } },
      ];
    },
  };
};
