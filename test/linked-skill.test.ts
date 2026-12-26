// Intent: a report that a profile silently dropped a skill whose SKILL.md is a link: Codex and Antigravity got the skill's
// folder without it, and no message said so. Such a skill must load, or be named as left out. VISION.md: "When a file
// cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so."
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { computeTriggerTest } from "../src/trigger-test.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

// README.md, Profiles: each skill or profile switch, All off and Restore name the links it leaves out of a skill's folder.
const linksLeftOut = (name: string, links: string[]) =>
  `Daily: left out ${links.join(", ")} of the skill ${name} from installed:claude; ${links.length === 1 ? "it is a link" : "they are links"}, and in a skill's folder Packdeck follows no link but SKILL.md`;

// Makes a pipe and returns how to put it in a file's place, or undefined on Windows, which has no such files. A process
// hands text to whoever opens the pipe: with no writer, code that opens it would never return, nor would the test. It
// waits before it opens the pipe again, since a reader gets to the end only while no writer has it open. With numbered,
// each read gets another text, so code that compares two reads sees a change.
function servePipe(t: TestContext, root: string, text: string, numbered = false): ((file: string) => void) | undefined {
  if (process.platform === "win32") return undefined;
  const pipe = path.join(root, "pipe");
  execFileSync("mkfifo", [pipe]);
  const writer = spawn("sh", ["-c", 'trap "" PIPE; n=0; while :; do n=$((n + 1)); printf %s%s "$1" "${3:+$n}" > "$2"; sleep 0.1; done', "sh", text, pipe, numbered ? "numbered" : ""], { stdio: "ignore" });
  t.after(() => writer.kill("SIGKILL"));
  return (file) => fs.linkSync(pipe, file);
}

// Installs a skill in Claude Code's folder for every combination of the nine ways to reach a SKILL.md, a plain or linked
// skill folder, with or without another file, with or without a hook, to be made unreadable or not. With extras [false],
// only those with neither another file nor a hook.
function linkedSkills(t: TestContext, extras = [false, true]) {
  const root = scratchFolder(t, "packdeck-linked-skill-");
  const links = canLinkFiles(t, root);
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(home, { recursive: true });
  const installed = homes.skillRoots.find((item) => item.id === "claude")!.path;
  const dotfiles = path.join(root, "dotfiles");
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const text = (name: string, draft: number, hook = false) =>
    `---\nname: ${name}\ndescription: Drafts release notes from merged pull requests\n${hook ? "hooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: ./notify.sh\n" : ""}---\n\nDraft ${draft}: list each merged pull request.\n`;

  // Each returns the file that holds the text.
  const ways: Record<string, (folder: string, name: string) => string> = {
    plain: (folder) => path.join(folder, "SKILL.md"),
    absolute: (folder, name) => {
      const target = path.join(dotfiles, `${name}.md`);
      fs.symlinkSync(target, path.join(folder, "SKILL.md"), "file");
      return target;
    },
    relative: (folder, name) => {
      const target = path.join(dotfiles, `${name}.md`);
      fs.symlinkSync(path.relative(folder, target), path.join(folder, "SKILL.md"), "file");
      return target;
    },
    twice: (folder, name) => {
      const [target, hop] = [path.join(dotfiles, `${name}.md`), path.join(dotfiles, `${name}-current.md`)];
      fs.symlinkSync(target, hop, "file");
      fs.symlinkSync(hop, path.join(folder, "SKILL.md"), "file");
      return target;
    },
    beside: (folder) => {
      fs.symlinkSync("instructions.md", path.join(folder, "SKILL.md"), "file");
      return path.join(folder, "instructions.md");
    },
    // Through the installed folder, which is itself a link for a linked skill folder.
    inside: (folder, name) => {
      fs.symlinkSync(path.join(installed, name, "instructions.md"), path.join(folder, "SKILL.md"), "file");
      return path.join(folder, "instructions.md");
    },
    back: (folder, name) => {
      const hop = path.join(dotfiles, `${name}-current.md`);
      fs.symlinkSync(path.join(installed, name, "instructions.md"), hop, "file");
      fs.symlinkSync(hop, path.join(folder, "SKILL.md"), "file");
      return path.join(folder, "instructions.md");
    },
    onward: (folder, name) => {
      const target = path.join(dotfiles, `${name}.md`);
      fs.symlinkSync("current.md", path.join(folder, "SKILL.md"), "file");
      fs.symlinkSync(path.relative(folder, target), path.join(folder, "current.md"), "file");
      return target;
    },
    subfolder: (folder, name) => {
      const target = path.join(dotfiles, name, "release.md");
      fs.symlinkSync(path.join("current", "release.md"), path.join(folder, "SKILL.md"), "file");
      fs.symlinkSync(path.relative(folder, path.dirname(target)), path.join(folder, "current"), "dir");
      return target;
    },
  };
  // The link other than SKILL.md that a way leaves in the skill's folder.
  const otherLinks: Record<string, string> = { onward: "current.md", subfolder: "current" };
  const skills: { name: string; file: string; target: string; otherLink?: string; script: boolean; hook: boolean; readable: boolean }[] = [];
  fs.mkdirSync(installed, { recursive: true });
  fs.mkdirSync(dotfiles);
  for (const [way, link] of Object.entries(ways)) {
    if (way !== "plain" && !links) continue;
    for (const linkedFolder of [false, true]) for (const script of extras) for (const hook of extras) for (const readable of readsEverything ? [true] : [true, false]) {
      const name = [way, linkedFolder && "folder", script && "script", hook && "hook", !readable && "locked"].filter(Boolean).join("-");
      const folder = path.join(linkedFolder ? path.join(root, "shared") : installed, name);
      fs.mkdirSync(folder, { recursive: true });
      if (linkedFolder) fs.symlinkSync(folder, path.join(installed, name), process.platform === "win32" ? "junction" : "dir");
      const target = link(folder, name);
      put(target, text(name, 0, hook));
      if (script) put(path.join(folder, "scripts", "list.sh"), "git log --merges\n");
      skills.push({ name, file: path.join(installed, name, "SKILL.md"), target, otherLink: otherLinks[way], script, hook, readable });
    }
  }
  assert.equal(skills.length, (links ? 9 : 1) * (readsEverything ? 2 : 4) * extras.length ** 2);
  return { root, homes, links, installed, put, text, skills };
}

// Bounded check of one rule on the real engine: whether a skill's SKILL.md is a file or a link to one that exists, after
// every switch and Restore a profile that holds the skill publishes it for each agent that lacks it, with the text its
// SKILL.md leads to now and no hook that text declares, or names it as left out when that text cannot be read. Every
// combination of the nine ways to reach a SKILL.md, a plain or linked skill folder, with or without another file, with or
// without a hook, readable or not. The next test also takes away the file a link leads to.
test("whether a skill's SKILL.md is a file or a link to one that exists, every switch and Restore publishes its current text without its hooks, or names the skill left out", (t) => {
  const { root, homes, installed, put, text, skills } = linkedSkills(t);
  put(path.join(installed, "code-review", "SKILL.md"), text("code-review", 0));

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  engine.createProfile("Daily");
  engine.createProfile("Empty");
  for (const { name } of skills) engine.addToProfile("Daily", "installed:claude", name);
  engine.on("Daily");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  const codeReview = (enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled }).effects;
  const actions: [string, () => string[]][] = [
    ["switch another skill off", () => codeReview(false)],
    ["turn another profile on", () => engine.on("Empty").effects],
    ["turn the profile off", () => engine.off("Daily").effects],
    ["switch another skill on", () => codeReview(true)],
    ["turn the profile on", () => engine.on("Daily").effects],
    ["restore", () => engine.restore()],
  ];
  for (const { target, readable } of skills) if (!readable) denyRead(target);
  for (const [index, [what, act]] of actions.entries()) {
    const draft = index + 1;
    for (const { name, target, hook, readable } of skills) if (readable) fs.writeFileSync(target, text(name, draft, hook));
    const said = act();
    for (const { name, file, otherLink, script, hook, readable } of skills) {
      const label = `${name}, ${what}`;
      const lines = said.filter((line) => line.includes(`the skill ${name} from installed:claude`));
      if (!readable) {
        assert.equal(lines.length, 1, label);
        assert.ok(lines[0].startsWith(`Daily: left out the skill ${name} `) && lines[0].includes(`could not read ${file} (`), `${label}: ${lines[0]}`);
      } else {
        // Restore takes every hook out, so it does not name the ones a front matter declares, while still naming links left out.
        assert.deepEqual(lines, [
          ...(what !== "restore" && hook ? [`Daily: left out the hooks that the skill ${name} from installed:claude declares in its front matter; they come only with the whole pack`] : []),
          ...(otherLink ? [linksLeftOut(name, [otherLink])] : []),
        ], label);
      }
      for (const agent of ["codex", "antigravity"]) {
        const folder = path.join(plugin, `${agent}-skills`, name);
        if (!readable) {
          assert.equal(fs.existsSync(folder), false, `${label}, ${agent}`);
          continue;
        }
        const published = path.join(folder, "SKILL.md");
        assert.equal(fs.existsSync(published) ? fs.readFileSync(published, "utf8") : "no SKILL.md", text(name, draft), `${label}, ${agent}`);
        assert.equal(fs.existsSync(path.join(folder, "scripts", "list.sh")), script, `${label}, ${agent}`);
      }
    }
    assert.deepEqual(said.filter((line) => line.includes("did not add")), [], what);
  }
});

// Intent: a report that a saved profile published a skill without its SKILL.md, and did not say so, once a switch had moved
// the skill's folder and its SKILL.md was a relative link. README.md, Profiles: a SKILL.md that is a link loads with the
// text of the file it leads to, also after switching the skill off has moved its folder, and is named if that file is gone.
//
// Bounded check of one rule on the real engine: wherever switches, All off and Restore have put a skill's folder, each
// saved profile that holds the skill publishes the text its SKILL.md led to while the skill was on, as that file is now,
// or names the skill as left out when that file cannot be read or is gone, and calls no link broken whose file is there.
// Adding to the profile that is off names the same skills and no other. README.md, Profiles: you can still add skills to a
// profile that holds a skill that is gone, and Packdeck names the missing skill.
// It covers every combination linkedSkills makes, in a profile that is on and one that is off, through every step below.
test("wherever a switch or Restore puts a skill's folder, each saved profile publishes the text its SKILL.md led to, or names the skill left out when that file cannot be read or is gone", (t) => {
  const { root, homes, installed, put, text, skills } = linkedSkills(t);
  put(path.join(installed, "code-review", "SKILL.md"), text("code-review", 0));
  // Where a relative link would lead if it were followed from the place its folder is moved to.
  for (const { name } of skills) put(path.join(homes.packdeck, "dotfiles", `${name}.md`), text(name, 99));
  // Kimi Code reads Claude Code's folder and has no skill switch of its own, so switching a skill off moves its folder.
  fs.mkdirSync(homes.kimi!, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  for (const profile of ["Daily", "Weekly", "Empty"]) engine.createProfile(profile);
  for (const profile of ["Daily", "Weekly"]) engine.addManyToProfile(profile, skills.map(({ name }) => ({ packId: "installed:claude", skillName: name })));
  engine.on("Daily");

  const items = skills.map(({ name }) => ({ packId: "installed:claude", relativePath: name }));
  const codeReview = (enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled }).effects;
  const switchThem = (enabled: boolean) => engine.toggleInstalledMany({ items, enabled }).effects;
  const steps: { what: string; act: () => string[]; away: boolean; gone?: boolean }[] = [
    { what: "switch them off", act: () => switchThem(false), away: true },
    { what: "turn another profile on", act: () => engine.on("Empty").effects, away: true },
    { what: "turn it off with the linked files gone", act: () => engine.off("Empty").effects, away: true, gone: true },
    { what: "turn it on with them back", act: () => engine.on("Empty").effects, away: true },
    { what: "switch another skill off with them gone", act: () => codeReview(false), away: true, gone: true },
    { what: "switch it on with them back", act: () => codeReview(true), away: true },
    { what: "switch them on", act: () => switchThem(true), away: false },
    { what: "switch them off for Kimi Code alone", act: () => engine.toggleInstalledMany({ items: items.map((item) => ({ ...item, harness: "kimi" as const })), enabled: false }).effects, away: true },
    { what: "switch all skills off", act: () => engine.allPacksOff().effects, away: true },
    { what: "restore", act: () => engine.restore(), away: false },
    { what: "turn the profile on after it", act: () => engine.on("Daily").effects, away: false },
    { what: "switch another skill off with them gone and the skills on", act: () => codeReview(false), away: false, gone: true },
    { what: "switch them off with them back", act: () => switchThem(false), away: true },
    { what: "switch them on with them gone", act: () => switchThem(true), away: false, gone: true },
    { what: "switch another skill on with them back", act: () => codeReview(true), away: false },
    { what: "switch them off again", act: () => switchThem(false), away: true },
    { what: "restore with them gone", act: () => engine.restore(), away: false, gone: true },
    { what: "turn the profile on once Packdeck finds them again", act: () => { engine.scan(); return engine.on("Daily").effects; }, away: false },
  ];
  const moved = (name: string) => path.join(homes.packdeck, "disabled", "claude", name);
  // A file inside a plain skill folder moves with it.
  const now = ({ name, target }: { name: string; target: string }) => target.startsWith(path.join(installed, name) + path.sep) && !fs.existsSync(path.dirname(target)) ? path.join(moved(name), path.basename(target)) : target;
  for (const [index, { what, act, away: moves, gone }] of steps.entries()) {
    // Packdeck moves no skill it cannot read, so these files are closed once their folders are away.
    if (index === 1) for (const skill of skills) if (!skill.readable) denyRead(now(skill));
    const taken = gone ? skills.filter((skill) => path.basename(skill.target) !== "SKILL.md") : [];
    for (const skill of skills) if (skill.readable || index === 0) fs.writeFileSync(now(skill), text(skill.name, index, skill.hook));
    for (const skill of taken) fs.renameSync(now(skill), `${now(skill)}.gone`);
    const said = act();
    // Weekly stays off, so adding to it writes no plugin and only names what the profile goes without.
    const added = engine.addManyToProfile("Weekly", [{ packId: "installed:claude", skillName: "code-review" }]).report?.effects ?? [];
    for (const skill of taken) fs.renameSync(`${now(skill)}.gone`, now(skill));
    assert.deepEqual(said.filter((line) => line.includes("did not add") || (!gone && line.includes("broken symbolic link"))), [], what);
    for (const skill of skills) {
      const { name, script } = skill;
      const readable = skill.readable || index === 0;
      const away = moves && (skill.readable || index < 6);
      const file = now(skill);
      assert.equal(fs.existsSync(path.join(installed, name)), !away, `${name}, ${what}`);
      const missing = taken.includes(skill);
      assert.equal(added.filter((line) => line.startsWith(`Weekly holds the skill ${name} from installed:claude, but Packdeck could not `)).length, readable && !missing ? 0 : 1, `add to Weekly holding ${name}, ${what}`);
      for (const profile of ["Daily", "Weekly"]) {
        const label = `${name} in ${profile}, ${what}`;
        const lines = said.filter((line) => line.startsWith(`${profile}: left out the skill ${name} from installed:claude; `));
        if (readable && !missing) assert.deepEqual(lines, [], label);
        else {
          assert.equal(lines.length, 1, label);
          // SKILL.md, the file that holds the text, or the link between them; or, for a skill the scan no longer lists, the
          // folder the profile holds it from.
          const shown = [file, path.join(root, "dotfiles", `${name}-current.md`), ...[installed, path.join(homes.packdeck, "disabled", "claude"), path.join(root, "shared")].map((folder) => path.join(folder, name, "SKILL.md"))];
          assert.ok(shown.some((place) => lines[0].includes(`could not read ${place} (`)) || (missing && !away && lines[0].includes(`could not find or open it in ${installed}. `)), `${label}: ${lines[0]}`);
        }
        const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", `pd-${profile.toLowerCase()}`);
        for (const agent of ["codex", "antigravity", ...(away ? ["claude"] : [])]) {
          const folders = ["skills", `${agent}-skills`].map((folder) => path.join(plugin, folder, name))
            // Restore empties a folder it takes a skill out of, and leaves it.
            .filter((folder) => fs.existsSync(folder) && fs.readdirSync(folder, { recursive: true, withFileTypes: true }).some((entry) => !entry.isDirectory()));
          assert.equal(folders.length, readable && !missing ? 1 : 0, `${label}, ${agent}`);
          for (const folder of folders) {
            const published = path.join(folder, "SKILL.md");
            assert.equal(fs.existsSync(published) ? fs.readFileSync(published, "utf8") : "no SKILL.md", text(name, index), `${label}, ${agent}`);
            assert.equal(fs.existsSync(path.join(folder, "scripts", "list.sh")), script, `${label}, ${agent}`);
          }
        }
      }
    }
  }
});

// Intent: a report that a profile switch never ended, and stalled the engine, once the file that a switched-off skill's
// SKILL.md leads to had been replaced by a pipe: the switch must end and name the skill as left out. README.md, Profiles:
// each skill or profile switch, All off and Restore name a skill whose SKILL.md cannot be read, and the first switch once
// it can be read puts it back.
//
// Bounded check of one rule on the real engine: while a folder or a pipe is in the place of the file that holds a skill's
// text, each switch, All off and Restore ends, names the skill once for every saved profile that holds it and publishes
// nothing of it. A skill that stays switched off is published again by the first switch once the file is back. One that is
// switched on is passed over by a scan meanwhile, as when its folder is gone, so that takes a scan first. It covers the
// nine ways to reach a SKILL.md with a plain or linked skill folder, each action right after the files are replaced, and
// for skills that stay switched off also every action after the others.
test("while a folder or a pipe is in the place of the file that holds a skill's text, each switch, All off and Restore names the skill left out, and the first switch once the file is back publishes it", (t) => {
  const { root, homes, installed, put, text, skills } = linkedSkills(t, [false]);
  const held = skills.filter(({ readable }) => readable);
  put(path.join(installed, "code-review", "SKILL.md"), text("code-review", 0));
  // Kimi Code reads Claude Code's folder and has no skill switch of its own, so switching a skill off moves its folder.
  fs.mkdirSync(homes.kimi!, { recursive: true });
  // Different bytes at each read make Confirm reject the preview if either step reads the pipe instead of omitting it.
  const putPipe = servePipe(t, root, text("pipe", 1), true);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  for (const profile of ["Daily", "Weekly", "Empty"]) engine.createProfile(profile);
  for (const profile of ["Daily", "Weekly"]) engine.addManyToProfile(profile, held.map(({ name }) => ({ packId: "installed:claude", skillName: name })));
  const snapshot = createPanelRequests(engine)["packdeck.snapshot"];
  const switchThem = (enabled: boolean) => engine.toggleInstalledMany({ items: held.map(({ name }) => ({ packId: "installed:claude", relativePath: name })), enabled }).effects;
  const codeReview = (enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled }).effects;
  // A file inside a plain skill folder moves with it.
  const now = ({ name, target }: { name: string; target: string }) => fs.existsSync(path.dirname(target)) ? target : path.join(homes.packdeck, "disabled", "claude", name, path.basename(target));
  const published = (profile: string) => {
    const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", `pd-${profile.toLowerCase()}`);
    return Object.fromEntries(held.flatMap(({ name }) => {
      const file = ["skills", "codex-skills"].map((folder) => path.join(plugin, folder, name, "SKILL.md")).find((file) => fs.existsSync(file));
      return file ? [[name, fs.readFileSync(file, "utf8")]] : [];
    }));
  };
  const all = (draft: number) => Object.fromEntries(held.map(({ name }) => [name, text(name, draft)]));

  // SKILL.md, the file that holds the text, before and after a switch moves its folder, or the link between them.
  const files = new Map(held.map(({ name, target }) => [name, [
    target,
    path.join(root, "dotfiles", `${name}-current.md`),
    path.join(root, "shared", name, "SKILL.md"),
    ...[installed, path.join(homes.packdeck, "disabled", "claude")].flatMap((folder) => ["SKILL.md", path.basename(target)].map((file) => path.join(folder, name, file))),
  ]]));

  // The last item: for skills in which state the action scans before it publishes, so that it names them as gone.
  type Action = [what: string, act: () => string[], gone?: "on" | "off"];
  const others: Action[] = [
    ["turn the profile off", () => engine.off("Daily").effects],
    ["turn another profile on", () => engine.on("Empty").effects],
    ["switch another skill off", () => codeReview(false), "on"],
    ["turn the profile on", () => engine.on("Daily").effects],
    ["switch another skill on", () => codeReview(true), "on"],
    ["All off", () => engine.allProfilesOff().effects],
  ];
  const restore: Action = ["restore", () => engine.restore()];
  const turnOff = { operations: [{ op: "switch", id: "profile:Daily", enabled: false }] };
  // The window's load between two actions scans, so each action on skills that are switched on has a round of its own.
  const rounds: ["on" | "off", Action[]][] = [
    ["off", [["confirm the preview", () => engine.plugins.apply(turnOff, engine.plugins.check(turnOff).digest).effects]]],
    ["off", others],
    ["off", [["switch them on", () => switchThem(true), "off"]]],
    ["off", [restore]],
    ...[...others, restore].map((action): ["on", Action[]] => ["on", [action]]),
  ];
  let draft = 0;
  for (const kind of ["folder", ...(putPipe ? ["pipe"] : [])]) for (const [state, actions] of rounds) {
    engine.on("Daily");
    switchThem(state === "on");
    const round = `${state}, ${kind}, ${actions[0][0]}`;
    assert.deepEqual([published("Daily"), published("Weekly")], [all(draft), all(draft)], `before ${round}`);
    for (const skill of held) {
      const file = now(skill);
      fs.rmSync(file);
      if (kind === "folder") fs.mkdirSync(file);
      else putPipe!(file);
    }
    for (const [what, act, gone] of actions) {
      const said = act();
      assert.deepEqual([published("Daily"), published("Weekly")], [{}, {}], `${round}, ${what}`);
      for (const { name } of held) for (const profile of ["Daily", "Weekly"]) {
        const label = `${name} in ${profile}, ${round}, ${what}`;
        const lines = said.filter((line) => line.startsWith(`${profile}: left out the skill ${name} from installed:claude; `));
        assert.equal(lines.length, 1, label);
        const why = gone === state ? [`could not find or open it in ${installed}. `] : files.get(name)!.map((file) => `could not read ${file} (not a regular file). `);
        assert.ok(why.some((words) => lines[0].includes(words)), `${label}: ${lines[0]}`);
      }
      // The window loads, and adding to the profile that stays off names the same skills.
      assert.deepEqual(snapshot().profiles.map(({ name }) => name).sort(), ["Daily", "Empty", "Weekly"], what);
      const added = engine.addManyToProfile("Weekly", [{ packId: "installed:claude", skillName: "code-review" }]).report?.effects ?? [];
      assert.deepEqual(held.filter(({ name }) => added.filter((line) => line.startsWith(`Weekly holds the skill ${name} from installed:claude, but Packdeck could not `)).length !== 1), [], what);
    }
    draft++;
    for (const skill of held) {
      const file = now(skill);
      fs.rmSync(file, { recursive: true });
      fs.writeFileSync(file, text(skill.name, draft));
    }
    if (actions !== others) engine.scan();
    engine.on("Empty");
    assert.deepEqual([published("Daily"), published("Weekly")], [all(draft), all(draft)], `once the file is back after ${round}`);
  }
});

// Intent: the same report's goal, that every saved profile holding the skill still publishes it or names it left out. A
// profile can hold a skill by its name alone; with two copies of one text under that name, moving one of them must not
// make the copies differ. README.md, Profiles: a profile loads without a skill whose SKILL.md Packdeck cannot read.
//
// Bounded check of that rule for two such copies: one or both moved, and each copy's linked file there, gone, closed, or
// with a folder or a pipe in its place.
test("a profile that holds a skill by name publishes a copy whose linked file can be read, wherever its folder is, or names the skill left out when none can", (t) => {
  const root = scratchFolder(t, "packdeck-linked-copies-");
  if (!canLinkFiles(t, root)) return t.skip("this account cannot make file links");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex, homes.kimi!]) fs.mkdirSync(home, { recursive: true });
  const installed = homes.skillRoots.find((item) => item.id === "claude")!.path;
  const text = "---\nname: release-notes\ndescription: Drafts release notes from merged pull requests\n---\n\nList each merged pull request.\n";
  const copies = ["release-notes", "release-notes-draft"].map((folder) => {
    const [source, directory] = [path.join(root, "dotfiles", `${folder}.md`), path.join(installed, folder)];
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, text);
    fs.mkdirSync(directory, { recursive: true });
    fs.symlinkSync(path.relative(directory, source), path.join(directory, "SKILL.md"), "file");
    return { folder, source, directory };
  });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude", "release-notes");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  const putPipe = servePipe(t, root, text);
  const take: Record<string, (file: string) => () => void> = {
    there: () => () => {},
    gone: (file) => {
      fs.renameSync(file, `${file}.gone`);
      return () => fs.renameSync(`${file}.gone`, file);
    },
    ...(readsEverything ? {} : { closed: denyRead }),
    folder: (file) => {
      fs.renameSync(file, `${file}.gone`);
      fs.mkdirSync(file);
      return () => { fs.rmdirSync(file); fs.renameSync(`${file}.gone`, file); };
    },
    ...(putPipe ? { pipe: (file: string) => {
      fs.renameSync(file, `${file}.gone`);
      putPipe(file);
      return () => fs.renameSync(`${file}.gone`, file);
    } } : {}),
  };
  for (const { folder, directory } of copies) {
    engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: folder, enabled: false });
    assert.equal(fs.existsSync(directory), false);
    for (const first of Object.keys(take)) for (const second of Object.keys(take)) {
      const label = `${folder} moved, first file ${first}, second file ${second}`;
      const giveBack = [take[first](copies[0].source), take[second](copies[1].source)];
      const { effects } = engine.on("Daily");
      const readable = first === "there" || second === "there";
      assert.equal(effects.filter((line) => line.startsWith("Daily: left out the skill release-notes from installed:claude; ")).length, readable ? 0 : 1, label);
      const published = ["skills", "codex-skills"].map((skills) => path.join(plugin, skills, "release-notes", "SKILL.md")).filter((file) => fs.existsSync(file));
      assert.deepEqual(published.map((file) => fs.readFileSync(file, "utf8")), readable ? [text] : [], label);
      const listed = engine.loadout().agents.find((agent) => agent.harness === "codex")!.entries.filter((entry) => entry.scope === "profile" && entry.kind === "skill");
      assert.deepEqual(listed.map(({ name, resolution }) => ({ name, resolution })), [{ name: "release-notes", resolution: readable ? "active" : "disabled" }], label);
      for (const give of giveBack) give();
      engine.off("Daily");
    }
  }
});

// Intent: a report that packdeck trigger test called a skill unreadable, and the blind-spot report passed over it, while
// the profile that holds it published the skill. README.md, Profiles: a SKILL.md that is a link loads with the text of the
// file it leads to, also after switching the skill off has moved its folder.
test("the trigger test and the blind-spot report read a switched-off skill's text where its SKILL.md led, as the profile that holds it does", (t) => {
  const { root, homes, put, text, skills } = linkedSkills(t);
  // Where a relative link would lead if it were followed from the place its folder is moved to.
  for (const { name } of skills) put(path.join(homes.packdeck, "dotfiles", `${name}.md`), `---\nname: ${name}\ndescription: Keeps the changelog\n---\n`);
  fs.mkdirSync(homes.kimi!, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  engine.createProfile("Daily");
  engine.addManyToProfile("Daily", skills.map(({ name }) => ({ packId: "installed:claude", skillName: name })));
  engine.toggleInstalledMany({ items: skills.map(({ name }) => ({ packId: "installed:claude", relativePath: name })), enabled: false });
  engine.on("Daily");

  // Codex omits skill descriptions by default (0.176.0+); enabling them here exercises reading each moved linked
  // SKILL.md's description text where the link originally led.
  put(path.join(homes.codex, "config.toml"), "[features]\nomit_skill_descriptions = false\n");
  const { agents, warnings } = computeTriggerTest(homes, homes.packdeck, "draft release notes from merged pull requests", { agent: "codex" });
  // Every skill has the same description, so those with a name of one word match best.
  const best = skills.map(({ name }) => name).filter((name) => !name.includes("-")).sort();
  assert.deepEqual(agents.map(({ considered, unread, skills }) => ({ considered, unread, skills: [...skills].sort() })), [{ considered: skills.length, unread: [], skills: best }]);
  assert.deepEqual(warnings.filter((line) => line.includes("was not compared")), []);
  const description = /^description: (.*)$/m.exec(text("any", 0))![1];
  const generated = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  const version = (JSON.parse(fs.readFileSync(path.join(generated, ".codex-plugin", "plugin.json"), "utf8")) as { version: string }).version;
  // A window this small makes every listing longer than its budget, so the report gives the listing's length.
  const listing = computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 1000 }).listingBudgets.find((budget) => budget.harness === "codex");
  assert.equal(
    listing?.totalChars,
    skills.reduce((sum, { name }) => {
      const subfolder = fs.existsSync(path.join(generated, "codex-skills", name, "SKILL.md")) ? "codex-skills" : "skills";
      return sum + name.length + path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily", version, subfolder, name, "SKILL.md").length + description.length;
    }, 0),
  );
});

// Intent: a report that a skill switched off by moving its folder made two questions come up that nothing calls for:
// which pack a name means, though both copies hold one text, and the preview of a profile already confirmed as it is.
// README.md, Profiles: the skill loads with the text its SKILL.md led to.
test("two copies of one text still answer to one name, and a confirmed profile still switches without its window, after a switch moved a folder with a relative SKILL.md link", (t) => {
  const root = scratchFolder(t, "packdeck-linked-name-");
  if (!canLinkFiles(t, root)) return t.skip("this account cannot make file links");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex, homes.kimi!]) fs.mkdirSync(home, { recursive: true });
  const text = "---\nname: release-notes\ndescription: Drafts release notes from merged pull requests\n---\n\nList each merged pull request.\n";
  const source = path.join(root, "dotfiles", "release-notes.md");
  fs.mkdirSync(path.dirname(source));
  fs.writeFileSync(source, text);
  for (const id of ["claude", "codex"]) {
    const folder = path.join(homes.skillRoots.find((item) => item.id === id)!.path, "release-notes");
    fs.mkdirSync(folder, { recursive: true });
    fs.symlinkSync(path.relative(folder, source), path.join(folder, "SKILL.md"), "file");
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude", "release-notes");
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "release-notes", enabled: false });

  engine.markProfilePreviewed("Daily", engine.profileScope("Daily"));
  assert.equal(engine.switchPreviewed({ name: "Daily", enabled: true, exclusive: false }).switched, true);
  engine.skillSwitch("release-notes", false);
  assert.deepEqual(engine.installed().map(({ rootId, states }) => [rootId, states.some(({ status }) => status === "on")]).sort(), [["claude", false], ["codex", false]]);

  // Intent: a report that a switch never ended once a pipe had taken the linked file's place. The tray leaves a switch that
  // would go without the skill to the preview, and copies whose text cannot be read are not taken for the same skill.
  const putPipe = servePipe(t, root, text);
  if (!putPipe) return;
  fs.rmSync(source);
  putPipe(source);
  engine.markProfilePreviewed("Daily", engine.profileScope("Daily"));
  assert.deepEqual(engine.switchPreviewed({ name: "Daily", enabled: false, exclusive: false }), { switched: false });
  assert.throws(() => engine.skillSwitch("release-notes", true), { message: "release-notes names more than one skill; pass --pack" });
});

// Intent: a report that the tray switched a confirmed profile without its preview after the file its skill's SKILL.md links
// to was edited, though an edited plain SKILL.md brings the preview up. desktop/README.md: a profile you confirmed in its
// preview, and whose files have not changed since, switches from the tray without the window; a changed one opens its preview.
//
// Bounded check of one rule on the real engine: however a skill's SKILL.md is reached, and wherever switches have put the
// skill's folder since the preview was confirmed, the tray's switch publishes the confirmed text while that is the skill's
// text, and asks for the preview while the text is edited, gone or taken from another file. Every combination of the nine
// ways to reach a SKILL.md with a plain or linked skill folder, confirmed while the skill is on and while it is off, beside
// other skills whose linked files are closed or have become a folder, which gains a file before each switch, or a pipe.
test("a confirmed profile switches from the tray only while the text its skill's SKILL.md leads to is the confirmed one, wherever a switch has put the skill's folder", (t) => {
  const { root, homes, links, installed, put, text, skills } = linkedSkills(t, [false]);
  // Where a relative link would lead if it were followed from the place its folder is moved to.
  for (const { name } of skills) put(path.join(homes.packdeck, "dotfiles", `${name}.md`), text(name, 99));
  // Kimi Code reads Claude Code's folder and has no skill switch of its own, so switching a skill off moves its folder.
  fs.mkdirSync(homes.kimi!, { recursive: true });
  const dotfiles = path.join(root, "dotfiles");
  // Packdeck keeps a switched-off skill in its list whatever its link leads to.
  const putPipe = servePipe(t, root, text("pipe", 1), true);
  const strays = links ? ["folder", ...(putPipe ? ["pipe"] : [])].map((kind) => ({ kind, name: `stray-${kind}`, file: path.join(dotfiles, `stray-${kind}`) })) : [];
  for (const { name, file } of strays) {
    put(file, text(name, 0));
    fs.mkdirSync(path.join(installed, name));
    fs.symlinkSync(file, path.join(installed, name, "SKILL.md"), "file");
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  if (links) engine.toggleInstalledMany({ items: strays.map(({ name }) => ({ packId: "installed:claude", relativePath: name })), enabled: false });
  for (const { kind, file } of strays) {
    fs.rmSync(file);
    if (kind === "folder") fs.mkdirSync(file);
    else putPipe!(file);
  }
  for (const { target, readable } of skills) if (!readable && target.startsWith(dotfiles + path.sep)) denyRead(target);
  const held = skills.filter(({ readable }) => readable);
  engine.createProfile("Daily");
  engine.addManyToProfile("Daily", held.map(({ name }) => ({ packId: "installed:claude", skillName: name })));
  const confirm = () => engine.markProfilePreviewed("Daily", engine.profileScope("Daily"));
  const switchThem = (enabled: boolean) => engine.toggleInstalledMany({ items: held.map(({ name }) => ({ packId: "installed:claude", relativePath: name })), enabled });
  const press = () => {
    if (!engine.switchPreviewed({ name: "Daily", enabled: !engine.status().profiles[0].on, exclusive: false }).switched) return "asks for the preview";
    return held.map(({ name }) => {
      const file = ["skills", "codex-skills"].map((folder) => path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily", folder, name, "SKILL.md")).find((file) => fs.existsSync(file));
      return file ? fs.readFileSync(file, "utf8") : `${name} is not published`;
    });
  };
  const confirmed = held.map(({ name }) => text(name, 0));

  for (const [state, act] of [
    ["confirmed while on", confirm],
    ["then switched off", () => switchThem(false)],
    ["confirmed while off", confirm],
    ["then switched on", () => switchThem(true)],
  ] as const) {
    act();
    for (const { kind, file } of strays) if (kind === "folder") put(path.join(file, `${state}.md`), "Not a skill's text\n");
    assert.deepEqual(press(), confirmed, `${state}, nothing changed`);
    for (const { name, target } of held) {
      // A file inside a plain skill folder moves with it.
      const file = fs.existsSync(target) ? target : path.join(homes.packdeck, "disabled", "claude", name, path.basename(target));
      const hop = path.join(dotfiles, `${name}-current.md`);
      const changes: Record<string, () => () => void> = {
        edited: () => { fs.writeFileSync(file, text(name, 1)); return () => fs.writeFileSync(file, text(name, 0)); },
        gone: () => { fs.renameSync(file, `${file}.gone`); return () => fs.renameSync(`${file}.gone`, file); },
      };
      // Until Packdeck scans again, a switched-off skill keeps the file its link led to at the last scan, and publishes that.
      if (fs.lstatSync(hop, { throwIfNoEntry: false })) changes["taken from another file"] = () => {
        const led = fs.readlinkSync(hop);
        const lead = (to: string) => { fs.rmSync(hop); fs.symlinkSync(to, hop, "file"); engine.scan(); };
        put(path.join(dotfiles, "another.md"), text(name, 2));
        lead("another.md");
        return () => lead(led);
      };
      for (const [what, change] of Object.entries(changes)) {
        const undo = change();
        assert.equal(press(), "asks for the preview", `${name}, ${state}, its text ${what}`);
        undo();
      }
    }
    assert.deepEqual(press(), confirmed, `${state}, every text put back`);
  }
});

// Intent: a review found that a plain file in the place of a skill's folder made every switch fail, where a deleted folder
// makes none fail.
test("a plain file in the place of a skill's folder stops no switch", (t) => {
  const root = scratchFolder(t, "packdeck-file-for-folder-");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(home, { recursive: true });
  const kit = path.join(root, "kit");
  for (const name of ["release-notes", "code-review"]) {
    fs.mkdirSync(path.join(kit, "skills", name), { recursive: true });
    fs.writeFileSync(path.join(kit, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Helps with ${name}\n---\n`);
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(kit);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  const folder = pack.skills.find((skill) => skill.name === "release-notes")!.directory;
  fs.rmSync(folder, { recursive: true });
  fs.writeFileSync(folder, "");
  engine.on("Daily");
  const published = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily", "skills");
  assert.deepEqual(fs.readdirSync(published), ["code-review"]);
});

// Intent: a review found that a damaged record of the switched-off skills made Restore stop before it took the hooks out
// of the generated plugins. README.md, Restore: it takes back every yes for hooks and tool servers, and removes them from
// the generated plugins it can verify. VISION.md: Packdeck says so when it cannot read a file.
test("a damaged record of switched-off skills keeps neither Restore from taking hooks out of the generated plugins nor a skill from being read", (t) => {
  const root = scratchFolder(t, "packdeck-damaged-record-");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(home, { recursive: true });
  const text = "---\nname: release-notes\ndescription: Drafts release notes from merged pull requests\n---\n";
  const folder = path.join(homes.skillRoots.find((item) => item.id === "claude")!.path, "release-notes");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), text);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(fileURLToPath(new URL("fixtures/toolkit/", import.meta.url)));
  engine.scan();
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const part = engine.parts().find((item) => "hash" in item && item.label === "hook on PostToolUse matching Edit|Write") as { id: string; hash: string };
  engine.allowPart(part.id, part.hash);
  engine.on("Work");
  const hooks = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work", "hooks", "hooks.json");
  const running = () => (fs.existsSync(hooks) ? Object.keys(JSON.parse(fs.readFileSync(hooks, "utf8")).hooks) : []);
  assert.deepEqual(running(), ["PostToolUse"]);
  const record = path.join(homes.packdeck, "disabled", "manifest.json");
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, "{ not json");
  assert.throws(() => engine.restore(), SyntaxError);
  assert.deepEqual(running(), []);
  assert.equal(engine.read("installed:claude", "release-notes", "SKILL.md").text, text);
  assert.ok(engine.dedupe().warnings.some(({ message }) => message.startsWith(`${record} could not be read (`)));
});

// Intent: a review found that the stall of a pipe in the linked file's place came back while switches.json is damaged: to
// tell two skills of one name apart, Packdeck compares their texts with the published one. VISION.md: "When a file cannot be
// read or matched to Packdeck's record, Packdeck leaves it alone and says so." The pipe serves the published text, so a read
// of it takes the skill for matched.
test("while switches.json is damaged, a folder or a pipe in the place of one of two same-named skills' linked file leaves the profile's plugin as it is, and named", (t) => {
  const root = scratchFolder(t, "packdeck-damaged-switches-");
  if (!canLinkFiles(t, root)) return t.skip("this account cannot make file links");
  const homes = defaultHomes(root);
  // Kimi Code reads Claude Code's folder and has no skill switch of its own, so switching a skill off moves its folder.
  for (const home of [homes.packdeck, homes.claude, homes.codex, homes.kimi!]) fs.mkdirSync(home, { recursive: true });
  const text = "---\nname: review-pr\ndescription: Reviews a pull request before it is merged\n---\n\nRead the changed files, then the tests.\n";
  const installed = homes.skillRoots.find((item) => item.id === "claude")!.path;
  const target = path.join(root, "dotfiles", "review-pr.md");
  for (const folder of [path.join(installed, "release-notes"), path.join(installed, "review-pr"), path.dirname(target)]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(installed, "release-notes", "SKILL.md"), text.replace("review-pr", "release-notes"));
  fs.writeFileSync(target, text);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(fileURLToPath(new URL("fixtures/toolkit/", import.meta.url))).id;
  engine.scan();
  engine.createProfile("Daily");
  for (const id of [pack, "installed:claude"]) engine.addToProfile("Daily", id);
  // Only a skill that comes to the folder later can share a name with another one in the profile.
  fs.symlinkSync(target, path.join(installed, "review-pr", "SKILL.md"), "file");
  engine.scan();
  engine.skillSwitch("review-pr", false, pack);
  engine.on("Daily");
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "review-pr", enabled: false });
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  // The switch goes by name, and only Codex keeps the installed copy.
  const published = () => fs.readFileSync(path.join(plugin, "codex-skills", "review-pr", "SKILL.md"), "utf8");
  assert.equal(published(), text);
  const part = engine.parts().find((item) => "hash" in item && item.label === "hook on PostToolUse matching Edit|Write") as { id: string; hash: string };
  const switches = path.join(homes.packdeck, "switches.json"), saved = fs.readFileSync(switches);
  const unmatched = () => engine.parts().filter(({ kind, id }) => kind === "unknown" && id.includes("for Daily,")).length;
  const putPipe = servePipe(t, root, text);
  for (const kind of ["file", "folder", ...(putPipe ? ["pipe"] : [])]) {
    fs.rmSync(target, { recursive: true });
    fs.writeFileSync(target, text);
    fs.writeFileSync(switches, saved);
    engine.allowPart(part.id, part.hash);
    if (kind !== "file") fs.rmSync(target);
    if (kind === "folder") fs.mkdirSync(target);
    if (kind === "pipe") putPipe!(target);
    fs.writeFileSync(switches, "{}\n");
    assert.equal(unmatched(), kind === "file" ? 0 : 1, kind);
    const left = engine.denyPart(part.id).effects.filter((line) => line.startsWith(`Packdeck left ${plugin} as it is: `));
    assert.equal(left.length, kind === "file" ? 0 : 1, kind);
    assert.equal(published(), text, kind);
  }
});

// Intent: a report that the app opened such a skill on another of its files, or on none, instead of its SKILL.md. The app
// opens SKILL.md when the list it asks for names it, so both answers are checked. Bounded check on the same skills, on,
// switched off and on again, each also with the file its link leads to taken away: a switch can move a skill's folder or
// remove the link to it, and then a link that led somewhere leads nowhere.
test("whether a skill's SKILL.md is a file or a link, opening the skill, switched on or off, shows its current text or says why it cannot be read", (t) => {
  const { root, homes, put, text, skills } = linkedSkills(t);
  // Where a relative link out of a linked skill folder would lead if it were followed from the installed folder.
  for (const { name } of skills) put(path.join(homes.claude, "dotfiles", `${name}.md`), "another file");
  // And where one in a plain skill folder would lead if it were followed from the place the folder is moved to.
  for (const { name } of skills) put(path.join(homes.packdeck, "dotfiles", `${name}.md`), "another file");
  // Kimi Code reads Claude Code's folder and has no skill switch of its own, so switching a skill off moves its folder.
  fs.mkdirSync(homes.skillRoots.find((item) => item.id === "kimi-code")!.path, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  const read = createPanelRequests(engine)["packdeck.read"];
  const items = skills.map(({ name }) => ({ packId: "installed:claude", relativePath: name }));
  for (const [index, state] of ["on", "off", "on again"].entries()) {
    if (index) engine.toggleInstalledMany({ items, enabled: state !== "off" });
    const allow: (() => void)[] = [];
    for (const { name, file, target, script, hook, readable } of skills) {
      const label = `${name}, ${state}`;
      const moved = path.join(homes.packdeck, "disabled", "claude", name);
      assert.equal(fs.existsSync(path.dirname(file)), state !== "off", label);
      // A file inside a plain skill folder moves with it.
      const now = fs.existsSync(target) ? target : path.join(moved, path.basename(target));
      fs.writeFileSync(now, text(name, index, hook));
      if (!readable) allow.push(denyRead(now));
      const input = { pack: "installed:claude", skill: name, relativePath: name };
      const beside = path.basename(target) === "instructions.md";
      assert.deepEqual(read(input).files, ["SKILL.md", ...(beside ? ["instructions.md"] : []), ...(script ? ["scripts/list.sh"] : [])], label);
      if (readable) assert.equal(read({ ...input, file: "SKILL.md" }).text, text(name, index, hook), label);
      else assert.throws(() => read({ ...input, file: "SKILL.md" }), (error: NodeJS.ErrnoException) => /^(EACCES|EPERM)$/.test(error.code!) && ["SKILL.md", now, path.join(root, "dotfiles", `${name}-current.md`)].some((shown) => error.message.includes(shown)), label);
      if (path.basename(now) === "SKILL.md") continue;
      fs.renameSync(now, `${now}.gone`);
      assert.ok(read(input).files.includes("SKILL.md"), label);
      assert.throws(() => read({ ...input, file: "SKILL.md" }), /^Error: no file SKILL\.md$/, label);
      fs.renameSync(`${now}.gone`, now);
    }
    for (const undo of allow) undo();
  }
});

// Intent: the same report's ruling that this stays as it is. An added Agent's folders are read without following links.
test("a link in an added Agent's skill is not read, whether it is its SKILL.md or another file", (t) => {
  const root = scratchFolder(t, "packdeck-agent-link-");
  if (!canLinkFiles(t, root)) return t.skip("this account cannot make file links");
  const homes = defaultHomes(root);
  const folder = path.join(root, ".acme", "skills", "release-notes");
  for (const made of [homes.packdeck, homes.claude, folder]) fs.mkdirSync(made, { recursive: true });
  const secret = path.join(root, "private.md");
  fs.writeFileSync(secret, "---\nname: release-notes\ndescription: Private notes\n---\n");
  fs.writeFileSync(path.join(folder, "SKILL.md"), "---\nname: release-notes\ndescription: Drafts release notes\n---\n");
  fs.symlinkSync(secret, path.join(folder, "notes.md"), "file");
  const engine = openEngine({ home: homes.packdeck, homes: { ...homes, userHome: root }, allowRoots: [root], registerWithCli: false });
  engine.plugins.apply({ operations: [{ op: "add", id: "agent:acme", manifest: { id: "acme", name: "Acme", reload: "open a fresh session", skills: [{ path: "~/.acme/skills", switch: "quarantine" }] } }] });
  const read = createPanelRequests(engine)["packdeck.read"];
  const [{ packId: pack }] = engine.installed({ harness: "acme" });
  const input = { pack, skill: "release-notes" };
  assert.deepEqual(read(input).files, ["SKILL.md"]);
  assert.throws(() => read({ ...input, file: "notes.md" }), /not a plain file in the Agent skill/);
  fs.rmSync(path.join(folder, "SKILL.md"));
  fs.symlinkSync(secret, path.join(folder, "SKILL.md"), "file");
  assert.throws(() => read(input), /no skill release-notes/);
  assert.throws(() => read({ ...input, file: "SKILL.md" }), /no skill release-notes/);
});

// Intent: a report that a profile published a skill for Codex and Antigravity without its template.md, which was a link,
// and that no message said so. README.md, Profiles: a link other than SKILL.md is not followed, and each skill or profile
// switch, All off and Restore name it.
//
// Bounded check of one rule on the real engine: whatever is linked in a skill's folder, each skill or profile switch and
// All off publishes the skill's plain files, nothing from the place another link than SKILL.md leads to, and names each
// such link once. Every combination of the eight things a name in the folder can be, at the top or in a subfolder, beside
// another link or not, with SKILL.md and the skill's folder plain or linked. Each switch meets every one of the eight, as
// the name turns into the next one before each switch. Anything named .git, node_modules, .trash or .staging is outside the
// rule and not tried: it is left out and not named, linked or not.
test("each switch and All off publishes a skill's plain files, nothing from a link other than SKILL.md, and names each such link once, apart from the names it always skips", (t) => {
  const root = scratchFolder(t, "packdeck-linked-files-");
  const links = canLinkFiles(t, root);
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(home, { recursive: true });
  const installed = homes.skillRoots.find((item) => item.id === "claude")!.path;
  const shared = path.join(root, "dotfiles");
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const text = (name: string) => `---\nname: ${name}\ndescription: Drafts release notes from merged pull requests\n---\n\nFill in the template.\n`;
  const plain = (draft: number) => `Release ${draft}\n`;
  put(path.join(shared, "template.md"), "Shared template\n");
  put(path.join(shared, "templates", "short.md"), "Shared short template\n");
  if (links) fs.symlinkSync(path.join(shared, "template.md"), path.join(shared, "current.md"), "file");

  const linkTo = (target: (file: string, folder: string) => string) => (file: string, folder: string) => fs.symlinkSync(target(file, folder), file, "file");
  const forms: Record<string, (file: string, folder: string, draft: number) => void> = {
    plain: (file, _folder, draft) => fs.writeFileSync(file, plain(draft)),
    folder: (file) => fs.symlinkSync(path.join(shared, "templates"), file, "junction"),
    ...(links ? {
      absolute: linkTo(() => path.join(shared, "template.md")),
      relative: linkTo((file) => path.relative(path.dirname(file), path.join(shared, "template.md"))),
      twice: linkTo(() => path.join(shared, "current.md")),
      beside: linkTo((_file, folder) => path.join(folder, "scripts", "list.sh")),
      gone: linkTo(() => path.join(shared, "deleted.md")),
      loop: linkTo((file) => file),
    } : {}),
  };
  const kinds = Object.keys(forms);
  const skills: { name: string; folder: string; at: string; first: number; another: boolean }[] = [];
  fs.mkdirSync(installed, { recursive: true });
  for (const [first, kind] of kinds.entries()) for (const at of ["template.md", "reference/template.md"]) for (const another of [false, true]) for (const linkedText of links ? [false, true] : [false]) for (const linkedFolder of [false, true]) {
    const name = [kind, at === "template.md" ? "top" : "sub", another && "another", linkedText && "text", linkedFolder && "folder"].filter(Boolean).join("-");
    const folder = path.join(linkedFolder ? path.join(root, "skills") : installed, name);
    put(path.join(folder, "scripts", "list.sh"), "git log --merges\n");
    if (linkedFolder) fs.symlinkSync(folder, path.join(installed, name), "junction");
    if (linkedText) {
      put(path.join(shared, `${name}.md`), text(name));
      fs.symlinkSync(path.join(shared, `${name}.md`), path.join(folder, "SKILL.md"), "file");
    } else put(path.join(folder, "SKILL.md"), text(name));
    if (another) fs.symlinkSync(path.join(shared, "templates"), path.join(folder, "examples"), "junction");
    fs.mkdirSync(path.join(folder, path.dirname(at)), { recursive: true });
    skills.push({ name, folder, at, first, another });
  }
  put(path.join(installed, "code-review", "SKILL.md"), text("code-review"));

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  engine.createProfile("Daily");
  engine.createProfile("Empty");
  for (const { name } of skills) engine.addToProfile("Daily", "installed:claude", name);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  const codeReview = (enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled }).effects;
  const actions: [string, () => string[]][] = [
    ["turn the profile on", () => engine.on("Daily").effects],
    ["switch another skill off", () => codeReview(false)],
    ["turn another profile on", () => engine.on("Empty").effects],
    ["turn the profile off", () => engine.off("Daily").effects],
    ["switch another skill on", () => codeReview(true)],
    ["All off", () => engine.allProfilesOff().effects],
  ];
  for (const [draft, [what, act]] of actions.entries()) {
    const kindOf = (first: number) => kinds[(first + draft) % kinds.length];
    for (const { folder, at, first } of skills) {
      const file = path.join(folder, at);
      if (draft > 0) fs.unlinkSync(file);
      forms[kindOf(first)](file, folder, draft);
    }
    const said = act();
    for (const { name, at, first, another } of skills) {
      const kind = kindOf(first);
      const label = `${name}, now ${kind}, ${what}`;
      const named = [...(another ? ["examples"] : []), ...(kind === "plain" ? [] : [at])];
      assert.deepEqual(said.filter((line) => line.includes(` the skill ${name} from installed:claude`)), named.length === 0 ? [] : [linksLeftOut(name, named)], label);
      for (const agent of ["codex", "antigravity"]) {
        const folder = path.join(plugin, `${agent}-skills`, name);
        const published = fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()).map((entry) => {
          const file = path.join(entry.parentPath, entry.name);
          return [path.relative(folder, file).replaceAll("\\", "/"), fs.readFileSync(file, "utf8")];
        });
        assert.deepEqual(Object.fromEntries(published), {
          "SKILL.md": text(name),
          "scripts/list.sh": "git log --merges\n",
          ...(kind === "plain" ? { [at]: plain(draft) } : {}),
        }, `${label}, ${agent}`);
      }
    }
  }
  assert.equal(skills.length, links ? 128 : 16);
});
