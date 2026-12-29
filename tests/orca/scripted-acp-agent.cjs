#!/usr/bin/env node
/**
 * A scripted agent for the Orca trunk run (tests/orca/README.md). The scratch
 * profile finds it on PATH as `qwen`, which Orca drives over ACP, so real Orca
 * code produces the turns, tools, approvals and questions Faceclaw then reads.
 *
 * What a prompt does is chosen by its first word. Every prompt, decision and
 * cancel it receives is appended to ledger.jsonl beside it, so a test can count
 * effects at the far end independently of what the client believes it sent.
 */
const fs = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline");

if (process.argv.includes("--version")) {
  console.log("0.16.0");
  process.exit(0);
}
if (!process.argv.includes("--acp")) process.exit(0);

// The host scrubs an agent's environment, so the ledger sits beside this program.
const LEDGER = path.join(path.dirname(process.argv[1]), "ledger.jsonl");
const RELEASE_DIR = path.join(path.dirname(process.argv[1]), "release");
const record = (entry) => fs.appendFileSync(LEDGER, JSON.stringify({ at: Date.now(), ...entry }) + "\n");
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

let nextId = 1000;
let sessions = 0;
let calls = 0;
const waiting = new Map();
const cancels = new Map();

const request = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  waiting.set(id, resolve);
  write({ id, method, params });
});
const update = (sessionId, body) => write({ method: "session/update", params: { sessionId, update: body } });
const say = (sessionId, text) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const think = (sessionId, text) => update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });

function tool(sessionId, title, rawInput, output, status = "completed") {
  const toolCallId = `call-${process.pid}-${++calls}`;
  const _meta = { toolName: "run_shell_command" };
  update(sessionId, { sessionUpdate: "tool_call", toolCallId, title, kind: "execute", status: "in_progress", rawInput, _meta });
  if (output !== undefined) {
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status, rawOutput: { type: "shell_result", output, exitCode: status === "failed" ? 1 : 0 },
      content: [{ type: "content", content: { type: "text", text: output } }], _meta });
  }
  return toolCallId;
}

/** Runs until the test creates release/<name>, or the turn is cancelled. */
async function untilReleased(sessionId, name) {
  const file = path.join(RELEASE_DIR, name);
  while (!fs.existsSync(file) && !cancels.get(sessionId)) await new Promise((resolve) => setTimeout(resolve, 50));
}

const PERMISSIONS = [
  { optionId: "proceed_once", name: "Allow once", kind: "allow_once" },
  { optionId: "proceed_always", name: "Always allow in this project", kind: "allow_always" },
  { optionId: "cancel", name: "Deny", kind: "reject_once" },
];

const scenes = {
  async tools(sessionId) {
    think(sessionId, "The old index is still serving reads. Check lock times before larger batches.");
    say(sessionId, "Testing the migration on the staging snapshot.");
    tool(sessionId, "Shell: migrate --dry-run", { command: "migrate --dry-run" }, "2,400 rows\nwrites disabled\n0 errors\n");
    tool(sessionId, "Shell: explain", { command: "explain" }, Array.from({ length: 1204 }, (_, i) => `row ${i + 1} index scan`).join("\n"));
    say(sessionId, "Dry run finished.");
  },
  async work(sessionId, name) {
    say(sessionId, "Working on " + name + ".");
    await untilReleased(sessionId, name);
    if (!cancels.get(sessionId)) say(sessionId, "Finished " + name + ".");
  },
  async approve(sessionId, command) {
    const toolCallId = tool(sessionId, "Shell: " + command, { command });
    const reply = await request("session/request_permission", { sessionId, options: PERMISSIONS,
      toolCall: { toolCallId, title: "Shell: " + command, kind: "execute", rawInput: { command }, _meta: { toolName: "run_shell_command" } } });
    record({ kind: "decision", sessionId, command, outcome: reply?.outcome });
    say(sessionId, "Decision: " + (reply?.outcome?.optionId ?? "cancelled"));
  },
  async ask(sessionId) {
    const reply = await request("session/request_permission", { sessionId, options: PERMISSIONS,
      toolCall: { toolCallId: `call-${process.pid}-${++calls}`, title: "Ask user", kind: "other", _meta: {
        toolName: "ask_user_question", qwenInteractionKind: "user_question", qwenQuestions: [
          { question: "Where should this deploy?", header: "Target", multiSelect: false,
            options: [{ label: "Staging", description: "Recommended" }, { label: "Production" }] },
          { question: "Which suites should run?", header: "Suites", multiSelect: true,
            options: [{ label: "Unit" }, { label: "Browser" }, { label: "Load" }] },
        ] } } });
    record({ kind: "answers", sessionId, outcome: reply?.outcome, answers: reply?.answers });
    say(sessionId, "Answers received.");
  },
};

const handlers = {
  initialize: () => ({ protocolVersion: 1, agentInfo: { name: "qwen-code", version: "0.16.0" }, authMethods: [],
    agentCapabilities: { loadSession: true, promptCapabilities: { image: false, embeddedContext: true } } }),
  authenticate: () => ({}),
  "session/new": () => {
    const sessionId = `scripted-${process.pid}-${Date.now()}-${++sessions}`;
    record({ kind: "session", sessionId, cwd: process.cwd() });
    return { sessionId, ...options };
  },
  "session/load": ({ sessionId }) => { record({ kind: "load", sessionId }); return { ...options }; },
  "session/set_mode": () => ({}),
  "session/set_model": () => ({}),
  // Orca starts a chat only once the agent reports the permission mode it asked for.
  "session/set_config_option": ({ configId, value }) => {
    options.configOptions.find((option) => option.id === configId).currentValue = value;
    return { configOptions: options.configOptions };
  },
  "session/prompt": async ({ sessionId, prompt }) => {
    const text = prompt.filter((block) => block.type === "text").map((block) => block.text).join("\n").trim();
    cancels.delete(sessionId);
    record({ kind: "prompt", sessionId, text });
    // Orca may wrap the message in context, so the scene is the last line that names one.
    const line = text.split("\n").reverse().find((candidate) => scenes[candidate.trim().split(/\s+/)[0]]);
    const [name, ...rest] = (line ?? "").trim().split(/\s+/);
    if (scenes[name]) await scenes[name](sessionId, rest.join(" "));
    else say(sessionId, "Echo: " + text.split("\n").pop());
    return { stopReason: cancels.get(sessionId) ? "cancelled" : "end_turn" };
  },
};
const options = {
  configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
    options: ["default", "auto-edit", "auto", "yolo"].map((value) => ({ value, name: value })) }],
  models: { currentModelId: "scripted", availableModels: [{ modelId: "scripted", name: "Scripted" }] },
};

createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === undefined) {
    waiting.get(message.id)?.(message.result ?? null);
    waiting.delete(message.id);
    return;
  }
  if (message.method === "session/cancel") {
    cancels.set(message.params.sessionId, true);
    record({ kind: "cancel", sessionId: message.params.sessionId });
    return;
  }
  if (message.id === undefined) return;
  const handler = handlers[message.method];
  if (!handler) { write({ id: message.id, error: { code: -32601, message: "Method not found: " + message.method } }); return; }
  write({ id: message.id, result: await handler(message.params ?? {}) });
});
