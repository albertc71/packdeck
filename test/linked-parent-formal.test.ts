import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { switchOffWays } from "./switch-off-ways.ts";

// Intent: a report that with one skill inside a linked folder, such as a link in ~/.cursor/skills to a shared folder of
// skills, Turn off all skills, pack off and Disable stopped at that skill and left every other one on, while the Skills
// list showed a switch for it. They must switch off every skill they can and name the one they leave on, and the list must
// show that one as locked. README.md: Packdeck refuses to move a skill inside a linked folder.

const link = (target: string, at: string) => {
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
};
const skill = (folder: string, description: string) => {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${path.basename(folder)}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
};
// Everything below a folder: each folder, each link with where it leads, and each file with its text.
const tree = (root: string, at = ""): string[] => fs.readdirSync(path.join(root, at), { withFileTypes: true }).flatMap((entry) => {
  const rel = path.join(at, entry.name), full = path.join(root, rel);
  if (entry.isSymbolicLink()) return [`${rel} -> ${fs.readlinkSync(full)}`];
  return entry.isDirectory() ? [rel, ...tree(root, rel)] : [`${rel}: ${fs.readFileSync(full, "utf8")}`];
});

// What lint is. With a link in it to another skill, that one is listed too, inside lint.
const kinds = ["a plain folder", "itself a link", "a plain folder with a link to another skill"] as const;
// The folders on the way to ~/.cursor/skills/team/tools/lint that can be links. None and each alone are tried with every
// kind of lint, with and without Grok; a second link changes only which one is named, so each two are tried once.
const onTheWay = [".cursor", ".cursor/skills", ".cursor/skills/team", ".cursor/skills/team/tools"];
const layouts = [
  ...[[], ...onTheWay.map((folder) => [folder])].flatMap((linked) => kinds.flatMap((kind) => [false, true].map((grok) => ({ linked, kind, grok })))),
  ...onTheWay.flatMap((folder, index) => onTheWay.slice(index + 1).map((other) => ({ linked: [folder, other], kind: kinds[0], grok: false }))),
];

test("whichever folders on the way to a skill are links, each way of switching off takes every skill it can, leaves and names those inside a linked folder, and the list shows exactly those as locked for it", (t) => {
  let tried = 0;
  for (const { linked, kind, grok } of layouts) {
    const home = scratchFolder(t, "packdeck-linked-parent-"), at = (rel: string) => path.join(home, rel);
    const homes = defaultHomes(home);
    linked.forEach((folder, index) => link(at(`shared/${index}`), at(folder)));
    for (const folder of [homes.packdeck, homes.cursor!, ...(grok ? [homes.grok] : [])]) fs.mkdirSync(folder, { recursive: true });
    const skills = ".cursor/skills", lint = "team/tools/lint";
    if (kind === "itself a link") { skill(at("team-library/lint"), "Runs the linter alone"); link(at("team-library/lint"), at(`${skills}/${lint}`)); }
    else skill(at(`${skills}/${lint}`), "Runs the linter alone");
    if (kind === "a plain folder with a link to another skill") { skill(at("team-library/typecheck"), "Checks the types alone"); link(at("team-library/typecheck"), at(`${skills}/${lint}/typecheck`)); }
    skill(at(`${skills}/release-notes`), "Drafts release notes from merged pull requests");
    skill(at("team-library/house-style"), "Applies the team's writing style"); link(at("team-library/house-style"), at(`${skills}/house-style`));
    const listed = ["house-style", "release-notes", lint, ...(kind === "a plain folder with a link to another skill" ? [`${lint}/typecheck`] : [])];

    // Why each skill stays, worked out from the links made above. Of the links on its way, the first below the skills
    // folder is named, or else the nearest one from there up.
    const reasons = new Map(listed.flatMap((rel) => {
      const within = linked.filter((folder) => `${skills}/${rel}`.startsWith(`${folder}/`));
      const named = within.find((folder) => folder.length > skills.length) ?? within.at(-1);
      return named ? [[rel, `${path.basename(rel)} is inside a linked folder (${at(path.normalize(named))}), so Packdeck leaves it in place`]] : [];
    }));
    const linksOnly = kind === "a plain folder with a link to another skill" && !reasons.has(lint) ? `lint links to another skill (${lint}/typecheck), so Packdeck leaves its folder in place` : undefined;
    const kept = new Map([...reasons, ...(linksOnly ? [[lint, linksOnly] as const] : [])]);

    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [homes.userHome!], registerWithCli: false });
    engine.scan();
    const setup = `links: ${linked.join(" and ") || "none"}; lint is ${kind}${grok ? "; Grok found" : ""}`;
    const cursorState = (rel: string) => engine.installed().find((item) => item.relativePath === rel)?.states.find((state) => state.harness === "cursor");
    const files = () => tree(home).filter((line) => !/^\.(packdeck|grok)\b/.test(line));
    const states = () => engine.installed().map((item) => [item.relativePath, item.states.map((state) => `${state.harness} ${state.status}`)]);
    const before = { files: files(), states: states() };
    assert.deepEqual(engine.installed().map((item) => item.relativePath).sort(), [...listed].sort(), setup);
    for (const rel of listed) {
      const state = cursorState(rel)!;
      assert.deepEqual([state.status, state.canToggle, kept.has(rel) ? state.detail : undefined, Boolean(state.offAnyway)], ["on", !kept.has(rel), kept.get(rel), rel === lint && Boolean(linksOnly)], `${rel} in the list, ${setup}`);
    }

    const attempt = (way: string, asked: string[], anyway: boolean, switchOff: () => { effects: string[] }) => {
      const label = `${way}${anyway ? " anyway" : ""} for ${asked.join(", ")}; ${setup}`;
      const stays = asked.filter((rel) => reasons.has(rel) || (!anyway && kept.has(rel)));
      // Grok reads this folder too and has a setting for skills, so a switch that is for it as well goes through there.
      const forGrok = grok && !/one agent|--harness$/.test(way);
      let refused = "", said: string[] = [];
      try { said = switchOff().effects; } catch (error) { refused = (error as Error).message; }
      const namesAgent = way === "the skill's switch" || way === "skill off" || way === "skill off --harness all";
      const prefix = (rel: string) => namesAgent ? `${path.basename(rel)} was not switched for ${agentName("cursor")}: ` : "";
      if (asked.length === 1 && stays.length && !forGrok) assert.ok(refused.startsWith(`${prefix(asked[0])}${kept.get(asked[0])!}`), `${label} is refused with the reason: ${refused}`);
      else assert.equal(refused, "", label);
      // By path without an agent, Packdeck writes only the settings of the agents that have one.
      const settingsOnly = way === "a switch by path" && grok;
      for (const rel of listed) {
        const off = asked.includes(rel) && !stays.includes(rel) && !settingsOnly;
        // The skill inside lint goes away with lint's own folder.
        const gone = off || (rel === `${lint}/typecheck` && asked.includes(lint) && !stays.includes(lint) && !settingsOnly);
        assert.equal(fs.existsSync(at(`${skills}/${rel}/SKILL.md`)), !gone, `${rel} by ${label}`);
        if (stays.includes(rel) && !refused && !settingsOnly) assert.ok(said.includes(`${prefix(rel)}${kept.get(rel)}.`), `${label} names ${rel}: ${said.join(" ")}`);
      }
      if (!refused) engine.toggleInstalledMany({ items: asked.map((relativePath) => ({ packId: "installed:cursor", relativePath, harness: "all" })), enabled: true });
      assert.deepEqual({ files: files(), states: states() }, before, `put back after ${label}`);
      tried += 1;
    };
    const { alone, together } = switchOffWays(engine, "installed:cursor", "cursor");
    for (const [rel, anyway] of [[lint, false], [lint, true], ["house-style", false]] as const) for (const [way, switchOff] of Object.entries(alone)) attempt(way, [rel], anyway, () => switchOff(rel, anyway));
    for (const [way, switchOff] of Object.entries(together)) attempt(way, listed, false, () => switchOff(listed));
  }
  assert.equal(tried, ((1 + 4) * 3 * 2 + 6) * (3 * 6 + 4));
});
