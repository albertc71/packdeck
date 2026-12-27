// A scripted stand-in for the installed Antigravity program's `agy acp`: it speaks the Agent Client Protocol on
// stdin and stdout for the exchanges Packdeck makes, and logs what it was started with and every message it read
// to the log file its scenario names. It proves Packdeck's side of the exchange only; what the real program does
// is checked live.
// Usage: node agy-stand-in.mjs <scenario.json> acp
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [scenarioFile, ...argv] = process.argv.slice(2);
const scenario = JSON.parse(fs.readFileSync(scenarioFile, "utf8"));
const log = (entry) => fs.appendFileSync(scenario.log, `${JSON.stringify(entry)}\n`);
const signedInFile = scenario.signedInFile;
log({
  started: argv,
  pid: process.pid,
  cwd: process.cwd(),
  cwdEntries: fs.readdirSync(process.cwd()),
  env: Object.fromEntries(["GEMINI_API_KEY", "GOOGLE_API_KEY", "HOME"].map((key) => [key, process.env[key] ?? null])),
});

// The deep model list is spliced in as text, since some platforms parse a list that deep but cannot stringify it.
const deep = () => `${'[{"options":'.repeat(scenario.depth)}[]${"}]".repeat(scenario.depth)}`;
const line = (message) => `${JSON.stringify({ jsonrpc: "2.0", ...message }).replace('"deep-options"', () => deep())}\n`;
const send = (message) => process.stdout.write(line(message));
const signedIn = () => !signedInFile || fs.existsSync(signedInFile);
let nextId = 1000;
const waiting = new Map();
const gateTimers = new Set();
let prompt = null;
let current = null;
const sessionId = "6d1f6f0e-0000-4000-8000-000000000001";
const update = (value) => send({ method: "session/update", params: { sessionId, update: value } });

// The files the agent writes into its working folder, as a build asks.
function writeFiles() {
  for (const [file, text] of Object.entries(scenario.files ?? {})) {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

function waitForFile(filePath, done) {
  if (fs.existsSync(filePath)) {
    done();
    return;
  }
  const timer = setInterval(() => {
    if (!fs.existsSync(filePath)) return;
    clearInterval(timer);
    gateTimers.delete(timer);
    done();
  }, 25);
  gateTimers.add(timer);
}

function clearGates() {
  for (const timer of gateTimers) clearInterval(timer);
  gateTimers.clear();
}

function finishPrompt(id) {
  if (scenario.finishAfterFile) {
    waitForFile(scenario.finishAfterFile, () => {
      writeFiles();
      answerPrompt(id);
    });
    return;
  }
  writeFiles();
  answerPrompt(id);
}

// The permission questions of the scenario, asked one after the other; an allowed one lets the files be written.
function askPermissions(id, asks) {
  let allowed = true;
  let open = asks.length;
  asks.forEach((call, index) => {
    const asked = nextId++;
    waiting.set(asked, (answer) => {
      log({ permissionAnswer: answer });
      if (!String(answer?.outcome?.optionId).startsWith("yes")) allowed = false;
      if (--open > 0) return;
      if (allowed) writeFiles();
      if (scenario.finishAfterFile) waitForFile(scenario.finishAfterFile, () => answerPrompt(id));
      else answerPrompt(id);
    });
    send({ id: asked, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: `call-${index + 1}`, ...call }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] } });
  });
}

function answerPrompt(id) {
  if (scenario.narration) {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: scenario.narration } });
    update({ sessionUpdate: "tool_call", toolCallId: "call-0", title: "Write file", kind: "edit", status: "completed" });
  }
  if (scenario.thought) update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t".repeat(scenario.thought) } });
  for (const text of scenario.chunks ?? []) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  send({ id, result: { stopReason: scenario.stopReason ?? "end_turn", ...(scenario.usage ? { usage: scenario.usage } : {}) } });
}

// The session's model as the scenario's program shapes it: a model option with flat values (the default), a
// model option found by category with values in groups, or the older model choice.
function modelState() {
  const offered = scenario.offered ?? ["gemini-4-hydrogen"];
  // A model option whose values sit in groups nested far deeper than the protocol's one level.
  if (scenario.modelShape === "deep") return { configOptions: [{ id: "model", category: "model", type: "select", currentValue: current, options: "deep-options" }] };
  if (scenario.modelShape === "models") return { models: { currentModelId: current, availableModels: offered.map((modelId) => ({ modelId, name: modelId })) } };
  if (scenario.modelShape === "grouped") return { configOptions: [{ id: "mode", category: "mode", currentValue: "agent", options: [{ value: "agent", name: "Agent" }] }, { id: "llm", category: "model", type: "select", currentValue: current, options: [{ group: "fast", name: "Fast", options: offered.slice(0, 1).map((value) => ({ value, name: value })) }, { group: "smart", name: "Smart", options: offered.slice(1).map((value) => ({ value, name: value })) }] }] };
  return { configOptions: [{ id: "model", category: "model", type: "select", currentValue: current, options: offered.map((value) => ({ value, name: value })) }] };
}

async function onRequest(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.5.31" }, authMethods: [], agentCapabilities: {} } });
    return;
  }
  if (method === "session/new") {
    if (!signedIn()) {
      send({ id, error: { code: -32000, message: "Authentication required: token ya29.secret-words" } });
      return;
    }
    if (scenario.hangOpen) return;
    if (scenario.openError) {
      send({ id, error: { code: scenario.openError, message: "no session: token ya29.secret-words" } });
      return;
    }
    const offered = scenario.offered ?? ["gemini-4-hydrogen"];
    current = offered[0];
    const opened = { id, result: { sessionId, ...modelState() } };
    // A permission question right after the session's answer, in one write so Packdeck reads both in the same
    // chunk.
    if (scenario.openAsk) {
      const asked = nextId++;
      waiting.set(asked, (answer) => log({ openAnswer: answer }));
      process.stdout.write(line(opened) + line({ id: asked, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "call-0" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] } }));
    }
    // A model report right behind the session's answer, in the same write.
    else if (scenario.openUpdate) process.stdout.write(line(opened) + line({ method: "session/update", params: { sessionId, update: { sessionUpdate: "current_model_update", currentModelId: scenario.openUpdate } } }));
    else send(opened);
    return;
  }
  if (method === "session/set_config_option") {
    if (!scenario.ignoreSwitch) current = params.value;
    // Words the program sends while it switches, before the prompt exists.
    if (scenario.earlyChunk) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: scenario.earlyChunk } });
    send({ id, result: scenario.switchAnswer === "empty" ? {} : modelState() });
    return;
  }
  if (method === "session/set_model") {
    if (!scenario.ignoreSwitch) current = params.modelId;
    send({ id, result: {} });
    update({ sessionUpdate: "current_model_update", currentModelId: current });
    return;
  }
  if (method === "session/prompt") {
    prompt = id;
    if (scenario.promptError) {
      send({ id, error: { code: scenario.promptError, message: "failed: token ya29.secret-words" } });
      return;
    }
    for (const text of scenario.earlyChunks ?? []) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    if (scenario.asks) {
      if (scenario.askAfterFile) waitForFile(scenario.askAfterFile, () => askPermissions(id, scenario.asks));
      else askPermissions(id, scenario.asks);
      return;
    }
    if (scenario.readFile) {
      const asked = nextId++;
      waiting.set(asked, (answer) => {
        log({ readAnswer: answer });
        answerPrompt(id);
      });
      send({ id: asked, method: "fs/read_text_file", params: { sessionId, path: path.join(process.cwd(), "x") } });
      return;
    }
    if (scenario.hang) return;
    if (scenario.drift) update({ sessionUpdate: "current_model_update", currentModelId: scenario.drift });
    finishPrompt(id);
    return;
  }
  send({ id, error: { code: -32601, message: "unknown" } });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    log({ read: message });
    if (message.method === "session/cancel") {
      clearGates();
      if (prompt !== null) send({ id: prompt, result: { stopReason: "cancelled" } });
      continue;
    }
    if (message.method) {
      void onRequest(message);
      continue;
    }
    const answer = waiting.get(message.id);
    if (answer) {
      waiting.delete(message.id);
      answer(message.result ?? message.error);
    }
  }
});
process.stdin.on("end", () => {
  clearGates();
  log({ inputEnded: true });
  // A helper the program started outside its own group, which keeps the output open for a while after it exits.
  if (scenario.holdOutput) log({ helper: spawn(process.execPath, ["-e", `setTimeout(() => {}, ${scenario.holdOutput})`], { stdio: ["ignore", "inherit", "ignore"], detached: true }).pid });
  process.exit(0);
});
