/** Glasses layout: how Orca looks and opens. Nothing here grants a permission. */
import type { OpeningPreference } from "./conversation";

export const SECTIONS = ["active", "needs", "projects", "bots", "threads"] as const;
export type Section = typeof SECTIONS[number];
export const SECTION_LABELS: Record<Section, string> = { active: "Active", needs: "Needs You", projects: "Projects", bots: "Bots", threads: "Threads" };
export type TextSize = "compact" | "standard" | "large";
export type ListWidth = "narrow" | "balanced" | "wide";
export type Preferences = {
  version: number;
  home: Section; opening: OpeningPreference; order: Section[];
  size: TextSize; list: ListWidth;
  hosts: boolean; thinking: boolean; alwaysExpand: boolean;
};
export const DEFAULT_PREFERENCES: Preferences = {
  version: 0, home: "active", opening: "resume", order: [...SECTIONS], size: "standard", list: "balanced", hosts: true, thinking: true, alwaysExpand: false,
};
export const PREFERENCES_KEY = "orca.layout";
export const LIST_SHARE: Record<ListWidth, number> = { narrow: 0.3, balanced: 0.4, wide: 0.55 };

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T => allowed.includes(value as T) ? value as T : fallback;

/** Read saved preferences, replacing anything missing or unknown with its default. */
export function parsePreferences(json: string): Preferences {
  let saved: any;
  try { saved = JSON.parse(json || "{}"); } catch { saved = {}; }
  const order = (Array.isArray(saved?.order) ? saved.order : []).filter((entry: unknown, index: number, all: unknown[]): entry is Section => SECTIONS.includes(entry as Section) && all.indexOf(entry) === index);
  const base = DEFAULT_PREFERENCES;
  return {
    version: Number.isSafeInteger(saved?.version) ? saved.version : base.version,
    home: oneOf(saved?.home, SECTIONS, base.home), opening: oneOf(saved?.opening, ["resume", "latest", "request"], base.opening),
    order: [...order, ...SECTIONS.filter((section) => !order.includes(section))],
    size: oneOf(saved?.size, ["compact", "standard", "large"], base.size), list: oneOf(saved?.list, ["narrow", "balanced", "wide"], base.list),
    hosts: saved?.hosts !== false, thinking: saved?.thinking !== false, alwaysExpand: saved?.alwaysExpand === true,
  };
}
