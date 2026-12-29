/**
 * Messages between the glasses worker and the phone's Orca page. The worker
 * publishes state (ui/shell/worker-state.ts); the page answers through the
 * settings store, which reaches every thread on both platforms.
 */
import type { DeliveryState } from "./delivery";

/** Published: the PhoneTask the glasses are waiting on, or null. */
export const TASK_STATE = "orca.task";
/** Published: the layout version in use on the glasses. */
export const APPLIED_LAYOUT_STATE = "orca.layoutApplied";
/** Published: DeliveryView by write id. */
export const DELIVERY_STATE = "orca.delivery";
/** Setting: the page's latest PhoneAnswer. */
export const ANSWER_KEY = "orca.phoneAnswer";
/** Setting: an unsaved layout to try on the glasses. Empty when none. */
export const LAYOUT_TRIAL_KEY = "orca.layoutTrial";

export type DeliveryView = { state: DeliveryState; checking: boolean; note: string };
export type PhoneAnswer = {
  id: number;
  /** Differs between answers, so that two alike are both noticed. */
  at: number;
  action: "done" | "check" | "release";
  text?: string; write?: string;
};

export function parseAnswer(json: string): PhoneAnswer | undefined {
  try {
    const value = JSON.parse(json);
    return Number.isSafeInteger(value?.id) && ["done", "check", "release"].includes(value.action) ? value : undefined;
  } catch { return undefined; }
}
