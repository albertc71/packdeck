// Intent: after a change set made beside an unavailable Codex folder holding an older Packdeck record (no recorded
// wrote values on Codex toml-key entries), Packdeck's own later write that only fills in those Codex values made Undo
// of the set refuse.
//
// Rule: After a change set made beside an unavailable Codex folder holding an older Packdeck record, Undo goes ahead
// when only Packdeck's own later write filled in those Codex values without changing Codex's config or another tracked
// file (leaving Codex's config untouched and keeping the recorded values), and refuses without changing any file if an
// outside journal edit or a real settings change intervened.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { CODEX_KEY, readHistory } from "../src/plugins.ts";
import { loadProfiles, loadState } from "../src/store.ts";
import { writeJson } from "./agent-commands.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url));

function writeSkillPack(dir: string, skills: string[]): void {
  for (const name of skills) {
    const skillDir = path.join(dir, "skills", name);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: ${name}\ndescription: Helper ${name}.\n---\nUse ${name}.\n`,
    );
  }
}

function codexEntries(state: ReturnType<typeof loadState>) {
  return Object.values(state.files)
    .flatMap(({ entries }) => entries)
    .filter((entry) => CODEX_KEY.test(entry.pointer));
}

function setupOlderCodex(
  t: TestContext,
  opts: { linkedCodex?: boolean; withTakeover?: boolean; markFirstLegacy?: boolean } = {},
) {
  const root = scratchFolder(t, "packdeck-codex-record-undo-");
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const homes = defaultHomes(home);
  if (opts.linkedCodex) {
    const external = path.join(root, "external-codex");
    fs.mkdirSync(external, { recursive: true });
    fs.symlinkSync(external, homes.codex);
  }
  for (const [fixture, folder, file] of [
    ["claude-settings.json", homes.claude, "settings.json"],
    ["codex-config.toml", homes.codex, "config.toml"],
    ["gemini-config.json", homes.gemini, "config.json"],
    ["gemini-skills.json", homes.gemini, "skills.json"],
    ["grok-config.toml", homes.grok, "config.toml"],
  ]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.copyFileSync(path.join(fixtures, "settings", fixture), path.join(folder, file));
  }
  if (opts.withTakeover) {
    const pluginDir = path.join(homes.codex, "plugins/cache/official/pstack/1.0.0");
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.cpSync(path.join(fixtures, "pstack"), pluginDir, { recursive: true });
    const cfgPath = path.join(homes.codex, "config.toml");
    fs.writeFileSync(cfgPath, `${fs.readFileSync(cfgPath, "utf8")}\n[plugins."pstack@official"]\nenabled = true\n`);
  }
  const extra = path.join(home, "extra");
  writeSkillPack(extra, ["extra-one", "extra-two"]);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const extraPack = engine.add(extra);
  const pstackPack = opts.withTakeover ? engine.add(path.join(fixtures, "pstack")) : null;

  engine.createProfile("Daily");
  if (opts.withTakeover) {
    engine.addToProfile("Daily", pstackPack!.id);
    engine.createProfile("Other");
    engine.addToProfile("Other", extraPack.id, "extra-one");
  } else {
    engine.addToProfile("Daily", extraPack.id, "extra-one");
  }

  const first = engine.plugins.apply({
    operations: [
      { op: "switch", id: "profile:Daily", enabled: true },
      ...(opts.withTakeover ? [{ op: "switch", id: "profile:Other", enabled: true }] : []),
    ],
  });

  const stateFile = path.join(homes.packdeck, "state.json");
  const config = path.join(homes.codex, "config.toml");
  const state = loadState(homes.packdeck);
  const keys = codexEntries(state);
  assert.ok(keys.length > 0, "expected Codex toml-key entries");
  const codexKeyCount = keys.length;
  for (const entry of keys) delete entry.wrote;
  const unnamedBytes = `${JSON.stringify(state, null, 2)}\n`;
  fs.writeFileSync(stateFile, unnamedBytes);

  if (opts.markFirstLegacy) {
    const sum = (text: string) => createHash("sha256").update(text).digest("hex");
    const history = readHistory(homes.packdeck);
    const target = history.sets.find((item) => item.id === first.id)!.targets.find((item) => item.journal === true)!;
    const { antigravityCopies, installedCopies, files, ...rest } = state;
    delete target.journalValues;
    Object.assign(target, { after: `f:${sum(unnamedBytes)}`, afterJournal: sum(JSON.stringify({ ...rest, files })) });
    writeJson(path.join(homes.packdeck, "plugin-history.json"), history);
  }

  const namedCount = () => codexEntries(loadState(homes.packdeck)).filter((entry) => entry.wrote !== undefined).length;
  assert.equal(namedCount(), 0);
  return { root, home, homes, engine, extraPack, pstackPack, first, stateFile, config, codexKeyCount, namedCount };
}

function makeUnavailable(t: TestContext, root: string, codexDir: string, mode: "closed" | "emptied" | "missing-link"): () => void {
  let done = false;
  const once = (fn: () => void) => {
    const restore = () => {
      if (done) return;
      done = true;
      fn();
    };
    t.after(restore);
    return restore;
  };
  if (mode === "closed") return once(denyRead(codexDir));
  if (mode === "emptied") {
    const aside = path.join(root, "codex-aside");
    fs.mkdirSync(aside, { recursive: true });
    for (const name of fs.readdirSync(codexDir)) fs.renameSync(path.join(codexDir, name), path.join(aside, name));
    return once(() => {
      if (!fs.existsSync(aside)) return;
      for (const name of fs.readdirSync(aside)) fs.renameSync(path.join(aside, name), path.join(codexDir, name));
      fs.rmSync(aside, { recursive: true, force: true });
    });
  }
  const target = fs.readlinkSync(codexDir);
  const aside = `${target}-away`;
  fs.renameSync(target, aside);
  return once(() => {
    if (fs.existsSync(aside) && !fs.existsSync(target)) fs.renameSync(aside, target);
  });
}

test("bounded check: Undo goes ahead when only Packdeck's own update filled in an older Codex record", (t) => {
  type PositiveCase = {
    name: string;
    unavail: "closed" | "emptied" | "missing-link";
    update: "dedupe" | "on-daily" | "single-skill" | "grok-dedupe";
    chain?: "non-settings" | "later-set-undone" | "unwind-first" | "close-again-on-undo";
    linkedCodex?: boolean;
    withTakeover?: boolean;
    verifyRestoreHandEdit?: boolean;
  };
  const cases: PositiveCase[] = [
    { name: "closed + dedupe --fix + Restore hand-edit check", unavail: "closed", update: "dedupe", verifyRestoreHandEdit: true },
    { name: "emptied + dedupe --fix", unavail: "emptied", update: "dedupe" },
    { name: "missing linked + dedupe --fix", unavail: "missing-link", update: "dedupe", linkedCodex: true },
    { name: "closed + engine.on(Daily)", unavail: "closed", update: "on-daily" },
    { name: "closed + setSingleSkillSwitch(true)", unavail: "closed", update: "single-skill" },
    { name: "closed + setGrokDedupeMode(smart-omission)", unavail: "closed", update: "grok-dedupe" },
    { name: "closed + non-settings follow-up set + dedupe --fix", unavail: "closed", update: "dedupe", chain: "non-settings" },
    { name: "closed + dedupe --fix + later set undone", unavail: "closed", update: "dedupe", chain: "later-set-undone" },
    { name: "closed + dedupe --fix + unwind into earlier legacy set", unavail: "closed", update: "dedupe", chain: "unwind-first" },
    { name: "closed + dedupe --fix + close again before Undo", unavail: "closed", update: "dedupe", chain: "close-again-on-undo" },
    { name: "closed + Codex takeover record (direct home)", unavail: "closed", update: "dedupe", withTakeover: true, verifyRestoreHandEdit: true },
    { name: "closed + Codex takeover record (symlinked Codex home)", unavail: "closed", update: "dedupe", linkedCodex: true, withTakeover: true },
  ];

  let ran = 0;
  for (const item of cases) {
    if (item.unavail === "closed" && readsEverything) continue;
    ran++;
    const ctx = setupOlderCodex(t, {
      linkedCodex: item.linkedCodex,
      withTakeover: item.withTakeover,
      markFirstLegacy: item.chain === "unwind-first",
    });
    const configBefore = fs.readFileSync(ctx.config, "utf8");
    const targetProfile = item.withTakeover ? "Other" : "Daily";
    const restoreCodex = makeUnavailable(t, ctx.root, ctx.homes.codex, item.unavail);
    let set;
    let nonSettings;
    try {
      set = ctx.engine.plugins.apply({
        operations: [{ op: "add-member", profile: `profile:${targetProfile}`, pack: `pack:${ctx.extraPack.id}`, skill: "extra-two" }],
      });
      if (item.chain === "non-settings") {
        nonSettings = ctx.engine.plugins.apply({ operations: [{ op: "switch", id: "view:studio", enabled: false }] });
      }
    } finally {
      restoreCodex();
    }
    assert.equal(ctx.namedCount(), 0, `${item.name}: older record kept unnamed while unavailable`);

    if (item.update === "dedupe") ctx.engine.dedupe({ fix: true });
    else if (item.update === "on-daily") ctx.engine.on("Daily");
    else if (item.update === "single-skill") ctx.engine.setSingleSkillSwitch(true);
    else ctx.engine.setGrokDedupeMode("smart-omission");

    assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore, `${item.name}: Packdeck update left config.toml unchanged`);
    assert.equal(ctx.namedCount(), ctx.codexKeyCount, `${item.name}: Packdeck update filled in all Codex wrote values`);

    if (item.chain === "later-set-undone") {
      const later = ctx.engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: false }] });
      ctx.engine.plugins.undo(later.id);
      assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore, `${item.name}: later set undo kept config.toml`);
    }
    if (nonSettings) ctx.engine.plugins.undo(nonSettings.id);

    const reopenSecond = item.chain === "close-again-on-undo" ? makeUnavailable(t, ctx.root, ctx.homes.codex, "closed") : () => {};
    try {
      ctx.engine.plugins.undo(set.id);
    } finally {
      reopenSecond();
    }

    assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore, `${item.name}: Undo left config.toml untouched`);
    assert.equal(
      loadProfiles(ctx.homes.packdeck).find((profile) => profile.name === targetProfile)!.members.length,
      1,
      `${item.name}: profile reverted to 1 member`,
    );
    assert.equal(ctx.namedCount(), ctx.codexKeyCount, `${item.name}: Undo kept recorded Codex wrote values in state.json`);

    if (item.chain === "unwind-first") {
      ctx.engine.plugins.undo(ctx.first.id);
      assert.equal(loadProfiles(ctx.homes.packdeck).find((profile) => profile.name === "Daily")!.on, false, `${item.name}: earlier legacy set also undid cleanly`);
      assert.equal(codexEntries(loadState(ctx.homes.packdeck)).length, 0, `${item.name}: earlier legacy set cleared Codex journal`);
    }
    if (item.verifyRestoreHandEdit) {
      const section = item.withTakeover
        ? '[plugins."pstack@official"]\nenabled = true'
        : '[plugins."pd-daily@packdeck"]\nenabled = true';
      const edited = section.replace("enabled = true", "enabled = false");
      assert.ok(configBefore.includes(section), `${item.name}: expected section in config.toml`);
      fs.writeFileSync(ctx.config, configBefore.replace(section, edited));
      ctx.engine.restore();
      assert.ok(fs.readFileSync(ctx.config, "utf8").includes(edited), `${item.name}: Restore kept hand-edited Codex key`);
    }
  }
  assert.ok(ran >= 2, "at least emptied and missing-link cases always run");
  if (!readsEverything) assert.equal(ran, cases.length);
});

test("bounded check: Undo still refuses when an outside journal edit or a real settings change intervened", (t) => {
  type AdverseCase = {
    name: string;
    setKind: "edit-daily" | "daily-off" | "new-profile-on" | "drop-takeover";
    withTakeover?: boolean;
    intervene: (ctx: ReturnType<typeof setupOlderCodex>) => void;
  };
  const cases: AdverseCase[] = [
    {
      name: "outside edit adds wrote directly without Packdeck update",
      setKind: "edit-daily",
      intervene: (ctx) => {
        const state = loadState(ctx.homes.packdeck);
        codexEntries(state)[0].wrote = '"local"';
        fs.writeFileSync(ctx.stateFile, `${JSON.stringify(state, null, 2)}\n`);
      },
    },
    {
      name: "outside edit adds partial wrote before dedupe --fix",
      setKind: "edit-daily",
      intervene: (ctx) => {
        const state = loadState(ctx.homes.packdeck);
        codexEntries(state)[0].wrote = '"local"';
        fs.writeFileSync(ctx.stateFile, `${JSON.stringify(state, null, 2)}\n`);
        ctx.engine.dedupe({ fix: true });
      },
    },
    {
      name: "outside edit mutates takeovers before dedupe --fix",
      setKind: "edit-daily",
      intervene: (ctx) => {
        const state = loadState(ctx.homes.packdeck);
        state.takeovers.push({ agent: "codex", pluginId: "outside@official", packId: "outside" });
        fs.writeFileSync(ctx.stateFile, `${JSON.stringify(state, null, 2)}\n`);
        ctx.engine.dedupe({ fix: true });
      },
    },
    {
      name: "outside edit changes wrote after dedupe --fix",
      setKind: "edit-daily",
      intervene: (ctx) => {
        ctx.engine.dedupe({ fix: true });
        const state = loadState(ctx.homes.packdeck);
        codexEntries(state)[0].wrote = '"edited"';
        fs.writeFileSync(ctx.stateFile, `${JSON.stringify(state, null, 2)}\n`);
      },
    },
    {
      name: "outside edit removes wrote after dedupe --fix",
      setKind: "edit-daily",
      intervene: (ctx) => {
        ctx.engine.dedupe({ fix: true });
        const state = loadState(ctx.homes.packdeck);
        delete codexEntries(state)[0].wrote;
        fs.writeFileSync(ctx.stateFile, `${JSON.stringify(state, null, 2)}\n`);
      },
    },
    {
      name: "dedupe --fix actually updates config.toml (Daily off)",
      setKind: "daily-off",
      intervene: (ctx) => {
        const before = fs.readFileSync(ctx.config, "utf8");
        ctx.engine.dedupe({ fix: true });
        assert.notEqual(fs.readFileSync(ctx.config, "utf8"), before, "dedupe --fix should have modified config.toml");
      },
    },
    {
      name: "dedupe --fix adds a new profile entry to config.toml and state.json",
      setKind: "new-profile-on",
      intervene: (ctx) => {
        const before = fs.readFileSync(ctx.config, "utf8");
        ctx.engine.dedupe({ fix: true });
        assert.notEqual(fs.readFileSync(ctx.config, "utf8"), before, "dedupe --fix should have added Other to config.toml");
      },
    },
    {
      name: "dedupe --fix drops an unverified takeover entry from state.json",
      setKind: "drop-takeover",
      withTakeover: true,
      intervene: (ctx) => {
        ctx.engine.dedupe({ fix: true });
      },
    },
  ];

  const unavailMode = readsEverything ? "emptied" : "closed";
  for (const item of cases) {
    const ctx = setupOlderCodex(t, { withTakeover: item.withTakeover });
    if (item.setKind === "new-profile-on") {
      ctx.engine.createProfile("Second");
      ctx.engine.addToProfile("Second", ctx.extraPack.id, "extra-two");
    }
    const restoreCodex = makeUnavailable(t, ctx.root, ctx.homes.codex, unavailMode);
    let set;
    try {
      set = ctx.engine.plugins.apply({
        operations: [
          item.setKind === "daily-off"
            ? { op: "switch", id: "profile:Daily", enabled: false }
            : item.setKind === "new-profile-on"
              ? { op: "switch", id: "profile:Second", enabled: true }
              : item.setKind === "drop-takeover"
                ? { op: "remove-member", profile: "profile:Daily", pack: `pack:${ctx.pstackPack!.id}` }
                : { op: "add-member", profile: "profile:Daily", pack: `pack:${ctx.extraPack.id}`, skill: "extra-two" },
        ],
      });
    } finally {
      restoreCodex();
    }

    item.intervene(ctx);
    const stateBefore = fs.readFileSync(ctx.stateFile, "utf8");
    const configBefore = fs.readFileSync(ctx.config, "utf8");
    const profilesBefore = fs.readFileSync(path.join(ctx.homes.packdeck, "profiles.json"), "utf8");
    assert.throws(() => ctx.engine.plugins.undo(set.id), /state\.json changed after this set/, item.name);
    assert.equal(fs.readFileSync(ctx.stateFile, "utf8"), stateBefore, `${item.name}: state.json unchanged`);
    assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore, `${item.name}: config.toml unchanged`);
    assert.equal(fs.readFileSync(path.join(ctx.homes.packdeck, "profiles.json"), "utf8"), profilesBefore, `${item.name}: profiles.json unchanged`);
  }
});

test("rebind walks past an unchanged state.json set to an earlier closed-Codex set without blessing an intervening edit", { skip: readsEverything }, (t) => {
  for (const interveningEdit of [false, true]) {
    const ctx = setupOlderCodex(t);
    // Give Other a user-owned Grok folder so adding a skill to Other leaves state.json unchanged during commit.
    ctx.engine.createProfile("Other");
    ctx.engine.addToProfile("Other", ctx.extraPack.id, "extra-one");
    fs.mkdirSync(path.join(ctx.homes.grok, "plugins/pd-other"), { recursive: true });
    fs.writeFileSync(path.join(ctx.homes.grok, "plugins/pd-other/mine.txt"), "user-owned\n");
    ctx.engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Other", enabled: true }] });
    // Strip wrote so Codex holds an older record before both closed-Codex sets s0 (changed state.json) and s1 (unchanged).
    const state = loadState(ctx.homes.packdeck);
    for (const entry of codexEntries(state)) delete entry.wrote;
    fs.writeFileSync(ctx.stateFile, `${JSON.stringify(state, null, 2)}\n`);

    let s0;
    {
      const restoreCodex = makeUnavailable(t, ctx.root, ctx.homes.codex, "closed");
      try {
        s0 = ctx.engine.plugins.apply({
          operations: [{ op: "add-member", profile: "profile:Daily", pack: `pack:${ctx.extraPack.id}`, skill: "extra-two" }],
        });
      } finally {
        restoreCodex();
      }
    }
    const s0Target = readHistory(ctx.homes.packdeck).sets.find((item) => item.id === s0.id)!.targets.find((item) => item.journal === true)!;
    assert.notEqual(s0Target.before, s0Target.after, "s0 changed state.json");
    assert.equal(s0Target.journalValues, true, "s0 carries journalValues");

    if (interveningEdit) {
      const edited = loadState(ctx.homes.packdeck);
      codexEntries(edited)[0].before = '"intervening"';
      fs.writeFileSync(ctx.stateFile, `${JSON.stringify(edited, null, 2)}\n`);
    }

    let s1;
    {
      const restoreCodex = makeUnavailable(t, ctx.root, ctx.homes.codex, "closed");
      try {
        s1 = ctx.engine.plugins.apply({
          operations: [{ op: "add-member", profile: "profile:Other", pack: `pack:${ctx.extraPack.id}`, skill: "extra-two" }],
        });
      } finally {
        restoreCodex();
      }
    }
    const s1Target = readHistory(ctx.homes.packdeck).sets.find((item) => item.id === s1.id)!.targets.find((item) => item.journal === true)!;
    assert.equal(s1Target.before, s1Target.after, "s1 left state.json unchanged during commit");

    ctx.engine.dedupe({ fix: true });
    ctx.engine.plugins.undo(s1.id);
    if (interveningEdit) {
      assert.throws(() => ctx.engine.plugins.undo(s0.id), /state\.json changed after this set/);
    } else {
      ctx.engine.plugins.undo(s0.id);
      assert.equal(loadProfiles(ctx.homes.packdeck).find((profile) => profile.name === "Daily")!.members.length, 1);
    }
  }
});

