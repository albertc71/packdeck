// Intent: a report that a skill whose SKILL.md cannot be read opened with an empty list of files, so that its other files
// could not be opened. VISION.md, Failures are named, never guessed: "When a file cannot be read or matched to
// Packdeck's record, Packdeck leaves it alone and says so."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { itemPanel, openItem, openPart, setup, skillRow } from "./panel-setup.ts";

const text = (name: string) => `---\nname: ${name}\ndescription: Drafts release notes from merged pull requests\n---\n\nRun the script first.\n`;
const OTHER: Record<string, string> = { "LICENSE": "Free to use\n", "scripts/list.sh": "git log --merges\n" };
// None beside SKILL.md, one listed after it, and one listed before it as well.
const BESIDE = { alone: [], script: ["scripts/list.sh"], both: ["LICENSE", "scripts/list.sh"] };

// Each way makes a SKILL.md that can be read unreadable, and returns how to put it right.
type Break = (file: string, outside: string) => () => void;
const endWithNul = (file: string): (() => void) => {
  const before = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, `${before}\0`);
  return () => fs.writeFileSync(file, before);
};
const WAYS: Record<string, { linked?: true; reason: RegExp; break: Break }> = {
  ...(readsEverything ? {} : {
    denied: { reason: /^(EACCES|EPERM): .*SKILL\.md'$/, break: (file) => denyRead(file) },
    "link to a denied file": { linked: true, reason: /^(EACCES|EPERM): /, break: (_file, outside) => denyRead(outside) },
  }),
  "not text": { reason: /^SKILL\.md is not text$/, break: endWithNul },
  "link to a deleted file": {
    linked: true, reason: /^no file SKILL\.md$/,
    break: (_file, outside) => { fs.renameSync(outside, `${outside}.gone`); return () => fs.renameSync(`${outside}.gone`, outside); },
  },
};

// Bounded check on the real panel and engine: every way above, in an agent's own folder, a pack in the library and an
// added Agent's folder, with each set of other files. No link is tried in the last two, where Packdeck follows none. The
// panel is refreshed as a person refreshes it, since the app does not watch what is inside a skill's folder.
test("whatever keeps a skill's SKILL.md from being read, its panel names it, gives the reason and lists every file, each of which still opens; once it can be read its text shows, and stays if it cannot be read again", async (t) => {
  let root = "", links = false;
  const put = (file: string, content: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };
  const cases: Array<{ name: string; way: string; place: "installed" | "library" | "agent"; beside: string[]; outside: string }> = [];
  const { doc, button, nav, service, requests, refresh, holdSnapshot, tick, until } = await setup(t, undefined, (dir) => {
    root = dir;
    links = canLinkFiles(t, dir);
    for (const [way, { linked }] of Object.entries(WAYS)) for (const place of ["installed", "library", "agent"] as const) for (const beside of Object.values(BESIDE)) {
      if (linked && (!links || place !== "installed")) continue;
      const name = `skill-${cases.length}`;
      const folder = path.join(dir, { installed: "claude-skills", library: "team-pack", agent: "acme-skills" }[place], name);
      const outside = path.join(dir, "dotfiles", `${name}.md`);
      put(linked ? outside : path.join(folder, "SKILL.md"), text(name));
      for (const file of beside) put(path.join(folder, file), OTHER[file]!);
      if (linked) { fs.mkdirSync(folder, { recursive: true }); fs.symlinkSync(outside, path.join(folder, "SKILL.md"), "file"); }
      cases.push({ name, way, place, beside, outside });
    }
    const at = (name: string) => path.join(dir, name);
    return { homes: {
      userHome: dir, packdeck: at("packdeck"), claude: at("claude"), codex: at("codex"), gemini: at("gemini"), grok: at("grok"),
      skillRoots: [{ id: "claude", path: at("claude-skills"), harnesses: ["claude" as const], configHarnesses: [] }],
    } };
  });
  service.plugins.apply({ operations: [{ op: "add", id: "agent:acme", manifest: { id: "acme", name: "Acme", reload: "open a fresh session", skills: [{ path: "~/acme-skills", switch: "quarantine" }] } }] });
  requests["packdeck.add"]({ source: path.join(root, "team-pack"), folders: [] });
  let reads = 0;
  const read = requests["packdeck.read"];
  requests["packdeck.read"] = (input) => { if (input.file === "SKILL.md") reads++; return read(input); };
  await nav("installed");
  await refresh();
  const stored = fs.readdirSync(path.join(root, "packdeck", "library"), { recursive: true, encoding: "utf8" }).map((file) => path.join(root, "packdeck", "library", file));

  const part = (id: string) => itemPanel(doc)!.querySelector(`[data-part="${id}"]`)!;
  const listed = () => [...part("files").querySelectorAll('ul[aria-label="Files"] button')].map((node) => node.textContent);
  const reason = (id: string) => part(id).querySelector('[role="alert"]')?.textContent ?? "";
  const shown = () => part("files").querySelector('[data-testid="raw-text"]')?.textContent;
  // The file whose text or reason stands under the list.
  const named = () => [...part("files").querySelectorAll("code")].filter((node) => !node.closest("dl")).map((node) => node.textContent);
  const press = (file: string) => [...part("files").querySelectorAll<HTMLButtonElement>('ul[aria-label="Files"] button')].find((node) => node.textContent === file)!.click();

  // A second read that leaves the panel as it is draws nothing to wait for. The library is held back until that read has
  // answered, so what the end of the refresh draws holds the answer too.
  const refreshed = async (label: string) => {
    const before = reads, release = holdSnapshot();
    await refresh();
    await until(`${label}: Refresh reads SKILL.md again`, () => reads > before);
    await tick();
    assert.ok(doc.querySelector("#app[aria-busy=true]"), label);
    release();
    await until(`${label}: the refresh ends`, () => doc.querySelector("#app[aria-busy=false]"));
  };
  const heading = (id: string) => part(id).querySelector("h3")!.textContent!;

  for (const { name, way, place, beside, outside } of cases) {
    const label = `${way}, ${place}, beside ${beside.join(" and ") || "nothing"}`;
    const files = ["SKILL.md", ...beside].sort();
    const file = place === "installed" ? path.join(root, "claude-skills", name, "SKILL.md")
      : place === "agent" ? path.join(root, "acme-skills", name, "SKILL.md")
      : stored.find((one) => one.endsWith(path.join(name, "SKILL.md")))!;
    // The reason stands in the panel alone, never above the list as well.
    const quiet = () => assert.equal(doc.querySelector("#messages .error")?.textContent ?? "", "", label);
    const refused = () => {
      assert.match(reason("files"), WAYS[way]!.reason, label);
      assert.match(reason("says"), WAYS[way]!.reason, label);
      assert.deepEqual(named(), ["SKILL.md"], label);
      assert.deepEqual(listed(), files.length > 1 ? files : [], label);
      assert.match(heading("files"), new RegExp(`${files.length} file`), label);
      assert.equal(heading("says"), "What it saysCan't be read", label);
      quiet();
    };
    let repair = WAYS[way]!.break(file, outside);
    try {
      await openItem(doc, [...doc.querySelectorAll("[data-skill-key]")].find((row) => row.getAttribute("data-skill-key")!.endsWith(name))!);
      // Every part is folded here. The row of a skill that is not text, or whose link is dead, does not say so either.
      await until(`${label}: the folded panel says so`, () => heading("says") === "What it saysCan't be read");
      quiet();
      await openPart(doc, "files");
      for (const other of beside) {
        press(other);
        await until(`${label}: ${other} opens`, () => shown() === OTHER[other]);
        assert.deepEqual(named(), [other], label);
        quiet();
      }
      if (beside.length) press("SKILL.md");
      await openPart(doc, "says");
      await until(`${label}: the reason shows`, () => reason("files"));
      refused();
      // A refresh leaves a skill whose link is dead out of the library, so that one is not refreshed while it is broken.
      if (beside.length === 1 && way !== "link to a deleted file") {
        put(path.join(path.dirname(file), "template.md"), "# Release\n");
        files.push("template.md");
        await refreshed(label);
        refused();
      }
    } finally { repair(); }
    await refreshed(label);
    assert.equal(shown(), text(name), label);
    assert.equal(reason("files") + reason("says"), "", label);
    assert.equal(heading("says"), "What it says", label);
    quiet();
    repair = WAYS[way]!.break(file, outside);
    try {
      await refreshed(label);
      assert.equal(shown(), text(name), label);
      assert.deepEqual(listed(), files.length > 1 ? files : [], label);
    } finally { repair(); }
    button("Close panel").click();
  }
  t.diagnostic(`${cases.length} skills opened`);
});

// Intent: the same loss, in the same code, for a skill under review. A person reads its files there before saving any.
test("the files of a skill under review are all listed and open when its SKILL.md is not text", async (t) => {
  const { dir, doc, button, nav, stage, until } = await setup(t);
  const folder = path.join(dir, "shared-pack", "skills", "release-notes");
  fs.mkdirSync(path.join(folder, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), text("release-notes"));
  fs.writeFileSync(path.join(folder, "scripts", "list.sh"), OTHER["scripts/list.sh"]!);
  endWithNul(path.join(folder, "SKILL.md"));
  await nav("library");
  await stage(path.join(dir, "shared-pack"));
  button("Open files").click();
  const sheet = () => doc.querySelector('[data-testid="draft-files"]');
  // How often the window says it, the Add window behind the files included.
  const said = () => doc.body.textContent!.split("skills/release-notes/SKILL.md is not text").length - 1;
  await until("the reason shows", () => sheet()?.querySelector('[role="alert"]')?.textContent === "skills/release-notes/SKILL.md is not text");
  assert.equal(said(), 1);
  const files = [...sheet()!.querySelectorAll<HTMLButtonElement>('[aria-label="Draft files"] button')];
  assert.deepEqual(files.map((node) => [node.textContent, node.getAttribute("aria-pressed")]), [["skills/release-notes/scripts/list.sh", "false"], ["skills/release-notes/SKILL.md", "true"]]);
  files[0]!.click();
  await until("the script opens", () => sheet()!.querySelector("pre")?.textContent === OTHER["scripts/list.sh"]);
  assert.equal(said(), 0);
});
