import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { packDir } from "./paths.ts";
import { removeTree } from "./remove-tree.ts";
import { describePack, ensureHome, loadPacks, PackdeckError } from "./store.ts";
import { atomicWrite } from "./transaction.ts";
import type { PackRecord } from "./types.ts";

export const PACKDECK_TOOLS_ID = "builtin:packdeck-tools";
export const BUILTIN_SOURCE = "built into Packdeck";
export const BUILTIN_AUTHOR = "Packdeck";

const PACKDECK_BUILD = `---
name: packdeck-build
description: Builds a new agent skill or plugin as a Packdeck build draft, checks it with Packdeck's built-in checks, fixes the findings and hands the draft to the person to review and save in the Packdeck desktop app. Use when the person asks you to make, write or build a skill or plugin with Packdeck.
---

# Build a skill or plugin with Packdeck

You write the files. Packdeck keeps them in a draft, checks them and lets the person decide whether to save them. You never save a draft yourself.

## 1. Agree what to build

Find out, in a sentence or two, what the skill or plugin should do, which agents it is for (claude, codex, antigravity, grok; all four when the person does not say) and whether it is a skill (the default) or a plugin. Ask only when the request leaves this unclear.

## 2. Stage a build draft

Run, with the person's words as the text:

    packdeck stage build --text "<what it should do>" --for <agent,agent> --kind skill --json

Use \`--kind plugin\` for a plugin. Keep the \`id\` from the answer; every later step names it.

## 3. Read the built-in rules

Run:

    packdeck request <id>

It prints Packdeck's build prompt with the person's request and agents in it. Follow its rules for what the files may hold and how they are laid out. Ignore only its reply shape: instead of answering with JSON, write the files into a folder as described next.

## 4. Write the files

Make a new, empty folder in your working folder, such as \`packdeck-draft\`, and write plain files into it, never links:

- A skill: \`<folder>/<name>/SKILL.md\` and any reference files beside it. The one folder inside \`<folder>\` is the skill's name, and the description comes from SKILL.md's front matter.
- A plugin: \`<folder>/.claude-plugin/plugin.json\` with "name", "description" and "version", and the layout the build prompt gives. The name and description come from that file.

At most 40 UTF-8 text files, 128 KB each and 512 KB in total.

## 5. Validate and check

Run:

    packdeck validate <id> --folder <folder> --json
    packdeck check <id> --json

Validate copies the folder into the draft and runs the built-in checks. A refusal names a file as \`files[N]\`: the Nth file of the folder, counting from zero, with paths sorted as text. Check prints the findings again: each names its file, line and rule, and \`blocking\` says whether it stops saving.

## 6. Fix and repeat

Clear every blocking finding by changing the files in your folder, then validate and check again. Clear warnings too, unless the person's request needs what the warning names; then say why it stays. Stop after five rounds and tell the person what is still open.

## 7. Hand the draft to the person

Tell the person, in your own words:

- the draft id, the name, and what the files do;
- the findings that are left, warnings included;
- that they review and save it themselves with Save in the Packdeck desktop app. If they turned on saving agent drafts from their terminal in the app's Settings, they can instead run \`packdeck confirm <id>\` in their own terminal, where Packdeck asks them to type the name.
- that the draft expires after a day unless they save it.

## What this skill does not do

- The only Packdeck commands you run are \`packdeck stage build\`, \`packdeck request <id>\`, \`packdeck validate\`, \`packdeck check\` and \`packdeck inspect\`. Never run any other: not \`packdeck confirm\`, \`send\`, \`cancel\`, \`add\`, \`stage folder\`, \`stage import\` or \`stage mix\`, and never turn profiles, packs or skills on or off.
- Never add, import or stage skills or plugins from a folder, a link or a download, and never review files that came from the internet. When the person wants a downloaded skill reviewed, tell them to run \`packdeck request <id> --review security\` themselves and paste it into an AI chat, or use a Packdeck connection with tools off, so the files are read as text and nothing in them can run.
- Never install software, run package managers or fetch anything from the network to build the files.
`;

// The shipped text of each built-in pack, by its relative path. Packdeck carries it in its own code, so the
// packaged desktop app adds the pack with no file of its own on disk and no network.
const BUILTIN_PACKS: Record<string, Record<string, string>> = {
  [PACKDECK_TOOLS_ID]: { "packdeck-build/SKILL.md": PACKDECK_BUILD },
};

export function builtinPackFiles(id: string): Record<string, string> | null {
  return Object.hasOwn(BUILTIN_PACKS, id) ? BUILTIN_PACKS[id] : null;
}

export function isBuiltinSource(source: string): boolean {
  return source.startsWith("builtin:");
}

// The version is the SHA-256 of the shipped files, path and text, so a newer Packdeck with changed text replaces
// the library's copy and an unchanged one leaves it alone.
export function builtinVersion(files: Record<string, string>): string {
  const hash = createHash("sha256");
  for (const relative of Object.keys(files).sort()) {
    hash.update(relative).update("\0").update(files[relative]).update("\0");
  }
  return hash.digest("hex");
}

export function addBuiltinPack(home: string, id: string): PackRecord & { updated?: boolean } {
  const files = builtinPackFiles(id);
  if (!files) throw new PackdeckError(`unknown built-in pack ${id}; built-in packs: ${Object.keys(BUILTIN_PACKS).join(", ")}`);
  ensureHome(home);
  const version = builtinVersion(files);
  const existing = loadPacks(home).find((pack) => pack.id === id);
  if (existing && existing.version === version && existing.source === BUILTIN_SOURCE) return existing;
  const target = packDir(home, id);
  const temporary = fs.mkdtempSync(path.join(path.resolve(home), ".builtin-"));
  let retired: string | null = null;
  try {
    const output = path.join(temporary, "files");
    for (const [relative, text] of Object.entries(files)) {
      const file = path.join(output, ...relative.split("/"));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, { encoding: "utf8", flag: "wx" });
    }
    const described = describePack(output, id, BUILTIN_SOURCE, BUILTIN_AUTHOR, null, null, null, [], null);
    const filesRoot = path.join(target, "files");
    const pack: PackRecord = {
      ...described,
      skills: described.skills.map((skill) => ({ ...skill, directory: path.join(filesRoot, path.relative(output, skill.directory)) })),
      version,
    };
    atomicWrite(path.join(temporary, "pack.json"), JSON.stringify(pack, null, 2) + "\n");
    // An older copy moves aside before the new one takes its place, so the library never holds a half-written
    // pack; skills keep their names, so profiles that hold it stay valid.
    if (fs.existsSync(target)) {
      retired = path.join(path.resolve(home), `.builtin-retired-${randomUUID()}`);
      fs.renameSync(target, retired);
    }
    try {
      fs.renameSync(temporary, target);
    } catch (error) {
      if (retired) fs.renameSync(retired, target);
      retired = null;
      throw error;
    }
    return existing ? { ...pack, updated: true } : pack;
  } finally {
    removeTree(temporary, true);
    if (retired) removeTree(retired, true);
  }
}
