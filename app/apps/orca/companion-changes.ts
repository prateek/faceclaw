/** Review a workspace's real Git state, and stage, unstage or commit exactly what was read. */
import { branchName, text, type Block, type TaskFactory } from "./companion";
import { hunks } from "./diff";
import { operationId } from "./protocol/wire";

type Entry = { path: string; status: string; area: "staged" | "unstaged" | "untracked"; indexOid?: string; added?: number; removed?: number };
type Status = { entries: Entry[]; head: string; branch?: string };
type FileDiff = { kind: string; originalContent?: string; modifiedContent?: string };

const LINES_SHOWN = 800;
const keyOf = (entry: Entry) => `${entry.area}\n${entry.path}`;

export const changesTask: TaskFactory = (page) => {
  const worktree = "id:" + page.task.workspace;
  let status: Status | undefined, open: string | undefined, diff: FileDiff | undefined, message = "";
  const readStatus = (): Promise<Status> => page.call("git.status", { worktree });
  const readDiff = (entry: Entry): Promise<FileDiff> => page.call("git.diff", { worktree, filePath: entry.path, staged: entry.area === "staged" });
  const find = (from: Status | undefined, key = open) => from?.entries.find((entry) => keyOf(entry) === key);
  const show = (key: string | undefined) => { open = key; diff = undefined; void page.refresh(); };

  const load = async () => {
    status = await readStatus();
    const entry = find(status);
    if (open && !entry) { open = undefined; page.notice ||= "That file has no changes there any more"; }
    diff = entry ? await readDiff(entry) : undefined;
  };
  /** The file and the commit under it are byte for byte what is on screen. */
  const sameFile = (entry: Entry, seen: Status, seenDiff: FileDiff) => async () => {
    const now = await readStatus(), current = find(now, keyOf(entry));
    return now.head === seen.head && now.branch === seen.branch && !!current && JSON.stringify(await readDiff(current)) === JSON.stringify(seenDiff);
  };
  const staged = (from: Status) => from.entries.filter((entry) => entry.area === "staged");
  const sameStaged = (seen: Status) => async () => {
    const now = await readStatus();
    return now.head === seen.head && now.branch === seen.branch && JSON.stringify(staged(now)) === JSON.stringify(staged(seen));
  };

  return {
    load,
    blocks: () => {
      if (!status) return [];
      const seen = status, place = `${branchName(seen.branch) || "detached"} at ${seen.head.slice(0, 8)}`, entry = find(seen);
      if (entry) {
        const seenDiff = diff, move = entry.area === "staged" ? { method: "git.unstage", label: "Unstage this file", done: "Unstaged" } : { method: "git.stage", label: "Stage this file", done: "Staged" };
        return [
          { kind: "button", id: "files", label: "All files", run: () => show(undefined) },
          text(entry.path, "strong", `${entry.status}, ${entry.area}`), text(`Git on ${page.context}, ${place}`, "dim"),
          ...(!seenDiff ? [] : seenDiff.kind === "text" ? lines(seenDiff) : [text("This file can’t be shown as text. Review it on the computer.")]),
          ...(seenDiff ? [{ kind: "button" as const, id: "move", label: move.label, primary: true, run: () => {
            void page.write(sameFile(entry, seen, seenDiff), async () => { const reply = await page.call(move.method, { worktree, filePath: entry.path }); open = undefined; return reply; }, `${move.done}: ${entry.path}`);
          } }] : []),
        ];
      }
      const ready = staged(seen);
      return [
        text(place, "strong", `Git on ${page.context}, read just now`),
        ...(seen.entries.length ? [] : [text("No changes")]),
        ...seen.entries.map((file): Block => ({ kind: "button", id: keyOf(file), label: `${file.path}  ${file.area}${file.added === undefined ? "" : `  +${file.added} −${file.removed ?? 0}`}`, run: () => show(keyOf(file)) })),
        ...(ready.length ? [
          { kind: "input" as const, id: "message", hint: "Commit message", value: message, lines: true, changed: (value: string) => { message = value; } },
          { kind: "button" as const, id: "commit", label: `Commit ${ready.length} staged`, primary: true, confirm: `Commit ${ready.length} staged file${ready.length === 1 ? "" : "s"} to ${branchName(seen.branch) || "a detached checkout"} on ${page.context}?`, run: () => {
            if (!message.trim()) { page.notice = "Write a commit message first"; page.options.changed(); return; }
            void page.write(sameStaged(seen), () => page.call("git.commit", { worktree, message: message.trim(), clientWriteId: operationId() }), (value) => value?.success === false ? value.error || "Git refused the commit" : "Committed").then((outcome) => { if (outcome?.kind === "done") { message = ""; page.options.changed(); } });
          } }] : []),
        { kind: "button", id: "again", label: "Read again", run: () => { void page.refresh(); } },
      ];
    },
  };
};

function lines(diff: FileDiff): Block[] {
  const blocks = hunks(diff.originalContent ?? "", diff.modifiedContent ?? "").flatMap((hunk): Block[] => [text(hunk.heading, "dim"),
    ...hunk.lines.map((line) => text((line.kind === "added" ? "+ " : line.kind === "removed" ? "− " : "  ") + line.text, line.kind === "same" ? "code" : line.kind))]);
  return blocks.length > LINES_SHOWN ? [...blocks.slice(0, LINES_SHOWN), text(`${blocks.length - LINES_SHOWN} more lines are not shown. Finish this review on the computer.`, "strong")] : blocks;
}
