/** A line diff between two versions of a file, grouped into hunks for reading. */
export type DiffLine = { kind: "same" | "added" | "removed"; text: string };
export type Hunk = { heading: string; lines: DiffLine[] };

const CONTEXT_LINES = 3;
/** Beyond this many edits, the middle is shown as replaced whole rather than matched line by line. */
const EDITS_MAX = 1500;

/** Myers' shortest edit script, after dropping the common start and end. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = split(before), b = split(after);
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const same = (lines: string[]): DiffLine[] => lines.map((text) => ({ kind: "same", text }));
  return [...same(a.slice(0, start)), ...middle(a.slice(start, a.length - end), b.slice(start, b.length - end)), ...same(a.slice(a.length - end))];
}

function split(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function middle(a: string[], b: string[]): DiffLine[] {
  const replaced = (): DiffLine[] => [...a.map((text): DiffLine => ({ kind: "removed", text })), ...b.map((text): DiffLine => ({ kind: "added", text }))];
  if (!a.length || !b.length) return replaced();
  const reach = new Map<number, number>([[1, 0]]), trace: Map<number, number>[] = [];
  for (let edits = 0; edits <= Math.min(EDITS_MAX, a.length + b.length); edits++) {
    trace.push(new Map(reach));
    for (let k = -edits; k <= edits; k += 2) {
      let x = k === -edits || (k !== edits && reach.get(k - 1)! < reach.get(k + 1)!) ? reach.get(k + 1)! : reach.get(k - 1)! + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      reach.set(k, x);
      if (x >= a.length && x - k >= b.length) return walkBack(a, b, trace);
    }
  }
  return replaced();
}

function walkBack(a: string[], b: string[], trace: Map<number, number>[]): DiffLine[] {
  const lines: DiffLine[] = [];
  let x = a.length, y = b.length;
  for (let edits = trace.length - 1; edits >= 0; edits--) {
    const reach = trace[edits]!, k = x - y;
    const from = k === -edits || (k !== edits && reach.get(k - 1)! < reach.get(k + 1)!) ? k + 1 : k - 1;
    const fromX = edits ? reach.get(from)! : 0, fromY = edits ? fromX - from : 0;
    while (x > fromX && y > fromY) { lines.push({ kind: "same", text: a[--x]! }); y--; }
    if (edits) {
      if (from === k + 1) lines.push({ kind: "added", text: b[--y]! });
      else lines.push({ kind: "removed", text: a[--x]! });
    }
  }
  return lines.reverse();
}

export function hunks(before: string, after: string): Hunk[] {
  const lines = diffLines(before, after), result: Hunk[] = [];
  const near = lines.map(() => false);
  lines.forEach((line, index) => { if (line.kind !== "same") for (let at = Math.max(0, index - CONTEXT_LINES); at <= Math.min(lines.length - 1, index + CONTEXT_LINES); at++) near[at] = true; });
  let oldLine = 1, newLine = 1, open: Hunk | undefined;
  lines.forEach((line, index) => {
    if (near[index]) {
      if (!open) result.push(open = { heading: `Line ${line.kind === "removed" ? oldLine : newLine}`, lines: [] });
      open.lines.push(line);
    } else open = undefined;
    if (line.kind !== "added") oldLine++;
    if (line.kind !== "removed") newLine++;
  });
  return result;
}
