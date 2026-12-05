// A scripted stand-in for the installed Antigravity program's `agy acp`: it speaks the Agent Client Protocol on
// stdin and stdout as agy 1.5.25 does for the exchanges Packdeck makes, and logs what it was started with and
// every message it read to the log file its scenario names. It proves Packdeck's side of the exchange only;
// what the real program does with the custom agent is checked live.
// Usage: node agy-stand-in.mjs <scenario.json> acp [flags]
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [scenarioFile, ...argv] = process.argv.slice(2);
const scenario = JSON.parse(fs.readFileSync(scenarioFile, "utf8"));
const log = (entry) => fs.appendFileSync(scenario.log, `${JSON.stringify(entry)}\n`);
const flag = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const geminiDir = flag("--gemini-dir");
const agentFile = geminiDir && flag("--agent") ? path.join(geminiDir, "config", "agents", flag("--agent"), "agent.md") : null;
const signedInFile = scenario.signedInFile;
log({
  started: argv,
  pid: process.pid,
  cwd: process.cwd(),
  cwdEntries: fs.readdirSync(process.cwd()),
  agent: agentFile && fs.existsSync(agentFile) ? fs.readFileSync(agentFile, "utf8") : null,
  env: Object.fromEntries(["GEMINI_API_KEY", "GOOGLE_API_KEY", "AGY_CLI_DISABLE_AUTO_UPDATE", "AGY_CLI_HIDE_ACCOUNT_INFO"].map((key) => [key, process.env[key] ?? null])),
});

if (argv.includes("--login")) {
  if (scenario.loginSays) process.stdout.write(`${scenario.loginSays}
`);
  if (signedInFile) fs.writeFileSync(signedInFile, "yes");
  process.exit(scenario.loginExit ?? 0);
}

// The deep model list is spliced in as text, since some platforms parse a list that deep but cannot stringify it.
const deep = () => `${'[{"options":'.repeat(scenario.depth)}[]${"}]".repeat(scenario.depth)}`;
const line = (message) => `${JSON.stringify({ jsonrpc: "2.0", ...message }).replace('"deep-options"', () => deep())}\n`;
const send = (message) => process.stdout.write(line(message));
const signedIn = () => !signedInFile || fs.existsSync(signedInFile);
let nextId = 1000;
const waiting = new Map();
let prompt = null;
let current = null;
const sessionId = "6d1f6f0e-0000-4000-8000-000000000001";
const update = (value) => send({ method: "session/update", params: { sessionId, update: value } });

function answerPrompt(id) {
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
    send({ id, result: { protocolVersion: 1, agentInfo: { name: "agy", version: scenario.version ?? "1.5.25" }, authMethods: [], agentCapabilities: {} } });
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
    // A tool report before the session's answer, or a permission question right after it, in one write so
    // Packdeck reads both in the same chunk.
    if (scenario.openAsk === "tool") process.stdout.write(line({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "call-0", title: "Read file", kind: "read", status: "pending" } } }) + line(opened));
    else if (scenario.openAsk === "permission") process.stdout.write(line(opened) + line({ id: nextId++, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "call-0" }, options: [{ optionId: "no", name: "Reject", kind: "reject_once" }] } }));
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
  if (method === "session/close") {
    if (!scenario.hangClose) send({ id, result: {} });
    return;
  }
  if (method === "session/prompt") {
    prompt = id;
    if (scenario.promptError) {
      send({ id, error: { code: scenario.promptError, message: "failed: token ya29.secret-words" } });
      return;
    }
    if (scenario.ask === "permission") {
      const asked = nextId++;
      waiting.set(asked, (answer) => log({ permissionAnswer: answer }));
      send({ id: asked, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "call-1" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] } });
      return;
    }
    if (scenario.ask === "tool") {
      update({ sessionUpdate: "tool_call", toolCallId: "call-1", title: "Read file", kind: "read", status: "completed" });
      return;
    }
    if (scenario.ask === "read-file") {
      const asked = nextId++;
      waiting.set(asked, (answer) => log({ readAnswer: answer }));
      send({ id: asked, method: "fs/read_text_file", params: { sessionId, path: path.join(process.cwd(), "x") } });
      return;
    }
    if (scenario.hang) return;
    if (scenario.drift) update({ sessionUpdate: "current_model_update", currentModelId: scenario.drift });
    answerPrompt(id);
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
  log({ inputEnded: true });
  // A helper the program started that keeps its output open for a while after the program exits.
  if (scenario.holdOutput) log({ helper: spawn(process.execPath, ["-e", `setTimeout(() => {}, ${scenario.holdOutput})`], { stdio: ["ignore", "inherit", "ignore"] }).pid });
  // A tool report sent while the program stops, after the reply is in.
  if (scenario.lateTool) process.stdout.write(line({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "call-9", title: "Write file", kind: "edit", status: "pending" } } }), () => process.exit(0));
  else process.exit(0);
});
