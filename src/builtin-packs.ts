import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PACKDECK_TOOLS_ID, type BuiltinPackStatus } from "./builtin-pack-contract.ts";
import { packDir } from "./paths.ts";
import { removeTree } from "./remove-tree.ts";
import { bindLostCopySlot, commitRecoveredPack, copyFilesProblem, inspectCopyFiles, type PackSlotBinding } from "./pack-recovery.ts";
import { checkPackSlot, describePack, ensureHome, loadPacks, PackdeckError } from "./store.ts";
import { atomicWrite } from "./transaction.ts";
import type { PackRecord } from "./types.ts";

export { PACKDECK_TOOLS_ID, type BuiltinPackStatus };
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

const PACKDECK_CHANGE = `---
name: packdeck-change
description: Turns what the person asks for into a Packdeck change set (switching views, AI routes, link sources, warnings or profiles on or off, putting skills in or out of a profile) and stages it with packdeck plugins stage, so the person reviews it and presses Apply in the Packdeck desktop app. Use when the person asks you to change what Packdeck has on or off, or what a Packdeck profile holds.
---

# Change Packdeck with a staged change set

You write a change set and stage it. Packdeck checks it and keeps it on the change card in its Plugins view, where only the person's Apply applies it and Undo takes it back. Staging changes nothing else, and you never apply a set yourself.

## 1. Read what Packdeck has

Run:

    packdeck plugins list --json

Each record has an \`id\` (such as \`view:studio\`, \`route:grok\` or \`profile:Daily\`), a \`kind\`, whether it is \`enabled\` and whether it is \`locked\`. Locked records are never changed by a set. Profiles and packs are records too (\`profile:Daily\`, \`pack:matt\`). To see the skills in the library, run \`packdeck list --json\`: each skill's \`name\` and its \`packId\`, where pack \`matt\` is \`pack:matt\` in a set.

## 2. Write the change set

Write a JSON file in your working folder, such as \`packdeck-change.json\`:

    {
      "title": "Daily profile with tdd",
      "operations": [
        { "op": "switch", "id": "route:grok", "enabled": false },
        { "op": "add", "id": "profile:Daily" },
        { "op": "add-member", "profile": "profile:Daily", "pack": "pack:matt", "skill": "tdd" }
      ]
    }

Give it a short title in the person's terms. Use only what the person asked for:

- \`switch\` turns a record on or off (\`"enabled": true\` or \`false\`). Switching a profile on makes its skills reach the agents.
- \`add\` with a \`profile:<name>\` id makes an empty profile; \`remove\` takes a profile away.
- \`add-member\` and \`remove-member\` put a pack's skill in a profile or take it out; leave out \`skill\` for the whole pack.

Leave out every operation the person did not ask for. Never \`set\` a prompt's text, add or remove a pack or an Agent, or switch a warning off, unless the person asked for exactly that.

## 3. Stage it

Run:

    packdeck plugins stage <file> --json

A staged set answers with its \`staged\` id, its steps and \`"changed": false\`. A refused set names the operation and why, and nothing is kept: fix the file and stage it again. Stop after five rounds and tell the person what is still refused. \`packdeck plugins check <file> --json\` shows the same check without staging.

## 4. Hand it to the person

Tell the person, in your own words:

- the set's title and each step it would make;
- that nothing has changed yet: they review it on the change card in the Plugins view of the Packdeck desktop app and press Apply there, or Discard;
- that Undo, on the card or in History, takes the set back;
- that the staged set waits there for a day.

## What this skill does not do

- The only Packdeck commands you run are \`packdeck plugins list\`, \`packdeck list\`, \`packdeck plugins check\` and \`packdeck plugins stage\`. Never run \`packdeck plugins apply\`, \`on\`, \`off\` or \`undo\`, never turn profiles, packs or skills on or off any other way, and never run \`packdeck restore\`, \`packdeck add\`, \`packdeck remove\` or the draft commands under \`packdeck stage\`.
- Never edit Packdeck's own files or any agent's settings by hand; every change goes through a staged set the person applies.
- Never add packs from a folder, a link or a download, and never install software, run package managers or fetch anything from the network.
`;

// The shipped text of each built-in pack, by its relative path. Packdeck carries it in its own code, so the
// packaged desktop app adds the pack with no file of its own on disk and no network.
const BUILTIN_PACKS: Record<string, Record<string, string>> = {
  [PACKDECK_TOOLS_ID]: { "packdeck-build/SKILL.md": PACKDECK_BUILD, "packdeck-change/SKILL.md": PACKDECK_CHANGE },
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

// Read-only status of a shipped built-in pack in the user's library, distinguishing absent, up-to-date, outdated,
// missing-files recovery, and unowned/symlinked slot problems without touching disk.
export function builtinPackStatus(home: string, id: string, packs?: PackRecord[]): BuiltinPackStatus {
  const files = builtinPackFiles(id);
  if (!files) throw new PackdeckError(`unknown built-in pack ${id}; built-in packs: ${Object.keys(BUILTIN_PACKS).join(", ")}`, "INVALID_USAGE");
  const shippedVersion = builtinVersion(files);
  const skills = Object.keys(files)
    .filter((relative) => relative.endsWith("/SKILL.md"))
    .map((relative) => relative.split("/")[0])
    .sort();
  const existing = (packs ?? loadPacks(home)).find((pack) => pack.id === id);
  if (!existing) {
    return { id, state: "not-installed", installedVersion: null, shippedVersion, skills };
  }
  const outdated = existing.version !== shippedVersion || existing.source !== BUILTIN_SOURCE;
  const fileState = inspectCopyFiles(home, existing);
  if (fileState.kind === "invalid" || fileState.kind === "unreadable" || fileState.kind === "unexpected") {
    return {
      id,
      state: "problem",
      installedVersion: existing.version ?? null,
      shippedVersion,
      skills,
      message: copyFilesProblem(existing.id, fileState).message,
    };
  }
  if (fileState.kind === "partial") {
    if (outdated) {
      return {
        id,
        state: "update-available",
        installedVersion: existing.version ?? null,
        shippedVersion,
        skills,
      };
    }
    return {
      id,
      state: "problem",
      installedVersion: existing.version ?? null,
      shippedVersion,
      skills,
      message: copyFilesProblem(existing.id, fileState).message,
    };
  }
  if (fileState.kind === "gone") {
    return {
      id,
      state: "files-missing",
      installedVersion: existing.version ?? null,
      shippedVersion,
      skills,
      message: `${existing.id}'s files are missing from the library.`,
    };
  }
  if (outdated) {
    return {
      id,
      state: "update-available",
      installedVersion: existing.version ?? null,
      shippedVersion,
      skills,
    };
  }
  return { id, state: "installed", installedVersion: existing.version ?? null, shippedVersion, skills };
}

export function addBuiltinPack(home: string, id: string): PackRecord & { updated?: boolean } {
  const files = builtinPackFiles(id);
  if (!files) throw new PackdeckError(`unknown built-in pack ${id}; built-in packs: ${Object.keys(BUILTIN_PACKS).join(", ")}`, "INVALID_USAGE");
  ensureHome(home);
  const version = builtinVersion(files);
  const existing = loadPacks(home).find((pack) => pack.id === id);
  let restoreBinding: PackSlotBinding | null = null;
  if (existing) {
    const state = inspectCopyFiles(home, existing);
    const upToDate = existing.version === version && existing.source === BUILTIN_SOURCE;
    if (state.kind === "invalid" || state.kind === "unreadable" || state.kind === "unexpected") {
      throw copyFilesProblem(existing.id, state);
    }
    if (upToDate) {
      if (state.kind === "present") return existing;
      if (state.kind !== "gone") throw copyFilesProblem(existing.id, state);
      restoreBinding = bindLostCopySlot(home, existing);
    }
  }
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
    if (restoreBinding) {
      commitRecoveredPack(home, id, temporary, restoreBinding);
      return { ...pack, updated: true };
    }
    // Last before the library changes. The copy found above was read past any linked library or pack folder, so a
    // link there, made before the command or while the new copy was staged, is refused before anything moves.
    checkPackSlot(home, id);
    try {
      // An older copy moves aside before the new one takes its place, so the library never holds a half-written
      // pack; skills keep their names, so profiles that hold it stay valid.
      if (fs.existsSync(target)) {
        const aside = path.join(path.resolve(home), `.builtin-retired-${randomUUID()}`);
        fs.renameSync(target, aside);
        retired = aside;
        // A link put in the emptied slot, or in place of the library, must not receive the new copy.
        checkPackSlot(home, id);
      }
      fs.renameSync(temporary, target);
    } catch (error) {
      if (retired) retired = putBack(home, id, retired, error);
      throw error;
    }
    return existing ? { ...pack, updated: true } : pack;
  } finally {
    removeTree(temporary, true);
    if (retired) removeTree(retired, true);
  }
}

// A failed update puts the older copy back only into a slot that is still plain: moving it back through a link would
// hand it to another tree. Otherwise it stays where it was moved aside, and the error names it.
function putBack(home: string, id: string, retired: string, error: unknown): null {
  try {
    checkPackSlot(home, id);
    fs.renameSync(retired, packDir(home, id));
  } catch (cleanup) {
    if (error instanceof Error) error.message += `; Packdeck kept the older copy of ${id} as ${path.basename(retired)} in its own folder: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`;
  }
  return null;
}
