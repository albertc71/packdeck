// A stand-in for the installed claude program, answering with Claude Code 2.1.336's own help text and recorded
// answers. CLAUDE_STAND_IN selects how it behaves. Each -p run writes what it was given to CLAUDE_STAND_IN_RECORD,
// so a test can read the arguments, environment, working folder and standard input Packdeck gave it, and adds a
// line to CLAUDE_STAND_IN_RECORD.launches, so a test can count the runs.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const providers = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "providers");
const mode = process.env.CLAUDE_STAND_IN ?? "signed-in";
const args = process.argv.slice(2);

// Written whole under another name first, so a test polling for the record never reads half of it.
function record(stdin: string, descendant?: number) {
  const file = process.env.CLAUDE_STAND_IN_RECORD!;
  fs.writeFileSync(`${file}.part`, JSON.stringify({ args, env: process.env, cwd: process.cwd(), cwdEntries: fs.readdirSync(process.cwd()), stdin, pid: process.pid, parent: process.ppid, descendant }));
  fs.renameSync(`${file}.part`, file);
}

// A program claude started that keeps running after claude exits, as a tool or helper process could. With
// holdOutput it writes to claude's own standard output, so that output stays open while it runs. With leaveGroup
// on macOS and Linux it starts a process group of its own, as a program can on purpose.
function startDescendant(holdOutput: boolean, leaveGroup = false): number {
  // On Windows Node puts a child it starts in a job that ends it with its parent, which would end this program
  // before Packdeck's own cleanup is tested; detached keeps it in Packdeck's job only. On macOS and Linux detached
  // would leave Packdeck's process group, so there it stays attached.
  const detached = process.platform === "win32" || leaveGroup;
  // An escaped child is unreachable if the record never publishes its PID. Outlast the 60-second test, then exit.
  const keepAlive = leaveGroup ? "setTimeout(() => undefined, 120_000)" : "setInterval(() => undefined, 1000)";
  const child = spawn(process.execPath, ["-e", keepAlive], { stdio: ["ignore", holdOutput ? "inherit" : "ignore", "ignore"], detached });
  child.unref();
  return child.pid!;
}

if (args[0] === "--help" && mode === "hang-help") {
  // A program that never answers its help, as one stuck on a network share or an update prompt would.
  record("");
  setInterval(() => undefined, 1000);
} else if (args[0] === "--help") {
  const help = fs.readFileSync(path.join(providers, "claude-help.txt"), "utf8");
  // An older Claude Code: the same help without the --tools option.
  process.stdout.write(mode === "no-tools-flag" ? help.replace(/^ {2}--tools <tools\.\.\.>.*\r?\n(^ {20,}.*\r?\n)*/m, "") : mode === "no-partial-flag" ? help.replace(/^ {2}--include-partial-messages .*\r?\n(^ {20,}.*\r?\n)*/m, "") : help);
} else if (args.join(" ") === "--setting-sources  --strict-mcp-config auth status --json") {
  // Answers only when asked with the isolation flags; asked any other way, it falls through to the unexpected case.
  const status = JSON.parse(fs.readFileSync(path.join(providers, "claude-auth-status.json"), "utf8"));
  if (mode === "signed-out") process.stdout.write(JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" }));
  else if (mode === "api-key") process.stdout.write(JSON.stringify({ ...status, authMethod: "api_key" }));
  else if (mode === "no-provider") process.stdout.write(JSON.stringify({ ...status, apiProvider: undefined }));
  else process.stdout.write(JSON.stringify(status));
  process.exitCode = mode === "signed-out" || mode === "status-failed" ? 1 : 0;
} else if (args[0] === "-p") {
  fs.appendFileSync(`${process.env.CLAUDE_STAND_IN_RECORD}.launches`, `${process.pid}\n`);
  const stdin = fs.readFileSync(0, "utf8");
  const notSignedIn = () => JSON.parse(fs.readFileSync(path.join(providers, "claude-not-signed-in.json"), "utf8"));
  const reply = () => JSON.parse(fs.readFileSync(path.join(providers, "claude-mix-reply.json"), "utf8"));
  if (mode === "hang") {
    record(stdin, startDescendant(false));
    setInterval(() => undefined, 1000);
  } else if (mode === "streams" || mode === "streams-multibyte" || mode === "streams-then-hang") {
    // claude's stream-json: an init line, a partial-message line per piece of the reply and the result line. Each
    // line goes out in two writes cut at a byte in its middle, so a piece with a multi-byte character is split.
    record(stdin);
    const pieces = mode === "streams-multibyte" ? ["héllo ", "日本語 ", "🙂"] : ["{\"selection\":[\"S1\"],", "\"name\":\"Testing mix\"}"];
    const lines: string[] = [JSON.stringify({ type: "system", subtype: "init" })];
    for (const piece of pieces) lines.push(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } } }));
    lines.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: pieces.join("") }] } }));
    const hang = mode === "streams-then-hang";
    const out = hang ? lines.slice(0, 2) : [...lines, JSON.stringify({ ...reply(), result: pieces.join("") })];
    const pause = () => new Promise((resolve) => setTimeout(resolve, 40));
    void (async () => {
      for (const line of out) {
        const bytes = Buffer.from(`${line}
`, "utf8");
        const cut = Math.floor(bytes.length / 2);
        process.stdout.write(bytes.subarray(0, cut));
        await pause();
        process.stdout.write(bytes.subarray(cut));
        await pause();
      }
      if (hang) setInterval(() => undefined, 1000);
    })();
  } else if (mode === "reply-then-hang") {
    // The whole reply is out before the run is stopped, as when a cancel lands just as claude finishes.
    process.stdout.write(JSON.stringify(reply()));
    record(stdin, startDescendant(false));
    setInterval(() => undefined, 1000);
  } else if (mode === "reply-then-slow-group") {
    // claude answers in full and exits 0, while a program it started ignores the request to stop, so the group
    // takes until the forced stop to end: a cancel then lands after a complete, successful reply.
    // claude answers only once the program says it ignores the request, or the stop would end it before it could.
    const slow = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => undefined); process.stdout.write('ready'); process.stdout.end(); setInterval(() => undefined, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
    slow.stdout.once("data", () => {
      slow.unref();
      record(stdin, slow.pid);
      process.stdout.write(JSON.stringify(reply()));
    });
  } else if (mode === "group-cannot-stop") {
    // A helper leaves claude's process group, then leaves behind in it a finished program it never collects, which
    // no signal can end: the group stays until the helper goes. Python's setpgid does what Node cannot. The helper
    // also holds claude's output open, so Packdeck can exit only by letting go of it. A cancel before the
    // forked child rejoins the group would let the group disappear.
    const helper = spawn("python3", ["-c", [
      "import os, sys, time",
      "group = os.getpgid(0)",
      "os.setpgid(0, 0)",
      "if os.fork() == 0:",
      "    os.setpgid(0, group)",
      "    os.write(3, b'ready')",
      "    os._exit(0)",
      "time.sleep(120)",
    ].join("\n")], { stdio: ["ignore", "inherit", "ignore", "pipe"] });
    helper.unref();
    helper.stdio[3]!.once("data", () => record(stdin, helper.pid));
    setInterval(() => undefined, 1000);
  } else if (mode === "outside-group-holds-output") {
    record(stdin, startDescendant(true, true));
    process.stdout.write(JSON.stringify(reply()));
  } else if (mode === "leaves-descendant" || mode === "descendant-holds-output") {
    record(stdin, startDescendant(mode === "descendant-holds-output"));
    process.stdout.write(JSON.stringify(reply()));
  } else {
    record(stdin);
    if (mode === "no-credential") {
      process.stdout.write(fs.readFileSync(path.join(providers, "claude-not-signed-in.json"), "utf8"));
      process.exitCode = 1;
    } else if (mode === "server-error") {
      // The recorded error result with the sign-in error taken out: subtype still says success.
      const { api_error: _, ...result } = notSignedIn();
      process.stdout.write(JSON.stringify({ ...result, result: "API Error: 500 Internal server error" }));
      process.exitCode = 1;
    } else if (mode === "cut-off") {
      process.stdout.write(JSON.stringify({ ...reply(), result: "{\"selection\":[\"S1\"],\"name\":\"Test", stop_reason: "max_tokens" }));
    } else if (mode === "requested-model") {
      // Names a version of the family it was asked for as the model that wrote the reply.
      const recorded = reply();
      const { outputTokens, ...usage } = recorded.modelUsage["claude-sonnet-5-5"];
      recorded.modelUsage = { [`claude-${args[args.indexOf("--model") + 1]}-5-5`]: { ...usage, outputTokens } };
      process.stdout.write(JSON.stringify(recorded));
    } else if (process.env.CLAUDE_STAND_IN_REPLY_FILE) {
      // The model's answer text comes from a file, so a test can reply to a request other than a mix.
      process.stdout.write(JSON.stringify({ ...reply(), result: fs.readFileSync(process.env.CLAUDE_STAND_IN_REPLY_FILE, "utf8") }));
    } else {
      process.stdout.write(JSON.stringify(reply()));
    }
  }
} else {
  process.stderr.write(`unexpected arguments: ${args.join(" ")}\n`);
  process.exitCode = 2;
}
