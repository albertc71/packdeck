import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { mock } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { canLinkFiles, contents } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Intent: a report that a skill link written ../../team/lint came back from off and on as the full path of team/lint, so it
// broke once the person moved the folder and showed as a change where the folder is kept in git. VISION.md: Packdeck puts
// every change back exactly. The rule: however a link was written, switching its skill, agent or hook off and on again
// leaves a link that holds the same text.

type Engine = ReturnType<typeof openEngine>;
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const lint = "---\nname: lint\ndescription: Runs the linter alone\n---\n\nStop at the first failure.\n";
const diskFull = () => { throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); };
const release = "---\nname: release\ndescription: Drafts the release notes\n---\n\nList every merged pull request.\n";

// What a link can hold. What it leads to lies in the folder team, beside the agents' folders, or in node_modules in the
// link's own folder, which no scan reads.
const texts: Array<{ what: string; relative: boolean; beside?: true; text: (at: { from: string; base: string; target: string; folder: boolean }) => string }> = [
  { what: "a relative path", relative: true, text: ({ from, target }) => path.relative(from, target) },
  { what: "a relative path into its own folder", relative: true, beside: true, text: ({ from, target }) => path.relative(from, target) },
  { what: "a relative path no program would write", relative: true, text: ({ from, target, folder }) => `.${path.sep}${path.relative(from, target).split(path.sep).join(path.sep + path.sep)}${folder ? path.sep : ""}` },
  // shortcut leads to deep/down. Linux and macOS climb from there, where joining the text to the link's folder climbs from
  // base. Windows joins the text as well, so one step up from shortcut is base.
  { what: "a relative path that climbs out of a linked folder", relative: true, text: ({ from, base, target }) => [path.relative(from, path.join(base, "shortcut")), "..", ...(process.platform === "win32" ? [] : [".."]), path.relative(base, target)].join(path.sep) },
  { what: "a full path", relative: false, text: ({ target }) => target },
  { what: "a full path no program would write", relative: false, text: ({ base, target }) => [base, ".", path.relative(base, target)].join(path.sep) },
];

const skillWays = (rel: string): Record<string, (engine: Engine, base: string, gone: () => void) => void> => {
  const packId = "installed:cursor", item = { packId, relativePath: rel }, both = [item, { packId, relativePath: "notes/release" }];
  return {
    "its switch": (engine, _, gone) => { engine.toggleInstalledSkill({ ...item, enabled: false }); gone(); engine.toggleInstalledSkill({ ...item, enabled: true }); },
    "skill off and on": (engine, _, gone) => { engine.skillSwitch("lint", false, packId); gone(); engine.skillSwitch("lint", true, packId); },
    "Disable and Enable for several": (engine, _, gone) => { engine.toggleInstalledMany({ items: both, enabled: false }); gone(); engine.toggleInstalledMany({ items: both, enabled: true }); },
    "pack off and on": (engine, _, gone) => { engine.packSwitch(packId, false); gone(); engine.packSwitch(packId, true); },
    "Turn off all skills and Restore": (engine, _, gone) => { engine.allPacksOff(); gone(); engine.restore(); },
    "removing its Agent": (engine, _, gone) => {
      engine.toggleInstalledSkill({ ...item, enabled: false });
      gone();
      engine.plugins.apply({ operations: [{ op: "remove", id: "agent:cursor" }] });
    },
    "removing its Agent once more, after the disk failed with its link half made": (engine, _, gone) => {
      const remove = () => engine.plugins.apply({ operations: [{ op: "remove", id: "agent:cursor" }] });
      engine.toggleInstalledSkill({ ...item, enabled: false });
      gone();
      let copy: unknown;
      const symlink = fs.symlinkSync;
      const failing = [
        mock.method(fs, "symlinkSync", (...args: Parameters<typeof symlink>) => { symlink(...args); copy = args[1]; diskFull(); }),
        ...(["rmSync", "unlinkSync", "rmdirSync"] as const).map((name) => {
          const real = fs[name] as (...args: unknown[]) => void;
          return mock.method(fs, name, (...args: unknown[]) => args[0] === copy ? diskFull() : real(...args));
        }),
      ];
      try { assert.throws(remove, /ENOSPC/); } finally { for (const method of failing) method.mock.restore(); }
      assert.ok(fs.lstatSync(String(copy)).isSymbolicLink());
      remove();
    },
    "removing its Agent, Undo and its switch": (engine, _, gone) => {
      engine.toggleInstalledSkill({ ...item, enabled: false });
      engine.plugins.undo(engine.plugins.apply({ operations: [{ op: "remove", id: "agent:cursor" }] }).id);
      gone();
      engine.toggleInstalledSkill({ ...item, enabled: true });
    },
    "a switch off that fails on the next skill": (engine, base) => {
      write(path.join(base, ".packdeck", "disabled", "cursor", "notes"), "");
      assert.throws(() => engine.toggleInstalledMany({ items: both, enabled: false }), /release is not reached through a plain directory/);
    },
    "a switch on that fails on the next skill": (engine, base, gone) => {
      const place = path.join(base, ".cursor", "skills", "notes", "release");
      engine.toggleInstalledMany({ items: both, enabled: false });
      fs.mkdirSync(place, { recursive: true });
      assert.throws(() => engine.toggleInstalledMany({ items: both, enabled: true }), /Cannot restore release/);
      gone();
      fs.rmdirSync(place);
      engine.toggleInstalledMany({ items: both, enabled: true });
    },
  };
};
const partWays = (kind: "Agent" | "Hook", id: string): ReturnType<typeof skillWays> => ({
  "its switch": (engine, _, gone) => { engine[`toggle${kind}`](id, false); gone(); engine[`toggle${kind}`](id, true); },
  "Disable and Enable for several": (engine, _, gone) => { engine[`toggle${kind}sMany`]([{ id, enabled: false }]); gone(); engine[`toggle${kind}sMany`]([{ id, enabled: true }]); },
  "off and Restore": (engine, _, gone) => { engine[`toggle${kind}`](id, false); gone(); engine.restore(); },
  "a switch on that fails on the next one": (engine, base, gone) => {
    const [next, file] = { Agent: ["claude:agent:agents/release.md", ".claude/agents/release.md"], Hook: ["codex:file:hooks/release.sh", ".codex/hooks/release.sh"] }[kind];
    const both = (enabled: boolean) => kind === "Agent" ? engine.toggleAgentsMany([id, next].map((id) => ({ id, enabled })), "named") : engine.switchNamedHooks([id, next], enabled);
    both(false);
    const place = path.join(base, file), symlink = fs.symlinkSync;
    // The next one's place is taken only after every check passed.
    const taken = mock.method(fs, "symlinkSync", (...args: Parameters<typeof symlink>) => { symlink(...args); fs.mkdirSync(place); });
    try { assert.throws(() => both(true), (error: Error) => error.message.includes(`Cannot restore release`) && !error.message.includes("could not be put back")); } finally { taken.mock.restore(); }
    gone();
    fs.rmdirSync(place);
    both(true);
  },
});
// Every kind of link that Packdeck switches by taking it away: where it lies, and the file it leads to.
const links: Array<{ what: string; at: string; file: string; text: string; folder: boolean; ways: ReturnType<typeof skillWays> }> = [
  { what: "a skill", at: ".cursor/skills/lint", file: "lint/SKILL.md", text: lint, folder: true, ways: skillWays("lint") },
  { what: "a skill in a group's folder", at: ".cursor/skills/checks/lint", file: "lint/SKILL.md", text: lint, folder: true, ways: skillWays("checks/lint") },
  { what: "an agent's file", at: ".claude/agents/reviewer.md", file: "reviewer.md", text: "---\nname: reviewer\ndescription: Reviews a pull request\n---\nRead the diff first.\n", folder: false, ways: partWays("Agent", "claude:agent:agents/reviewer.md") },
  { what: "an agent's folder", at: ".gemini/config/agents/planner", file: "planner/agent.md", text: "---\nname: planner\ndescription: Plans the work\n---\nList the steps.\n", folder: true, ways: partWays("Agent", "gemini:agent:agents/planner") },
  { what: "a hook's file", at: ".codex/hooks/audit.sh", file: "audit.sh", text: "#!/bin/sh\necho audit\n", folder: false, ways: partWays("Hook", "codex:file:hooks/audit.sh") },
];

for (const link of links) test(`${link.what} that is a link comes back with the text it held, however it was written and switched back`, (t) => {
  const scratch = scratchFolder(t, "packdeck-link-text-");
  const symbolic = canLinkFiles(t, scratch);
  let cases = 0;
  for (const { what, relative, beside, text } of texts) for (const [way, run] of Object.entries(link.ways)) {
    if (!symbolic && (relative || !link.folder)) continue;
    const base = path.join(scratch, String(cases++));
    const place = path.join(base, link.at), from = path.dirname(place);
    const store = beside ? path.join(from, "node_modules") : path.join(base, "team");
    write(path.join(store, link.file), link.text);
    write(path.join(base, ".cursor", "skills", "notes", "release", "SKILL.md"), release);
    write(path.join(base, ".claude", "agents", "release.md"), release);
    write(path.join(base, ".codex", "hooks", "release.sh"), "#!/bin/sh\necho release\n");
    for (const folder of ["deep/down", ".claude", ".codex", ".gemini/config"]) fs.mkdirSync(path.join(base, folder), { recursive: true });
    fs.symlinkSync(path.join(base, "deep", "down"), path.join(base, "shortcut"), "junction");
    fs.mkdirSync(from, { recursive: true });
    const target = path.join(store, link.file.split("/")[0]);
    fs.symlinkSync(text({ from, base, target, folder: link.folder }), place, !link.folder ? "file" : relative ? "dir" : "junction");
    const homes = defaultHomes(base);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [base], registerWithCli: false });
    engine.scan();
    const agentFolder = path.join(base, link.at.split("/")[0]);
    const before = contents(agentFolder), held = fs.readlinkSync(place), label = `${what}, ${way}`;
    assert.equal(fs.readFileSync(path.join(place, link.folder ? path.basename(link.file) : ""), "utf8"), link.text, `${label}: the link leads there at the start`);
    run(engine, base, () => assert.equal(fs.lstatSync(place, { throwIfNoEntry: false }), undefined, `${label}: switched off`));
    assert.equal(fs.readlinkSync(place), held, label);
    assert.deepEqual(contents(agentFolder), before, `${label}: nothing else changes`);
  }
  assert.ok(cases > 0 || !link.folder);
});

test("a switch that cannot be undone names what the taken link held", (t) => {
  const base = scratchFolder(t, "packdeck-link-text-");
  if (!canLinkFiles(t, base)) return;
  const skills = path.join(base, ".cursor", "skills"), place = path.join(skills, "lint"), held = path.join("..", "..", "team", "lint");
  write(path.join(base, "team", "lint", "SKILL.md"), lint);
  write(path.join(skills, "release", "SKILL.md"), release);
  fs.symlinkSync(held, place, "dir");
  const homes = defaultHomes(base);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [base], registerWithCli: false });
  engine.scan();
  const unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", (file: string) => {
    unlink(file);
    if (file !== place) return;
    fs.renameSync(skills, path.join(base, "former-skills"));
    fs.mkdirSync(skills);
  });
  assert.throws(() => engine.packSwitch("installed:cursor", false), (error: Error) => error.message.includes(`The link at ${place} still needs restoring to ${held}.`));
});

// The same step text must not approve a different write, here a link that leads elsewhere.
test("removing an Agent is refused when the text of a link it puts back changed after the person looked", (t) => {
  const base = scratchFolder(t, "packdeck-link-text-");
  if (!canLinkFiles(t, base)) return;
  const place = path.join(base, ".cursor", "skills", "lint"), held = path.join("..", "..", "team", "lint");
  write(path.join(base, "team", "lint", "SKILL.md"), lint);
  fs.mkdirSync(path.dirname(place), { recursive: true });
  fs.symlinkSync(held, place, "dir");
  const homes = defaultHomes(base);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [base], registerWithCli: false });
  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "lint", enabled: false });
  const set = { operations: [{ op: "remove", id: "agent:cursor" }] };
  const shown = engine.plugins.check(set);
  assert.equal(shown.ok, true);
  const manifest = path.join(homes.packdeck, "disabled", "manifest.json");
  const record = fs.readFileSync(manifest, "utf8");
  const elsewhere = path.join("..", "..", "other", "lint");
  fs.writeFileSync(manifest, record.replace(JSON.stringify(held), JSON.stringify(elsewhere)));
  assert.notEqual(fs.readFileSync(manifest, "utf8"), record);
  assert.throws(() => engine.plugins.apply(set, shown.digest), /differs from what was shown/);
  assert.equal(fs.lstatSync(place, { throwIfNoEntry: false }), undefined);
});

// Windows makes a symbolic link only for some accounts, and reports EPERM to the rest. A junction needs no such right, and
// holds a full path whatever text it is made from. That path can read back with or without a separator at its end.
for (const allowed of [true, false]) test(`on Windows a relative link to a folder comes back ${allowed ? "with the text it held" : "as a junction to the same folder where the account cannot make symbolic links"}`, (t) => {
  const scratch = scratchFolder(t, "packdeck-link-text-");
  if (!canLinkFiles(t, scratch)) return;
  const symlink = fs.symlinkSync, platform = Object.getOwnPropertyDescriptor(process, "platform")!, ends = allowed ? [""] : ["", path.sep];
  let cases = 0;
  for (const end of ends) for (const link of links.filter(({ folder }) => folder)) for (const way of ["its switch", "removing its Agent", "removing its Agent once more, after the disk failed with its link half made"]) {
    const run = link.ways[way];
    if (!run) continue;
    const base = path.join(scratch, String(cases++));
    const place = path.join(base, link.at), from = path.dirname(place), target = path.join(base, "team", path.dirname(link.file));
    write(path.join(base, "team", link.file), link.text);
    fs.mkdirSync(from, { recursive: true });
    const held = path.relative(from, target);
    fs.symlinkSync(held, place, "dir");
    const homes = defaultHomes(base);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [base], registerWithCli: false });
    engine.scan();
    try {
      run(engine, base, () => {
        Object.defineProperty(process, "platform", { ...platform, value: "win32" });
        t.mock.method(fs, "symlinkSync", (text: string, at: string, type: fs.symlink.Type) => {
          if (type === "junction") return symlink(path.resolve(path.dirname(at), text) + end, at, type);
          if (!allowed) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
          symlink(text, at, type);
        });
      });
    } finally {
      Object.defineProperty(process, "platform", platform);
      t.mock.restoreAll();
    }
    const back = fs.readlinkSync(place), label = `${link.what}, ${way}${end && ", with a separator at the end"}`;
    assert.equal(allowed ? back : path.resolve(back), allowed ? held : target, label);
    assert.equal(fs.readFileSync(path.join(place, path.basename(link.file)), "utf8"), link.text, label);
  }
  assert.equal(cases, 7 * ends.length);
});
