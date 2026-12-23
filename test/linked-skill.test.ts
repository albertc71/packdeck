// Intent: a report that a profile silently dropped a skill whose SKILL.md is a link: Codex and Antigravity got the skill's
// folder without it, and no message said so. Such a skill must load, or be named as left out. VISION.md: "When a file
// cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Bounded check of one rule on the real engine: whether a skill's SKILL.md is a file or a link to one that exists, after
// every switch and Restore a profile that holds the skill publishes it for each agent that lacks it, with the text its
// SKILL.md leads to now and no hook that text declares, or names it as left out when that text cannot be read. Every
// combination of the five ways to reach a SKILL.md, a plain or linked skill folder, with or without another file, with or
// without a hook, readable or not. A link whose file was deleted is outside the rule and not tried: the scan lists no
// skill there, so a profile meets it as a deleted skill.
test("whether a skill's SKILL.md is a file or a link to one that exists, every switch and Restore publishes its current text without its hooks, or names the skill left out", (t) => {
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
  };
  const skills: { name: string; file: string; target: string; script: boolean; hook: boolean; readable: boolean }[] = [];
  fs.mkdirSync(installed, { recursive: true });
  fs.mkdirSync(dotfiles);
  for (const [way, link] of Object.entries(ways)) {
    if (way !== "plain" && !links) continue;
    for (const linkedFolder of [false, true]) for (const script of [false, true]) for (const hook of [false, true]) for (const readable of readsEverything ? [true] : [true, false]) {
      const name = [way, linkedFolder && "folder", script && "script", hook && "hook", !readable && "locked"].filter(Boolean).join("-");
      const folder = path.join(linkedFolder ? path.join(root, "shared") : installed, name);
      fs.mkdirSync(folder, { recursive: true });
      if (linkedFolder) fs.symlinkSync(folder, path.join(installed, name), process.platform === "win32" ? "junction" : "dir");
      const target = link(folder, name);
      put(target, text(name, 0, hook));
      if (script) put(path.join(folder, "scripts", "list.sh"), "git log --merges\n");
      skills.push({ name, file: path.join(installed, name, "SKILL.md"), target, script, hook, readable });
    }
  }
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
    for (const { name, file, script, hook, readable } of skills) {
      const label = `${name}, ${what}`;
      const lines = said.filter((line) => line.includes(`the skill ${name} from installed:claude`));
      if (!readable) {
        assert.equal(lines.length, 1, label);
        assert.ok(lines[0].startsWith(`Daily: left out the skill ${name} `) && lines[0].includes(`could not read ${file} (`), `${label}: ${lines[0]}`);
      } else if (what !== "restore") {
        // Restore takes every hook out, so it does not name the ones a front matter declares.
        assert.deepEqual(lines, hook ? [`Daily: left out the hooks that the skill ${name} from installed:claude declares in its front matter; they come only with the whole pack`] : [], label);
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
  assert.equal(skills.length, (links ? 5 : 1) * (readsEverything ? 8 : 16));
});

// Intent: a report that a profile published a skill for Codex and Antigravity without its template.md, which was a link,
// and that no message said so. README.md, Profiles: a link other than SKILL.md is not followed, and each skill or profile
// switch and All off names it.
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
      assert.deepEqual(said.filter((line) => line.includes(` the skill ${name} from installed:claude`)), named.length === 0 ? [] : [
        `Daily: left out ${named.join(", ")} of the skill ${name} from installed:claude; ${named.length === 1 ? "it is a link" : "they are links"}, and in a skill's folder Packdeck follows no link but SKILL.md`,
      ], label);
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
