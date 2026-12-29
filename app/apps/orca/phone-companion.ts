/** Opens the phone's Orca page for whatever the glasses hand over, and joins it to storage and the network. */
import { Application, Frame } from "@nativescript/core";
import { getStringSetting, setStringSetting } from "../../native/settings-store";
import { onWorkerStateChanged, readWorkerState } from "../../ui/shell/worker-state";
import { Companion, type CompanionOptions } from "./companion";
import { connectHost } from "./connection";
import { ANSWER_KEY, APPLIED_LAYOUT_STATE, DELIVERY_STATE, LAYOUT_TRIAL_KEY, TASK_STATE, type DeliveryView, type PhoneAnswer } from "./handoff";
import { credential, forgetHost, hosts } from "./hosts";
import { FINGERPRINT_SHOWN, pairOrca } from "./phone-pair";
import type { PhoneTask } from "./phone-task";
import { parsePreferences, PREFERENCES_KEY } from "./preferences";
import { PairingError, type OrcaRpc } from "./protocol/rpc";

const PAGE = "phone-ui/orca-page";
/** Tasks opened from the phone have no glasses waiting on them. */
const PHONE_TASK_ID = 0;

let waiting: PhoneTask | undefined;
let stopFollowing: (() => void)[] = [];

/** Watch for tasks from the glasses. Replaces an earlier watch if a controller boots again. */
export function followPhoneTasks(): void {
  for (const stop of stopFollowing) stop();
  const resumed = () => { if (waiting) showTask(waiting); };
  Application.on(Application.resumeEvent, resumed);
  stopFollowing = [() => Application.off(Application.resumeEvent, resumed), onWorkerStateChanged(TASK_STATE, (value) => {
    waiting = (value as PhoneTask | null) ?? undefined;
    if (waiting && !Application.inBackground) showTask(waiting);
  })];
}

/** Whether the glasses still wait on this task. */
export function isWaiting(task: PhoneTask): boolean { return task.id === PHONE_TASK_ID || (readWorkerState(TASK_STATE) as PhoneTask | null | undefined)?.id === task.id; }

function showTask(task: PhoneTask): void {
  waiting = undefined;
  const frame = Frame.topmost(), open = (frame?.currentPage as { orcaTask?: PhoneTask } | undefined)?.orcaTask;
  if (!frame || open?.id === task.id) return;
  frame.navigate({ moduleName: PAGE, context: task, clearHistory: false, backstackVisible: true });
}

export function openOrcaPage(kind: "pair" | "layout" = "pair"): void {
  Frame.topmost()?.navigate({ moduleName: PAGE, context: { id: PHONE_TASK_ID, kind, title: kind === "pair" ? "Orca" : "Glasses layout", from: "" } satisfies PhoneTask });
}

async function connect(task: PhoneTask, lost: () => void): Promise<OrcaRpc> {
  const host = hosts().find((entry) => entry.id === task.hostId);
  if (!host) throw Error("This computer is no longer paired");
  const offer = credential(host);
  let problem: unknown;
  for (const relay of offer.relay ? [false, true] : [false]) {
    const rpc = connectHost(offer, lost, relay);
    try { await rpc.connect(); return rpc; }
    catch (error) { rpc.close(); problem = error; if (error instanceof PairingError) break; }
  }
  throw problem;
}

export function createCompanion(task: PhoneTask, changed: () => void, leave: () => void): Companion {
  const answer = (value: Omit<PhoneAnswer, "id" | "at">) => setStringSetting(ANSWER_KEY, JSON.stringify({ ...value, id: task.id, at: Date.now() } satisfies PhoneAnswer));
  let answered = false;
  const options: CompanionOptions = {
    task, changed, leave,
    connect: () => connect(task, () => companion.lost()), // Only runs once the page reads something.
    answer: (value) => { answered ||= value.action !== "check"; answer(value); },
    delivery: (write) => (readWorkerState(DELIVERY_STATE) as Record<string, DeliveryView> | undefined)?.[write],
    layout: {
      saved: () => parsePreferences(getStringSetting(PREFERENCES_KEY, "")),
      save: (next) => setStringSetting(PREFERENCES_KEY, JSON.stringify(next)),
      trial: (next) => { const value = next ? JSON.stringify(next) : ""; if (getStringSetting(LAYOUT_TRIAL_KEY, "") !== value) setStringSetting(LAYOUT_TRIAL_KEY, value); },
      applied: () => readWorkerState(APPLIED_LAYOUT_STATE) as number | undefined,
    },
    computers: {
      list: () => hosts().map((host) => ({ id: host.id, label: host.label, fingerprint: host.id.slice(0, FINGERPRINT_SHOWN) })),
      pair: () => { void pairOrca().then(changed); },
      forget: (id) => { const host = hosts().find((entry) => entry.id === id); if (host) forgetHost(host); },
    },
    openLayout: task.id === PHONE_TASK_ID && task.kind === "pair" ? () => openOrcaPage("layout") : undefined,
  };
  const companion = new Companion(options);
  const close = companion.close.bind(companion);
  companion.close = () => {
    if (!companion.closed && !answered && task.id !== PHONE_TASK_ID) answer({ action: "done" });
    close();
  };
  return companion;
}
