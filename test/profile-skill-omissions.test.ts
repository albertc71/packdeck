// A pack's active count excludes skills left out of its profiles' copies. The first same-name skill wins per agent
// (docs/plugin-parts.md); an enabled switch and another source with the same name are not evidence of publication.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { packSwitchState, profileActivity, skillSwitchText } from "../desktop/src/panel/hub-shared.ts";
import { restore, writeProfilePlugins } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";
import type { Pack, Profile, Skill } from "../desktop/src/panel/model.ts";
import { chooseMenu, closePanel, fixtures, openItem, openPart, openProfile, setup } from "./panel-setup.ts";

test("bounded: each enabled skill counts once if any on profile supplies it, with omissions attributed to the exact source", () => {
  const skills = ["tdd", "grill-with-docs"].map((name) => ({ name, packId: "matt", directory: path.join(fixtures, "matt", "skills", name) }));
  const pack: Pack = { id: "matt", author: "matt", source: path.join(fixtures, "matt"), skills };
  const cases = ["not held", "left out", "partial", "supplied"] as const;
  const other = { ...skills[0], packId: "installed:claude", directory: path.join(fixtures, "claude", "skills", "tdd") };
  const omission = (skill: Skill & { directory: string }, all: boolean) => ({ ...skill, reason: "same-name" as const, missing: all ? ["claude", "codex"] : ["codex"], all });
  const profiles = (name: string) => [false, true].flatMap((on) => cases.flatMap((first) => cases.map((second) => {
    const pair = [first, second];
    const profile: Profile = {
      name, on,
      members: [{ packId: other.packId }, ...skills.flatMap((skill, i) => pair[i] === "not held" ? [] : [{ packId: pack.id, skillName: skill.name }])],
      leftOut: [omission(other, true), ...skills.flatMap((skill, i) => pair[i] === "partial" || pair[i] === "left out" ? [omission(skill, pair[i] === "left out")] : [])],
    };
    return { profile, pair };
  })));
  const daily = profiles("Daily"), review = profiles("Review");
  for (const a of daily) for (const b of review) for (let switches = 0; switches < 4; switches++) {
    const enabled = (_pack: string, name: string) => Boolean(switches & (name === "tdd" ? 1 : 2));
    const both = [a.profile, b.profile];
    const expected = skills.map((_, i) => [a, b].some(({ profile, pair }) => profile.on && (pair[i] === "partial" || pair[i] === "supplied")));
    const state = packSwitchState(pack, [], enabled, both);
    const context = JSON.stringify({ a: a.pair, b: b.pair, on: both.map((p) => p.on), switches });
    assert.equal(state.activeCount, skills.filter((skill, i) => enabled(pack.id, skill.name) && expected[i]).length, context);
    for (const [i, skill] of skills.entries()) {
      const activity = profileActivity(both, skill);
      const held = [a, b].filter(({ profile, pair }) => profile.on && pair[i] !== "not held");
      const missing = !held.length || held.some(({ pair }) => pair[i] === "supplied") ? [] : expected[i] ? ["codex"] : ["claude", "codex"];
      assert.equal(activity.activeInProfile, expected[i], context);
      assert.deepEqual(activity.missingFor ?? [], missing, context);
      const isOn = enabled(pack.id, skill.name);
      const label = skillSwitchText({ ...activity, isOn, canToggle: true, states: [] });
      const included = !held.length ? "In library" : !expected[i] ? "Left out" : missing.length ? "Partly active" : "Active in profile";
      assert.equal(label, isOn ? included : "Excluded", context);
      assert.deepEqual(activity.omissions?.map((row) => row.profile) ?? [], held.filter(({ pair }) => pair[i] !== "supplied").map(({ profile }) => profile.name), context);
    }
  }
});

test("Library and profile rows keep the last switch's omissions after a repair, and show only the agents that got each copy", async (t) => {
  const { service, doc, dir, nav, refresh, tick, until } = await setup(t, undefined, (root) => {
    const claude = path.join(root, "claude");
    const skills = path.join(claude, "skills");
    fs.cpSync(path.join(fixtures, "pstack", "skills", "blast-radius"), path.join(skills, "blast-radius"), { recursive: true });
    return { homes: { packdeck: path.join(root, "packdeck"), claude, codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"),
      skillRoots: [{ id: "claude", path: skills, harnesses: ["claude", "grok"], configHarnesses: ["claude", "grok"] }] } };
  });
  service.scan();
  service.createProfile("Daily");
  service.addToProfile("Daily", "installed:claude");
  service.addToProfile("Daily", "matt");
  const installed = path.join(dir, "claude", "skills", "tdd");
  fs.mkdirSync(installed);
  fs.writeFileSync(path.join(installed, "SKILL.md"), "---\nname: tdd\ndescription: The team's testing guide\n---\n\nRun the focused tests first.\n");
  service.scan();
  const file = path.join(dir, "packdeck", "library", "matt", "files", "skills", "grill-with-docs", "SKILL.md");
  const original = fs.readFileSync(file);
  fs.unlinkSync(file);
  service.on("Daily");
  fs.writeFileSync(file, original);
  nav("skills");
  await until("the library opens", () => doc.querySelector('[data-focus-key="library-view"]'));
  await refresh();
  await until("the profile arrives", () => doc.querySelector('#app[aria-busy=false]'));
  await chooseMenu(doc, "View", "Group by agent or pack");
  const heading = () => doc.querySelector<HTMLElement>('[data-pack-heading="matt"]')?.parentElement;
  await until("the pack heading is listed", heading);
  assert.match(heading()!.textContent!, /1 active · 2\/2 in library · 1 left out/);
  const row = (name: string) => doc.querySelector<HTMLElement>(`[data-skill-key="matt:skills/${name}"]`);
  await until("the pack rows appear", () => row("tdd") && row("grill-with-docs"));
  assert.match(row("grill-with-docs")!.textContent!, /Left out of Daily’s copy/);
  assert.match(row("tdd")!.textContent!, /Left out of Daily’s copy for Codex and Antigravity/);
  assert.equal(row("tdd")!.querySelector('[role="img"]')?.getAttribute("aria-label"), "Claude, Grok Build terminal");
  const panel = await openItem(doc, row("grill-with-docs"));
  assert.match(panel.querySelector('[data-testid="skill-state"]')!.textContent!, /Left out of Daily’s copy.*couldn’t read SKILL\.md/i);
  await closePanel(doc);
  await openProfile(doc, "Daily");
  const member = (name: string) => doc.querySelector(`[data-focus-key="profile-reader:Daily:matt:${name}"]`)!.closest("li")!;
  assert.match(member("grill-with-docs").textContent!, /Left out.*couldn’t read SKILL.md.*next skill or profile switch/i);
  assert.ok(!member("grill-with-docs").querySelector('[role="img"]'));
  assert.equal(member("tdd").querySelector('[role="img"]')?.getAttribute("aria-label"), "Claude Code, Grok Build terminal");
  assert.match(member("tdd").textContent!, /Left out for Codex and Antigravity.*rename/i);
  nav("skills");
  await until("the tdd row returns", () => row("tdd"));
  const tddPanel = await openItem(doc, row("tdd"));
  await openPart(doc, "agents");
  const codexLine = tddPanel.querySelector<HTMLElement>('[data-agent-line="codex"]')!;
  assert.match(codexLine.textContent!, /Left out of Daily’s copy for Codex and Antigravity/);
  assert.doesNotMatch(codexLine.textContent!, /\bOn ·/);
  const codexSwitch = codexLine.querySelector<HTMLButtonElement>('[data-focus-key="agent-switch:codex"]')!;
  assert.equal(codexSwitch.getAttribute("aria-checked"), "true", "omitted agent switch stays checked so pressing turns it off");
  codexSwitch.click();
  await until("pressing an omitted agent switch turns tdd off for Codex", () =>
    tddPanel.querySelector('[data-agent-line="codex"] [data-focus-key="agent-switch:codex"]')?.getAttribute("aria-checked") === "false",
  );
  tddPanel.querySelector<HTMLButtonElement>('[data-agent-line="codex"] [data-focus-key="agent-switch:codex"]')!.click();
  await until("pressing again turns tdd back on for Codex", () =>
    tddPanel.querySelector('[data-agent-line="codex"] [data-focus-key="agent-switch:codex"]')?.getAttribute("aria-checked") === "true",
  );
  // When a second active profile supplies the skill for Codex, Codex shows On beside the omission note.
  service.createProfile("Backup");
  service.addToProfile("Backup", "matt", "tdd");
  service.on("Backup");
  await refresh();
  await until("Backup profile supplies tdd for Codex", () =>
    (tddPanel.querySelector('[data-agent-line="codex"]')?.textContent ?? "").includes("On · Left out of Daily’s copy"),
  );
  assert.equal(tddPanel.querySelector('[data-agent-line="codex"] [data-focus-key="agent-switch:codex"]')?.getAttribute("aria-checked"), "true");
  service.off("Backup");
  await refresh();
  await until("Backup off restores Daily-only omission", () =>
    !(tddPanel.querySelector('[data-agent-line="codex"]')?.textContent ?? "").includes("On · Left out"),
  );
  await closePanel(doc);
  service.off("Daily");
  service.on("Daily");
  nav("skills");
  await tick();
  await refresh();
  await until("the repair refresh finishes", () => doc.querySelector('#app[aria-busy=false]'));
  await openProfile(doc, "Daily");
  assert.ok(member("grill-with-docs").querySelector('[role="img"]'));
  assert.doesNotMatch(member("grill-with-docs").textContent!, /Left out/);
});

// A rewrite that leaves a skill out must not bring back the false active count, even when only the record changes.
for (const rewrite of ["upgrading an older record", "Restore cleanup", "rewriting with damaged switches"]) {
  test(`an omitted skill stays out of the active count after ${rewrite}`, (t) => {
    const root = scratchFolder(t, "packdeck-omissions-");
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.claude, { recursive: true });
    const options = { home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false };
    const engine = openEngine(options);
    const source = path.join(root, "matt");
    fs.cpSync(path.join(fixtures, "matt"), source, { recursive: true });
    engine.add(source);
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "matt");
    const library = path.join(homes.packdeck, "library", "matt", "files", "skills");
    const published = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily", "skills");
    fs.unlinkSync(path.join(library, "grill-with-docs", "SKILL.md"));
    engine.on("Daily");
    if (rewrite === "upgrading an older record") {
      const file = path.join(homes.packdeck, "generated", "published", "pd-daily.json");
      const record = JSON.parse(fs.readFileSync(file, "utf8"));
      delete record.leftOut;
      fs.writeFileSync(file, JSON.stringify(record));
      engine.on("Daily");
    } else {
      fs.appendFileSync(path.join(library, "tdd", "SKILL.md"), "\nRun the whole suite before committing.\n");
      if (rewrite === "Restore cleanup") {
        // Observe the actual cleanup before the engine switches profiles off, a step a later failure can prevent.
        restore(homes.packdeck, () => options);
      } else {
        fs.writeFileSync(path.join(homes.packdeck, "switches.json"), "{}");
        writeProfilePlugins(homes.packdeck, [], undefined, undefined, undefined, homes);
      }
      assert.match(fs.readFileSync(path.join(published, "tdd", "SKILL.md"), "utf8"), /Run the whole suite before committing/);
    }
    assert.equal(fs.existsSync(path.join(published, "grill-with-docs", "SKILL.md")), false);
    const snapshot = createPanelRequests(engine)["packdeck.snapshot"]();
    const count = packSwitchState(snapshot.packs.find((pack) => pack.id === "matt")!, [], () => true, snapshot.profiles);
    assert.equal(count.activeCount, 1);
    assert.equal(count.leftOut, 1);
  });
}
