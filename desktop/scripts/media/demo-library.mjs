// The neutral demo library the release media are recorded with: made-up packs and authors under example-* names,
// in a scratch home folder that also stands in for the user's home, so no real skill, person or local path shows.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripAgentEnv } from "../../../test/agent-env.ts";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const cli = path.join(repository, "src", "cli.ts");

// Skills already installed in each agent's own folder, found by a scan.
const installed = {
  [path.join(".claude", "skills")]: {
    "commit-message": "Writes a clear commit message from the staged changes.",
    "release-notes": "Drafts release notes from the changes merged since the last tag.",
  },
  [path.join(".codex", "skills")]: {
    "api-review": "Reviews an HTTP API change for anything that breaks existing callers.",
  },
  [path.join(".agents", "skills")]: {
    "doc-writer": "Turns code comments into a short how-to page.",
  },
  [path.join(".gemini", "config", "skills")]: {
    "sql-explain": "Explains a SQL query step by step and points out slow joins.",
  },
  [path.join(".grok", "skills")]: {
    "log-triage": "Groups log lines by cause and suggests where to look first.",
  },
};

// Packs served from local repositories in place of GitHub through git's insteadOf rewrite, added before recording.
// The Add pack link review downloads from the real GitHub, so the pack the video adds comes from a folder (folderPack).
// test-first sits in two packs on purpose: with both profiles on, Packdeck shows the clash.
export const packs = {
  "example-team/everyday-skills": {
    author: "Example Team",
    skills: {
      "plan-first": "Writes a short plan and checks it with you before changing code.",
      "test-first": "Writes a failing test before the fix, then makes it pass.",
      "tidy-up": "Removes dead code and unused imports in the files you touched.",
    },
  },
  "example-labs/review-kit": {
    author: "Example Labs",
    skills: {
      "code-review": "Reviews a change for bugs, missing tests and unclear names.",
      "security-pass": "Checks a change for secrets, injection and unsafe input handling.",
      "test-first": "Asks for a failing test that shows the bug before any fix.",
    },
  },
};

const folderPack = {
  author: "Example Studio",
  skills: {
    "changelog-keeper": "Keeps CHANGELOG.md in step with each merged change.",
    "readme-polish": "Tightens a README so it says what the project does, how to start and where to read more.",
  },
};

function skillFile(name, description) {
  const title = name.split("-").map((word) => word[0].toUpperCase() + word.slice(1)).join(" ");
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${title}\n\n${description}\n\n## Steps\n\n1. Read the task and the files it names.\n2. Say what you will do in one or two sentences.\n3. Do it, then show the result and what you checked.\n`;
}

function mitLicense(holder) {
  return `MIT License\n\nCopyright (c) 2026 ${holder}\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.\n`;
}

export function writeSkill(folder, name, description) {
  fs.mkdirSync(path.join(folder, name), { recursive: true });
  fs.writeFileSync(path.join(folder, name, "SKILL.md"), skillFile(name, description));
}

function writePackFiles(folder, name, pack) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "plugin.json"), `${JSON.stringify({ name, author: { name: pack.author } }, null, 2)}\n`);
  fs.writeFileSync(path.join(folder, "LICENSE"), mitLicense(pack.author));
  for (const [skill, description] of Object.entries(pack.skills)) writeSkill(path.join(folder, "skills"), skill, description);
}

// The folder's name becomes the pack's name.
export function writeFolderPack(folder) {
  writePackFiles(folder, path.basename(folder), folderPack);
}

// Git runs with an empty global configuration, no system configuration and no hooks, so nothing of the person's own applies.
function gitEnv(root) {
  const config = path.join(root, "gitconfig");
  if (!fs.existsSync(config)) fs.writeFileSync(config, "");
  const clean = Object.fromEntries(Object.entries(stripAgentEnv(process.env)).filter(([name]) => !name.toUpperCase().startsWith("GIT_")));
  return { ...clean, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
}

function git(root, cwd, ...args) {
  const hooks = path.join(root, "no-hooks");
  fs.mkdirSync(hooks, { recursive: true });
  const settings = ["user.name=Packdeck demo", "user.email=demo@packdeck.invalid", "commit.gpgsign=false", `core.hooksPath=${hooks}`];
  execFileSync("git", [...settings.flatMap((setting) => ["-c", setting]), ...args], { cwd, stdio: "ignore", env: gitEnv(root) });
}

// Builds the scratch home under root and returns the environment the app and the packdeck command run with.
export function createDemoHome(root) {
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  for (const [folder, skills] of Object.entries(installed)) {
    for (const [name, description] of Object.entries(skills)) writeSkill(path.join(home, folder), name, description);
  }
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{}\n");
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "default"\n');
  fs.writeFileSync(path.join(home, ".gemini", "config", "config.json"), "{}\n");
  fs.writeFileSync(path.join(home, ".gemini", "config", "skills.json"), "{}\n");
  fs.writeFileSync(path.join(home, ".grok", "config.toml"), "[cli]\n");

  const env = {
    ...gitEnv(root),
    HOME: home,
    USERPROFILE: home,
    PACKDECK_HOME: path.join(home, ".packdeck"),
    PACKDECK_ACCOUNTS_HOME: path.join(home, ".packdeck-accounts"),
    PACKDECK_CLAUDE_HOME: path.join(home, ".claude"),
    PACKDECK_CODEX_HOME: path.join(home, ".codex"),
    PACKDECK_GEMINI_HOME: path.join(home, ".gemini", "config"),
    PACKDECK_GROK_HOME: path.join(home, ".grok"),
    PACKDECK_GROK_SYSTEM_DIR: "",
    // Agent commands stay off: switching a profile writes only the scratch settings files.
    PACKDECK_REGISTER_CLI: "0",
  };
  const skillFolders = {
    CLAUDE: [".claude", "skills"], AGENTS: [".agents", "skills"], GROK: [".grok", "skills"], CODEX: [".codex", "skills"],
    GEMINI: [".gemini", "config", "skills"], CURSOR: [".cursor", "skills"], CURSOR_SYSTEM: [".cursor", "skills-cursor"], PI: [".pi", "agent", "skills"],
  };
  for (const [name, parts] of Object.entries(skillFolders)) {
    env[`PACKDECK_${name}_SKILLS`] = path.join(home, ...parts);
    fs.mkdirSync(env[`PACKDECK_${name}_SKILLS`], { recursive: true });
  }

  const rewrites = [];
  for (const [id, pack] of Object.entries(packs)) {
    const repo = path.join(root, "repos", id.replace("/", "--"));
    writePackFiles(repo, id.split("/")[1], pack);
    git(root, repo, "init", "-q", "-b", "main");
    git(root, repo, "add", ".");
    git(root, repo, "commit", "-q", "-m", id);
    rewrites.push([`url.${pathToFileURL(repo).href}.insteadOf`, `https://github.com/${id}.git`]);
  }
  env.GIT_CONFIG_COUNT = String(rewrites.length);
  rewrites.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

// Runs the packdeck command in the demo environment and returns what it printed.
export function packdeck(env, ...args) {
  return execFileSync(process.execPath, [cli, ...args], { cwd: env.HOME, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// The library the scenes start from: two packs, each the whole of one profile, and the installed skills scanned.
// run is the packdeck command to seed with; the speed check passes the command of the version it measures.
export function seedLibrary(env, run = packdeck) {
  const log = [];
  for (const [id, profile] of [["example-team/everyday-skills", "Daily"], ["example-labs/review-kit", "Review"]]) {
    log.push(run(env, "add", `https://github.com/${id}`));
    log.push(run(env, "profile", "create", profile));
    log.push(run(env, "profile", "add", profile, "--pack", id));
  }
  log.push(run(env, "scan"));
  return log.join("");
}
