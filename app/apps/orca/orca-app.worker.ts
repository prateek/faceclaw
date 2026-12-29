/**
 * Orca on the glasses: hosts OrcaClient in its own thread. This file joins the
 * client to the window, the network, storage and the phone; what is shown and
 * what a press does live in client.ts and the screens beneath it.
 *
 * Connections last as long as the window. Conversations, drafts and unproven
 * sends outlive it.
 */
import "@nativescript/core/globals";
import { GrayImage } from "../../graphics/image";
import { flattenPlanesWithDraws, planesFingerprint } from "../../graphics/plane";
import { prepareFrameDraws } from "../../graphics/glyph-wire";
import { getScaledUiFont } from "../../graphics/ui-fonts";
import { getActiveDisplay } from "../../native/active-display";
import * as frameTimings from "../../native/frame-timings";
import { getStringSetting, onSettingsStoreChanged, setStringSetting } from "../../native/settings-store";
import { getSshSecret, setSshSecret } from "../../native/ssh";
import type { InputEvent } from "../../ui/gestures";
import { finishWorkerShutdown } from "../../ui/shell/worker-lifecycle";
import type { WorkerAppMessage, WorkerAppReply } from "../../ui/shell/worker-window";
import type { Viewport } from "../../ui/viewport";
import { WindowMenu } from "../../ui/window-menu";
import { OrcaClient, type Draft } from "./client";
import { connectHost } from "./connection";
import type { Position } from "./conversation";
import { DeliveryLedger } from "./delivery";
import { ANSWER_KEY, APPLIED_LAYOUT_STATE, DELIVERY_STATE, LAYOUT_TRIAL_KEY, parseAnswer, TASK_STATE, type DeliveryView } from "./handoff";
import { credential, hosts, HOSTS_KEY, type Host } from "./hosts";
import { HostSession } from "./host-session";
import type { PhoneTask } from "./phone-task";
import { parsePreferences, PREFERENCES_KEY, type Preferences, type TextSize } from "./preferences";
import type { OrcaInput, Surface } from "./screen";
import { StoredMap } from "./stored-map";

declare const global: any;

/** Agents can update many times a second, and every frame costs Bluetooth bandwidth. */
const DATA_RENDER_COALESCE_MS = 150;
const LEDGER_SECRET = "orca:deliveries";
const DRAFTS_SECRET = "orca:drafts";
const POSITIONS_KEY = "orca.positions";
const POSITIONS_KEPT = 80;
const DRAFTS_KEPT = 40;
/** Relative to the wearer's own UI font size. */
const SCALES: Record<TextSize, { small: number; body: number }> = {
  compact: { small: 0.75, body: 0.875 }, standard: { small: 0.875, body: 1 }, large: { small: 1.25, body: 1.5 },
};
const INPUTS: Partial<Record<InputEvent["type"], OrcaInput>> = { "scroll-up": "up", "scroll-down": "down", click: "select", "double-click": "back" };

type AppWindow = { windowId: string; surfaceId: string; viewport: Viewport; foreground: boolean; focused: boolean; menu: WindowMenu; lastSubmittedFingerprint: string; renderTimer: ReturnType<typeof setTimeout> | null };

let window: AppWindow | null = null;
let screenOn = true;
let task: PhoneTask | undefined;
let preferences = readPreferences();
const sessions = new Map<string, { revision: string; session: HostSession }>();
const clock = { now: () => Date.now(), setTimeout, clearTimeout };
const positions = new StoredMap<Position>({ load: () => getStringSetting(POSITIONS_KEY, ""), save: (value) => setStringSetting(POSITIONS_KEY, value) }, POSITIONS_KEPT);
const drafts = new StoredMap<Draft>({ load: () => getSshSecret(DRAFTS_SECRET), save: (value) => setSshSecret(DRAFTS_SECRET, value) }, DRAFTS_KEPT);
const ledger = new DeliveryLedger({ load: () => getSshSecret(LEDGER_SECRET), save: (value) => setSshSecret(LEDGER_SECRET, value) }, () => { publishDeliveries(); changed(); });

const client = new OrcaClient({
  hosts: () => [...sessions.values()].map((entry) => entry.session),
  ledger, drafts: { load: (key) => drafts.get(key), save: (key, draft) => drafts.set(key, draft) },
  preferences: () => preferences, now: clock.now, changed: scheduleRender,
  dictate: () => { if (window) post({ type: "start-voice-input", windowId: window.windowId }); },
  phone: (next) => { task = next; post({ type: "publish-state", key: TASK_STATE, state: next ?? null }); },
});

post({ type: "worker-ready" });

function post(message: WorkerAppReply): void { global.postMessage(message); }
function changed(): void { client.refresh(); scheduleRender(); }

global.onmessage = (event: { data: WorkerAppMessage }) => {
  const message = event.data;
  if ("windowId" in message && message.type !== "open-window" && message.windowId !== window?.windowId) {
    if (message.type === "input") frameTimings.finishFrame(message.frameId, "discarded: unknown orca window");
    return;
  }
  switch (message.type) {
    case "check-idle":
      if (!window) post({ type: "worker-idle" });
      break;
    case "shutdown":
      closeWindow();
      finishWorkerShutdown();
      break;
    case "open-window":
      openWindow(message.windowId, message.surfaceId, message.viewport);
      break;
    case "resize-window":
      window!.viewport = message.viewport;
      window!.menu.resize(message.viewport);
      window!.lastSubmittedFingerprint = "";
      render();
      break;
    case "close-window":
      closeWindow();
      break;
    case "input":
      setFocus(message.focused, message.focused || window!.foreground);
      handleInput(message.event as InputEvent, message.frameId);
      break;
    case "text-input":
      client.text(message.text);
      break;
    case "render":
      setFocus(message.focused, message.focused || window!.foreground);
      render();
      break;
    case "foreground":
      setFocus(message.focused, message.foreground);
      render();
      break;
    case "screen":
      screenOn = message.on;
      render();
      break;
    // This window takes no keys, sensors or tools, and focus comes with each message above.
    case "key":
    case "input-focus":
    case "navigation-sensors":
    case "tool-call":
      break;
  }
};

function openWindow(windowId: string, surfaceId: string, viewport: Viewport): void {
  const opened: AppWindow = window = { windowId, surfaceId, viewport, foreground: false, focused: false, lastSubmittedFingerprint: "", renderTimer: null,
    menu: new WindowMenu({ windowId, post, title: () => "Orca", items: () => [], size: viewport, paintBase: paintContent, isFocused: () => opened.focused }) };
  // A layout left on trial by a phone page that was killed is not one the wearer saved.
  if (getStringSetting(LAYOUT_TRIAL_KEY, "")) setStringSetting(LAYOUT_TRIAL_KEY, "");
  applyPreferences();
  publishDeliveries();
  syncHosts();
  if (!sessions.size) client.home.show(preferences.home);
}

function closeWindow(): void {
  if (!window) return;
  client.close();
  window.menu.close();
  if (window.renderTimer) clearTimeout(window.renderTimer);
  window = null;
  for (const { session } of sessions.values()) session.stop();
  sessions.clear();
  positions.flush();
}

function setFocus(focused: boolean, foreground: boolean): void {
  window!.focused = focused;
  if (foreground && !window!.foreground) post({ type: "set-attention", windowId: window!.windowId, attention: false });
  window!.foreground = foreground;
}

function handleInput(event: InputEvent, frameId: number): void {
  const { menu, windowId } = window!;
  if (menu.isOpen()) {
    void menu.handleInput(event).catch((error) => console.error(`orca menu input failed: ${error}`)).then(() => render(frameId));
    return;
  }
  if (event.type === "short-then-long-press") menu.open();
  else {
    const input = INPUTS[event.type];
    if (!input) { frameTimings.finishFrame(frameId, "discarded: orca ignored input"); return; }
    if (!client.input(input, clock.now(), surface())) post({ type: "yield-focus", windowId });
  }
  render(frameId);
}

// Computers

function syncHosts(): void {
  const stored = hosts();
  for (const [id, entry] of sessions) {
    const host = stored.find((candidate) => candidate.id === id);
    if (host?.revision === entry.revision) continue;
    entry.session.stop();
    sessions.delete(id);
    if (!host) forget(id);
  }
  if (window) for (const host of stored) if (!sessions.has(host.id)) connect(host);
  changed();
}

function connect(host: Host): void {
  const session = new HostSession({
    id: host.id, label: host.label, ledger, clock, changed,
    positions: { load: (hostId, sessionId) => positions.get(`${hostId}/${sessionId}`), save: (hostId, sessionId, position) => positions.set(`${hostId}/${sessionId}`, position) },
    dial: (closed, tryRelay) => { const offer = credential(host); return connectHost(offer, closed, tryRelay && !!offer.relay); },
    attention: () => { if (window && !window.foreground) post({ type: "set-attention", windowId: window.windowId, attention: true }); },
  });
  sessions.set(host.id, { revision: host.revision, session });
  session.start();
}

function forget(hostId: string): void {
  ledger.forgetHost(hostId);
  for (const map of [positions, drafts]) map.removeWhere((key) => key.startsWith(hostId));
}

// The phone

function readPreferences(): Preferences { return parsePreferences(getStringSetting(LAYOUT_TRIAL_KEY, "") || getStringSetting(PREFERENCES_KEY, "")); }

function applyPreferences(): void {
  preferences = readPreferences();
  if (!window) return;
  window.lastSubmittedFingerprint = "";
  post({ type: "publish-state", key: APPLIED_LAYOUT_STATE, state: parsePreferences(getStringSetting(PREFERENCES_KEY, "")).version });
  changed();
}

function publishDeliveries(): void {
  const state: Record<string, DeliveryView> = {};
  for (const write of ledger.all()) state[write.id] = { state: write.state, checking: write.checking === true, note: write.note ?? "" };
  post({ type: "publish-state", key: DELIVERY_STATE, state });
}

function applyAnswer(): void {
  const answer = parseAnswer(getStringSetting(ANSWER_KEY, ""));
  if (!window || !answer || answer.id !== task?.id) return;
  const write = ledger.all().find((entry) => entry.id === answer.write && entry.state === "unconfirmed");
  if (answer.action === "check") {
    if (write) void sessions.get(write.hostId)?.session.check(write.id);
    return;
  }
  if (answer.action === "release" && write && write.id === task.write) ledger.remove(write.id);
  client.phoneDone(answer.id, answer.text);
}

// On iOS a thread is told only of changes to keys it has read.
for (const key of [HOSTS_KEY, PREFERENCES_KEY, LAYOUT_TRIAL_KEY, ANSWER_KEY]) getStringSetting(key, "");
onSettingsStoreChanged((key) => {
  if (key === HOSTS_KEY) syncHosts();
  else if (key === PREFERENCES_KEY || key === LAYOUT_TRIAL_KEY) applyPreferences();
  else if (key === ANSWER_KEY) applyAnswer();
  else if (window && key.startsWith("display.")) { window.lastSubmittedFingerprint = ""; scheduleRender(); }
});

// Painting

function surface(): Surface {
  const scale = SCALES[preferences.size];
  return { viewport: window!.viewport, fonts: { small: getScaledUiFont(scale.small), body: getScaledUiFont(scale.body) } };
}

function paintContent(): GrayImage {
  const { width, height } = window!.viewport, image = new GrayImage(width, height, 0);
  client.paint(image, surface());
  return image;
}

function scheduleRender(): void {
  if (!window || window.renderTimer) return;
  window.renderTimer = setTimeout(() => { if (window) { window.renderTimer = null; render(); } }, DATA_RENDER_COALESCE_MS);
}

function render(inputFrameId = 0): void {
  const win = window;
  if (!win || !win.foreground || !screenOn) {
    if (inputFrameId) frameTimings.finishFrame(inputFrameId, "discarded: orca window not visible");
    return;
  }
  const frameId = inputFrameId || frameTimings.startFrame(`render:${win.windowId}`);
  try {
    const startedAt = Date.now();
    const planes = frameTimings.span(frameId, "paint", () => frameTimings.runWithFrame(frameId, () => win.menu.paint()));
    const paintMs = Date.now() - startedAt, fingerprint = planesFingerprint(planes);
    if (fingerprint === win.lastSubmittedFingerprint) { frameTimings.finishFrame(frameId, "discarded: orca content unchanged"); return; }
    const display = getActiveDisplay();
    if (!display) { frameTimings.finishFrame(frameId, "discarded: no active display"); return; }
    const { image, draws } = frameTimings.span(frameId, "flatten", () => flattenPlanesWithDraws(planes));
    const buffer = frameTimings.span(frameId, "to8bpp", () => image.to8bppBuffer());
    display.submitSurfaceFrame(buffer.buffer, win.surfaceId, 0, 0, image.width, image.height, fingerprint, paintMs, frameId, frameTimings.span(frameId, "prepareFrameDraws", () => prepareFrameDraws(draws)));
    win.lastSubmittedFingerprint = fingerprint;
  } catch (error) {
    frameTimings.finishFrame(frameId, "discarded: orca render failed");
    // The message only: a screen's content is someone's conversation.
    console.error(`orca render failed: ${error instanceof Error ? error.message : "unknown"}`);
  }
}
