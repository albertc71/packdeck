// A stand-in for the installed claude program, answering with Claude Code 2.1.336's own help text and recorded
// answers. CLAUDE_STAND_IN selects how it behaves; each -p run writes what it was given to CLAUDE_STAND_IN_RECORD,
// so a test can read the arguments, environment, working folder and standard input Packdeck gave it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const providers = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "providers");
const mode = process.env.CLAUDE_STAND_IN ?? "signed-in";
const args = process.argv.slice(2);

// Written whole under another name first, so a test polling for the record never reads half of it.
function record(stdin: string) {
  const file = process.env.CLAUDE_STAND_IN_RECORD!;
  fs.writeFileSync(`${file}.part`, JSON.stringify({ args, env: process.env, cwd: process.cwd(), cwdEntries: fs.readdirSync(process.cwd()), stdin, pid: process.pid }));
  fs.renameSync(`${file}.part`, file);
}

if (args[0] === "--help" && mode === "hang-help") {
  // A program that never answers its help, as one stuck on a network share or an update prompt would.
  record("");
  setInterval(() => undefined, 1000);
} else if (args[0] === "--help") {
  const help = fs.readFileSync(path.join(providers, "claude-help.txt"), "utf8");
  // An older Claude Code: the same help without the --tools option.
  process.stdout.write(mode === "no-tools-flag" ? help.replace(/^ {2}--tools <tools\.\.\.>.*\n(^ {20,}.*\n)*/m, "") : help);
} else if (args[0] === "auth" && args[1] === "status") {
  const status = JSON.parse(fs.readFileSync(path.join(providers, "claude-auth-status.json"), "utf8"));
  if (mode === "signed-out") process.stdout.write(JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" }));
  else if (mode === "api-key") process.stdout.write(JSON.stringify({ ...status, authMethod: "api_key" }));
  else process.stdout.write(JSON.stringify(status));
  process.exitCode = mode === "signed-out" ? 1 : 0;
} else if (args[0] === "-p") {
  const stdin = fs.readFileSync(0, "utf8");
  record(stdin);
  const notSignedIn = () => JSON.parse(fs.readFileSync(path.join(providers, "claude-not-signed-in.json"), "utf8"));
  const reply = () => JSON.parse(fs.readFileSync(path.join(providers, "claude-mix-reply.json"), "utf8"));
  if (mode === "hang") {
    setInterval(() => undefined, 1000);
  } else if (mode === "no-credential") {
    process.stdout.write(fs.readFileSync(path.join(providers, "claude-not-signed-in.json"), "utf8"));
    process.exitCode = 1;
  } else if (mode === "server-error") {
    // The recorded error result with the sign-in error taken out: subtype still says success.
    const { api_error: _, ...result } = notSignedIn();
    process.stdout.write(JSON.stringify({ ...result, result: "API Error: 500 Internal server error" }));
    process.exitCode = 1;
  } else if (mode === "cut-off") {
    process.stdout.write(JSON.stringify({ ...reply(), result: "{\"selection\":[\"S1\"],\"name\":\"Test", stop_reason: "max_tokens" }));
  } else {
    process.stdout.write(JSON.stringify(reply()));
  }
} else {
  process.stderr.write(`unexpected arguments: ${args.join(" ")}\n`);
  process.exitCode = 2;
}
