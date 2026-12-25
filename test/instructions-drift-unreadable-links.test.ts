// Intent: an instruction or rule file, or a rules folder, that is a link whose target Packdeck cannot read is reported as
// unreadable with the reason, and only a link whose target is gone is called broken. VISION.md: "Failures are named,
// never guessed".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { MAX_INSTRUCTION_BYTES, scanInstructionsAndRules } from "../src/instructions-drift.ts";
import { defaultHomes } from "../src/paths.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

const skip = readsEverything || (process.platform === "win32" && "POSIX folder permissions and file symlinks");

const filePlaces: Record<string, string> = {
  "global:claude:CLAUDE.md": ".claude/CLAUDE.md",
  "global:codex:AGENTS.md": ".codex/AGENTS.md",
  "global:codex:AGENTS.override.md": ".codex/AGENTS.override.md",
  "global:grok:AGENTS.md": ".grok/AGENTS.md",
  "global:gemini:GEMINI.md": ".gemini/GEMINI.md",
  "global:gemini-config:GEMINI.md": ".gemini/config/GEMINI.md",
  "global:copilot:copilot-instructions.md": ".copilot/copilot-instructions.md",
  "global:pi:AGENTS.md": ".pi/agent/AGENTS.md",
  "global:opencode:AGENTS.md": ".config/opencode/AGENTS.md",
  "global:agents:AGENTS.md": ".agents/AGENTS.md",
  "rule:claude:security.md": ".claude/rules/security.md",
  "rule:claude:web/style.md": ".claude/rules/web/style.md",
  "rule:cursor:security.mdc": ".cursor/rules/security.mdc",
  "rule:cursor:web/style.md": ".cursor/rules/web/style.md",
};

function link(target: string, at: string): void {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at);
}

const ruleText = "---\ndescription: Security\n---\nNever log secrets.\n";

// Each state says what a link at a place leads to, and returns how to open again what it closed.
const fileStates: Array<{ name: string; plant: (root: string, at: string, index: number) => (() => void) | void; warnings: string[] }> = [
  { name: "target missing", plant: (root, at) => link(path.join(root, "retired", "shared.md"), at), warnings: ["Broken symlink"] },
  {
    name: "target below a plain file",
    plant: (root, at) => {
      fs.writeFileSync(path.join(root, "notes"), "plain file\n");
      link(path.join(root, "notes", "shared.md"), at);
    },
    warnings: ["Broken symlink"],
  },
  {
    name: "target in a closed folder",
    plant: (root, at, index) => {
      const vault = path.join(root, "vault", String(index));
      fs.mkdirSync(vault, { recursive: true });
      fs.writeFileSync(path.join(vault, "shared.md"), ruleText);
      link(path.join(vault, "shared.md"), at);
      return denyRead(vault);
    },
    warnings: ["Could not be read (EACCES)"],
  },
  {
    name: "closed target file",
    plant: (root, at, index) => {
      const target = path.join(root, `shared-${index}.md`);
      fs.writeFileSync(target, ruleText);
      link(target, at);
      return denyRead(target);
    },
    warnings: ["Could not be read (EACCES)"],
  },
  {
    name: "closed target file over the preview cap",
    plant: (root, at, index) => {
      const target = path.join(root, `shared-${index}.md`);
      fs.writeFileSync(target, "x".repeat(MAX_INSTRUCTION_BYTES + 1));
      link(target, at);
      return denyRead(target);
    },
    warnings: ["Could not be read (EACCES)"],
  },
  { name: "link to itself", plant: (_root, at) => link(path.basename(at), at), warnings: ["Could not be read (ELOOP)"] },
];

const folderStates: Array<{ name: string; plant: (root: string, at: string, index: number) => (() => void) | void; warning: (shown: string) => string }> = [
  {
    name: "target missing",
    plant: (root, at) => link(path.join(root, "retired-rules"), at),
    warning: (shown) => `Broken symlink for rules folder: ${shown}`,
  },
  {
    name: "target below a plain file",
    plant: (root, at) => {
      fs.writeFileSync(path.join(root, "notes"), "plain file\n");
      link(path.join(root, "notes", "rules"), at);
    },
    warning: (shown) => `Broken symlink for rules folder: ${shown}`,
  },
  {
    name: "target in a closed folder",
    plant: (root, at, index) => {
      const vault = path.join(root, "vault", String(index));
      fs.mkdirSync(path.join(vault, "rules"), { recursive: true });
      link(path.join(vault, "rules"), at);
      return denyRead(vault);
    },
    warning: (shown) => `Could not read rules folder: ${shown} (EACCES)`,
  },
  {
    name: "closed target folder",
    plant: (root, at, index) => {
      const target = path.join(root, `shared-rules-${index}`);
      fs.mkdirSync(target);
      link(target, at);
      return denyRead(target);
    },
    warning: (shown) => `Could not list rules folder: ${shown} (EACCES)`,
  },
  {
    name: "link to itself",
    plant: (_root, at) => link(path.basename(at), at),
    warning: (shown) => `Could not read rules folder: ${shown} (ELOOP)`,
  },
];

function plantAll(t: TestContext, places: string[], plant: (root: string, at: string, index: number) => (() => void) | void) {
  const root = scratchFolder(t, "packdeck-instruction-links-");
  const open: Array<() => void> = [];
  const reopen = () => { while (open.length > 0) open.pop()!(); };
  try {
    places.forEach((place, index) => {
      const undo = plant(root, path.join(root, place), index);
      if (undo) open.push(undo);
    });
    return { homes: defaultHomes(root), reopen, closed: open.length > 0 };
  } catch (error) {
    reopen();
    throw error;
  }
}

// Bounded check: all 84 pairs of the 14 places an instruction or rule file is read from and the 6 things that stop a link
// there from being read.
test("a linked instruction or rule file is called broken only when its target is gone, and otherwise says why it could not be read", { skip }, (t) => {
  for (const state of fileStates) {
    const { homes, reopen, closed } = plantAll(t, Object.values(filePlaces), state.plant);
    const read = () => new Map(scanInstructionsAndRules(homes).files.map((file) => [file.id, file]));
    try {
      const files = read();
      for (const [id, place] of Object.entries(filePlaces)) {
        const file = files.get(id);
        assert.deepEqual(
          { isSymlink: file?.isSymlink, readable: file?.readable, warnings: file?.warnings },
          { isSymlink: true, readable: false, warnings: state.warnings },
          `${state.name}: ${place}`,
        );
      }
    } finally {
      reopen();
    }
    // The same links are readable once their targets open again, so the closed target was the only thing wrong.
    if (closed) {
      const files = read();
      for (const [id, place] of Object.entries(filePlaces)) assert.equal(files.get(id)?.readable, true, `${state.name}, opened again: ${place}`);
    }
  }
});

// Bounded check: all 10 pairs of the 2 rules folders and the 5 things that stop a link there from being read.
test("a linked rules folder is called broken only when its target is gone, and otherwise says why it could not be read", { skip }, (t) => {
  for (const state of folderStates) {
    const { homes, reopen } = plantAll(t, [".claude/rules", ".cursor/rules"], state.plant);
    try {
      assert.deepEqual(scanInstructionsAndRules(homes).warnings, [state.warning("~/.claude/rules"), state.warning("~/.cursor/rules")], state.name);
    } finally {
      reopen();
    }
  }
});

test("a linked rules folder outside the home directories is still skipped for being outside them", { skip }, (t) => {
  const outside = scratchFolder(t, "packdeck-instruction-outside-");
  fs.writeFileSync(path.join(outside, "security.md"), ruleText);
  const { homes } = plantAll(t, [".claude/rules"], (_root, at) => link(outside, at));
  const report = scanInstructionsAndRules(homes);
  assert.deepEqual(report.warnings, ["Skipped rules folder outside home directories: ~/.claude/rules"]);
  assert.equal(report.summary.rulesFound, 0);
});
