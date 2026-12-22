// The made-up library both versions are measured on, in a scratch home that stands in for the person's.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDemoHome, seedLibrary, writeSkill } from "../media/demo-library.mjs";

// The skill the check switches off and on. It exists for one agent only, and its name sorts first, so its switch is on
// the first screen of any library size.
export const SWITCHED = "a-switched-skill";

// Where each version sits in the scratch folder. The names are equally long because the app sends its folders' paths to
// the window: a longer name would make the same code send more.
export const folders = { before: "v1", after: "v2" };

const verbs = ["check", "draft", "explain", "find", "group", "list", "merge", "plan", "rename", "review", "sort", "split", "test", "tidy", "trace", "write"];
const nouns = ["alerts", "builds", "charts", "commits", "errors", "forms", "indexes", "invoices", "labels", "layouts", "logs", "menus", "queries", "reports", "routes", "schemas", "scripts", "tables", "tickets", "tokens"];
const agentFolders = [".claude/skills", ".codex/skills", ".agents/skills", ".gemini/config/skills", ".grok/skills"];

// The same count always writes the same files. Every third skill is also copied for a second agent, so the duplicate
// report has work to do, as it has in a real library.
export function writeInstalledSkills(home, count) {
  writeSkill(path.join(home, agentFolders[0]), SWITCHED, "The skill the speed check switches off and on.");
  let written = 1;
  for (let i = 0; written < count; i++) {
    const series = Math.floor(i / (verbs.length * nouns.length));
    const verb = verbs[i % verbs.length];
    const noun = nouns[Math.floor(i / verbs.length) % nouns.length];
    const name = `${verb}-${noun}${series ? `-${series + 1}` : ""}`;
    const description = `Helps an agent ${verb} the ${noun} of a project and says what it checked.`;
    for (const folder of i % 3 === 0 ? [agentFolders[i % 5], agentFolders[(i + 1) % 5]] : [agentFolders[i % 5]]) {
      if (written === count) break;
      writeSkill(path.join(home, folder), name, description);
      written++;
    }
  }
}

// The agents and the login shell are stand-ins, so opening the app starts no real agent and reads no start-up file.
function scratchEnv(root, env) {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  for (const agent of ["agy", "antigravity", "claude", "codex", "cursor-agent", "gemini", "grok"]) {
    fs.writeFileSync(path.join(bin, agent), "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });
  }
  const shell = path.join(bin, "login-shell");
  fs.writeFileSync(shell, '#!/bin/sh\nexec /bin/sh -c "$2"\n', { mode: 0o755 });
  const own = Object.entries(env).filter(([name]) => name.startsWith("GIT_CONFIG_") || /^(HOME|USERPROFILE|PACKDECK_.*)$/.test(name));
  return { ...Object.fromEntries(own), PATH: `${bin}:/usr/bin:/bin`, SHELL: shell, LANG: "C.UTF-8", TERM: "dumb" };
}

// Fills root with a home of count installed skills, two packs and two profiles, saved by the packdeck command of the
// version in versionRoot, and returns the environment to open that version in.
export function createLibrary(root, versionRoot, count) {
  const env = createDemoHome(root);
  writeInstalledSkills(env.HOME, count);
  const scratch = scratchEnv(root, env);
  const cli = path.join(versionRoot, "src", "cli.ts");
  seedLibrary(scratch, (commandEnv, ...args) => execFileSync(process.execPath, [cli, ...args], { cwd: commandEnv.HOME, env: commandEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  return scratch;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [root, versionRoot, count] = process.argv.slice(2);
  process.stdout.write(JSON.stringify(createLibrary(root, versionRoot, Number(count))));
}
