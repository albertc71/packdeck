// Intent: a report that a profile silently dropped a skill whose SKILL.md is a link: Codex and Antigravity got the skill's
// folder without it, and no message said so. Such a skill must load, or be named as left out. VISION.md: "When a file
// cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

// README.md, Profiles: each skill or profile switch and All off names the links it leaves out of a skill's folder.
const linksLeftOut = (name: string, links: string[]) =>
  `Daily: left out ${links.join(", ")} of the skill ${name} from installed:claude; ${links.length === 1 ? "it is a link" : "they are links"}, and in a skill's folder Packdeck follows no link but SKILL.md`;

// Installs a skill in Claude Code's folder for every combination of the nine ways to reach a SKILL.md, a plain or linked
// skill folder, with or without another file, with or without a hook, to be made unreadable or not.
function linkedSkills(t: TestContext) {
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
    for (const linkedFolder of [false, true]) for (const script of [false, true]) for (const hook of [false, true]) for (const readable of readsEverything ? [true] : [true, false]) {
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
  assert.equal(skills.length, (links ? 9 : 1) * (readsEverything ? 8 : 16));
  return { root, homes, links, installed, put, text, skills };
}

// Bounded check of one rule on the real engine: whether a skill's SKILL.md is a file or a link to one that exists, after
// every switch and Restore a profile that holds the skill publishes it for each agent that lacks it, with the text its
// SKILL.md leads to now and no hook that text declares, or names it as left out when that text cannot be read. Every
// combination of the nine ways to reach a SKILL.md, a plain or linked skill folder, with or without another file, with or
// without a hook, readable or not. A link whose file was deleted is outside the rule and not tried: the scan lists no
// skill there, so a profile meets it as a deleted skill.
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
      } else if (what !== "restore") {
        // Restore takes every hook out, so it does not name the ones a front matter declares. README.md has only switches
        // and All off name the links left out.
        assert.deepEqual(lines, [
          ...(hook ? [`Daily: left out the hooks that the skill ${name} from installed:claude declares in its front matter; they come only with the whole pack`] : []),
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

// Intent: a report that the app opened such a skill on another of its files, or on none, instead of its SKILL.md. The app
// opens SKILL.md when the list it asks for names it, so both answers are checked. Bounded check on the same skills, on,
// switched off and on again, each also with the file its link leads to taken away: a switch can move a skill's folder or
// remove the link to it, and then a link that led somewhere leads nowhere.
test("whether a skill's SKILL.md is a file or a link, opening the skill, switched on or off, shows its current text or says why it cannot be read", (t) => {
  const { root, homes, put, text, skills } = linkedSkills(t);
  // Where a relative link out of a linked skill folder would lead if it were followed from the installed folder.
  for (const { name } of skills) put(path.join(homes.claude, "dotfiles", `${name}.md`), "another file");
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
      else assert.throws(() => read({ ...input, file: "SKILL.md" }), (error: NodeJS.ErrnoException) => /^(EACCES|EPERM)$/.test(error.code!) && ["SKILL.md", now].some((shown) => error.message.includes(shown)), label);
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
