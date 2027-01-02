// Intent: after a change set made beside an unavailable Codex folder holding an older Packdeck record (missing wrote
// values on Codex toml-key entries, and in released records also missing book.agent or backup on a created config.toml),
// Packdeck's own later write that only fills in those Codex record fields made Undo of the set refuse.
//
// Rule: After a change set made beside an unavailable Codex folder holding an older Packdeck record, Undo goes ahead
// when only Packdeck's own later write filled in those Codex record fields without writing Codex's config.toml or
// changing another tracked file or journal record (leaving Codex's config untouched and keeping the recorded wrote
// values), and refuses without changing any file if an outside journal edit or a real settings/journal change intervened.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { readHistory } from "../src/plugins.ts";
import { loadProfiles, loadState } from "../src/store.ts";
import { writeJson } from "./agent-commands.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url));

const BASE_CODEX_POINTERS = [
  "toml-key:[marketplaces.packdeck]/source_type",
  "toml-key:[marketplaces.packdeck]/source",
  'toml-key:[plugins."pd-daily@packdeck"]/enabled',
] as const;

const TAKEOVER_CODEX_POINTERS = [
  "toml-key:[marketplaces.packdeck]/source_type",
  "toml-key:[marketplaces.packdeck]/source",
  'toml-key:[plugins."pd-daily@packdeck"]/enabled',
  'toml-key:[plugins."pd-other@packdeck"]/enabled',
  'toml-key:[plugins."pstack@official"]/enabled',
  'toml-key:[plugins."pstack@pstack-claude"]/enabled',
] as const;

type RecordShape = "no-wrote" | "released-no-agent" | "created-once";
type UnavailMode = "closed" | "emptied" | "missing-link";
type UpdatePath = "dedupe" | "on-daily" | "single-skill" | "grok-dedupe";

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

function codexBook(state: ReturnType<typeof loadState>, configPath: string) {
  const realDir = fs.existsSync(path.dirname(configPath)) ? fs.realpathSync(path.dirname(configPath)) : path.dirname(configPath);
  const expected = path.join(realDir, path.basename(configPath));
  const book = Object.values(state.files).find((item) => item.path === expected);
  assert.ok(book, `expected Codex journal book for ${expected}`);
  return book;
}

function codexEntriesByPointers(state: ReturnType<typeof loadState>, configPath: string, pointers: readonly string[]) {
  const book = codexBook(state, configPath);
  return pointers.map((pointer) => {
    const found = book.entries.find((entry) => entry.pointer === pointer);
    assert.ok(found, `expected Codex journal entry ${pointer}`);
    return found;
  });
}

function setupOlderCodex(
  t: TestContext,
  opts: {
    linkedCodex?: boolean;
    withTakeover?: boolean;
    markFirstLegacy?: boolean;
    recordShape?: RecordShape;
  } = {},
) {
  const recordShape = opts.recordShape ?? "no-wrote";
  const pointers: readonly string[] = opts.withTakeover ? TAKEOVER_CODEX_POINTERS : BASE_CODEX_POINTERS;
  const root = scratchFolder(t, "packdeck-codex-record-undo-");
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const homes = defaultHomes(home);
  if (opts.linkedCodex) {
    const external = path.join(root, "external-codex");
    fs.mkdirSync(external, { recursive: true });
    fs.symlinkSync(external, homes.codex);
  }
  const seedFiles: Array<[string, string, string]> = [
    ["claude-settings.json", homes.claude, "settings.json"],
    ["gemini-config.json", homes.gemini, "config.json"],
    ["gemini-skills.json", homes.gemini, "skills.json"],
    ["grok-config.toml", homes.grok, "config.toml"],
  ];
  if (recordShape !== "created-once") {
    seedFiles.push(["codex-config.toml", homes.codex, "config.toml"]);
  } else {
    fs.mkdirSync(homes.codex, { recursive: true });
  }
  for (const [fixture, folder, file] of seedFiles) {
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
  const book = codexBook(state, config);
  const actualTomlKeys = book.entries.filter((entry) => entry.pointer.startsWith("toml-key:")).map((entry) => entry.pointer).sort();
  assert.deepEqual(actualTomlKeys, [...pointers].sort(), "expected exact Codex toml-key pointers");

  const keys = codexEntriesByPointers(state, config, pointers);
  for (const entry of keys) delete entry.wrote;
  if (recordShape === "released-no-agent") {
    delete book.agent;
    delete state.agentHomes;
  } else if (recordShape === "created-once") {
    assert.equal(book.created, true, "created-once setup should create config.toml");
    assert.equal(book.backup, null, "created-once setup should have null backup before second write");
    delete book.agent;
  }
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

  const namedCount = () => codexEntriesByPointers(loadState(homes.packdeck), config, pointers).filter((entry) => entry.wrote !== undefined).length;
  assert.equal(namedCount(), 0);
  return { root, home, homes, engine, extraPack, pstackPack, first, stateFile, config, pointers, namedCount };
}

function makeUnavailable(t: TestContext, root: string, codexDir: string, mode: UnavailMode): () => void {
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

test("bounded check: Undo goes ahead across all 3 unavailable modes x 3 older record shapes x 4 Packdeck update paths", (t) => {
  const unavailModes: readonly UnavailMode[] = ["closed", "emptied", "missing-link"];
  const recordShapes: readonly RecordShape[] = ["no-wrote", "released-no-agent", "created-once"];
  const updatePaths: readonly UpdatePath[] = ["dedupe", "on-daily", "single-skill", "grok-dedupe"];

  let ran = 0;
  for (const unavail of unavailModes) {
    if (unavail === "closed" && readsEverything) continue;
    for (const recordShape of recordShapes) {
      for (const update of updatePaths) {
        ran++;
        const label = `${unavail}/${recordShape}/${update}`;
        const ctx = setupOlderCodex(t, { linkedCodex: unavail === "missing-link", recordShape });
        const configBefore = fs.readFileSync(ctx.config, "utf8");

        const restoreCodex = makeUnavailable(t, ctx.root, ctx.homes.codex, unavail);
        let set;
        try {
          set = ctx.engine.plugins.apply({
            operations: [{ op: "add-member", profile: "profile:Daily", pack: `pack:${ctx.extraPack.id}`, skill: "extra-two" }],
          });
        } finally {
          restoreCodex();
        }
        assert.equal(ctx.namedCount(), 0, `${label}: older record kept unnamed while unavailable`);
        const bookAfterSet = codexBook(loadState(ctx.homes.packdeck), ctx.config);
        if (recordShape !== "no-wrote") assert.equal(bookAfterSet.agent, undefined, `${label}: agent stays absent while unavailable`);
        if (recordShape === "created-once") assert.equal(bookAfterSet.backup, null, `${label}: backup stays null while unavailable`);

        if (update === "dedupe") ctx.engine.dedupe({ fix: true });
        else if (update === "on-daily") ctx.engine.on("Daily");
        else if (update === "single-skill") ctx.engine.setSingleSkillSwitch(true);
        else ctx.engine.setGrokDedupeMode("smart-omission");

        assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore, `${label}: Packdeck update left config.toml unchanged`);
        assert.equal(ctx.namedCount(), ctx.pointers.length, `${label}: Packdeck update filled in all expected Codex wrote values`);
        const bookAfterUpdate = codexBook(loadState(ctx.homes.packdeck), ctx.config);
        assert.equal(bookAfterUpdate.agent, "codex", `${label}: Packdeck update filled in book.agent`);
        if (recordShape === "created-once") {
          assert.equal(bookAfterUpdate.backup, null, `${label}: second write keeps null backup on created config.toml`);
          const codexBackup = path.join(ctx.homes.packdeck, "backups", `config.toml.${createHash("sha256").update(bookAfterUpdate.path).digest("hex")}`);
          assert.equal(fs.existsSync(codexBackup), false, `${label}: second write creates no backup file for created config.toml`);
        }

        ctx.engine.plugins.undo(set.id);
        assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore, `${label}: Undo left config.toml untouched`);
        assert.equal(
          loadProfiles(ctx.homes.packdeck).find((profile) => profile.name === "Daily")!.members.length,
          1,
          `${label}: profile reverted to 1 member`,
        );
        assert.equal(ctx.namedCount(), ctx.pointers.length, `${label}: Undo kept recorded Codex wrote values in state.json`);
      }
    }
  }
  assert.equal(ran, readsEverything ? 24 : 36, "exhaustive Cartesian product count");
});

test("examples: chains, takeovers, other-agent rewrite, and Restore hand-edit protection after a Codex record update", (t) => {
  const unavailMode: UnavailMode = readsEverything ? "emptied" : "closed";

  // 1. Non-settings follow-up set before dedupe --fix
  {
    const ctx = setupOlderCodex(t);
    const configBefore = fs.readFileSync(ctx.config, "utf8");
    const restoreCodex = makeUnavailable(t, ctx.root, ctx.homes.codex, unavailMode);
    let set;
    let nonSettings;
    try {
      set = ctx.engine.plugins.apply({
        operations: [{ op: "add-member", profile: "profile:Daily", pack: `pack:${ctx.extraPack.id}`, skill: "extra-two" }],
      });
      nonSettings = ctx.engine.plugins.apply({ operations: [{ op: "switch", id: "view:studio", enabled: false }] });
    } finally {
      restoreCodex();
    }
    ctx.engine.dedupe({ fix: true });
    ctx.engine.plugins.undo(nonSettings.id);
    ctx.engine.plugins.undo(set.id);
    assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore);
    assert.equal(ctx.namedCount(), ctx.pointers.length);
  }

  // 2. Later set applied and undone after dedupe --fix
  {
    const ctx = setupOlderCodex(t);
    const configBefore = fs.readFileSync(ctx.config, "utf8");
    const restoreCodex = makeUnavailable(t, ctx.root, ctx.homes.codex, unavailMode);
    let set;
    try {
      set = ctx.engine.plugins.apply({
        operations: [{ op: "add-member", profile: "profile:Daily", pack: `pack:${ctx.extraPack.id}`, skill: "extra-two" }],
      });
    } finally {
      restoreCodex();
    }
    ctx.engine.dedupe({ fix: true });
    const later = ctx.engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: false }] });
    ctx.engine.plugins.undo(later.id);
    ctx.engine.plugins.undo(set.id);
    assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore);
    assert.equal(ctx.namedCount(), ctx.pointers.length);
  }

  // 3. Unwind through to an earlier legacy set across all 3 older record shapes
  for (const recordShape of ["no-wrote", "released-no-agent", "created-once"] as const) {
    const ctx = setupOlderCodex(t, { recordShape, markFirstLegacy: true });
    const configBefore = fs.readFileSync(ctx.config, "utf8");
    const restoreCodex = makeUnavailable(t, ctx.root, ctx.homes.codex, unavailMode);
    let set;
    try {
      set = ctx.engine.plugins.apply({
        operations: [{ op: "add-member", profile: "profile:Daily", pack: `pack:${ctx.extraPack.id}`, skill: "extra-two" }],
      });
    } finally {
      restoreCodex();
    }
    ctx.engine.dedupe({ fix: true });
    ctx.engine.plugins.undo(set.id);
    assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore, `${recordShape}: first Undo leaves config.toml`);
    ctx.engine.plugins.undo(ctx.first.id);
    assert.equal(loadProfiles(ctx.homes.packdeck).find((profile) => profile.name === "Daily")!.on, false, `${recordShape}: earlier legacy set undid`);
    if (recordShape === "created-once") {
      assert.equal(fs.existsSync(ctx.config), false, "created-once: undoing initial set removes created config.toml");
    }
  }

  // 4. Re-closing Codex before Undo
  if (!readsEverything) {
    const ctx = setupOlderCodex(t);
    const configBefore = fs.readFileSync(ctx.config, "utf8");
    const restore1 = makeUnavailable(t, ctx.root, ctx.homes.codex, "closed");
    let set;
    try {
      set = ctx.engine.plugins.apply({
        operations: [{ op: "add-member", profile: "profile:Daily", pack: `pack:${ctx.extraPack.id}`, skill: "extra-two" }],
      });
    } finally {
      restore1();
    }
    ctx.engine.dedupe({ fix: true });
    const restore2 = makeUnavailable(t, ctx.root, ctx.homes.codex, "closed");
    try {
      ctx.engine.plugins.undo(set.id);
    } finally {
      restore2();
    }
    assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore);
    assert.equal(ctx.namedCount(), ctx.pointers.length);
  }

  // 5. Codex takeover on direct and symlinked Codex home + Restore hand-edit protection
  for (const linkedCodex of [false, true]) {
    const ctx = setupOlderCodex(t, { linkedCodex, withTakeover: true });
    const configBefore = fs.readFileSync(ctx.config, "utf8");
    const restoreCodex = makeUnavailable(t, ctx.root, ctx.homes.codex, unavailMode);
    let set;
    try {
      set = ctx.engine.plugins.apply({
        operations: [{ op: "add-member", profile: "profile:Other", pack: `pack:${ctx.extraPack.id}`, skill: "extra-two" }],
      });
    } finally {
      restoreCodex();
    }
    ctx.engine.dedupe({ fix: true });
    ctx.engine.plugins.undo(set.id);
    assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore, `takeover linked=${linkedCodex}: config.toml untouched`);
    assert.equal(ctx.namedCount(), ctx.pointers.length, `takeover linked=${linkedCodex}: all Codex wrote kept`);
    if (!linkedCodex) {
      const section = '[plugins."pstack@official"]\nenabled = true';
      const edited = '[plugins."pstack@official"]\nenabled = false';
      assert.ok(configBefore.includes(section));
      fs.writeFileSync(ctx.config, configBefore.replace(section, edited));
      ctx.engine.restore();
      assert.ok(fs.readFileSync(ctx.config, "utf8").includes(edited), "Restore kept hand-edited takeover key after Undo");
    }
  }

  // 6. Restore hand-edit survival on existing and created-once records, plus clean removal of unedited created config.toml
  for (const [recordShape, handEdit] of [
    ["no-wrote", true],
    ["created-once", true],
    ["created-once", false],
  ] as const) {
    const ctx = setupOlderCodex(t, { recordShape });
    const configBefore = fs.readFileSync(ctx.config, "utf8");
    const restoreCodex = makeUnavailable(t, ctx.root, ctx.homes.codex, unavailMode);
    let set;
    try {
      set = ctx.engine.plugins.apply({
        operations: [{ op: "add-member", profile: "profile:Daily", pack: `pack:${ctx.extraPack.id}`, skill: "extra-two" }],
      });
    } finally {
      restoreCodex();
    }
    ctx.engine.dedupe({ fix: true });
    ctx.engine.plugins.undo(set.id);
    if (handEdit) {
      const section = '[plugins."pd-daily@packdeck"]\nenabled = true';
      const edited = '[plugins."pd-daily@packdeck"]\nenabled = false';
      assert.ok(configBefore.includes(section));
      fs.writeFileSync(ctx.config, configBefore.replace(section, edited));
      ctx.engine.restore();
      assert.ok(fs.readFileSync(ctx.config, "utf8").includes(edited), `${recordShape}: Restore kept hand-edited Codex key`);
    } else {
      ctx.engine.restore();
      assert.equal(fs.existsSync(ctx.config), false, "created-once: unedited created config.toml removed on Restore");
    }
  }

  // 7. Rewriting another agent's settings (Claude settings.json) while backfilling Codex still lets Undo go ahead
  {
    const ctx = setupOlderCodex(t, { recordShape: "released-no-agent" });
    const configBefore = fs.readFileSync(ctx.config, "utf8");
    const claudeSettings = path.join(ctx.homes.claude, "settings.json");
    const restoreCodex = makeUnavailable(t, ctx.root, ctx.homes.codex, unavailMode);
    let set;
    try {
      set = ctx.engine.plugins.apply({
        operations: [{ op: "add-member", profile: "profile:Daily", pack: `pack:${ctx.extraPack.id}`, skill: "extra-two" }],
      });
    } finally {
      restoreCodex();
    }
    const claudeAfterSet = fs.readFileSync(claudeSettings, "utf8");
    const parsed = JSON.parse(claudeAfterSet) as { enabledPlugins: Record<string, boolean> };
    assert.equal(parsed.enabledPlugins["pd-daily@packdeck"], true, "expected pd-daily in Claude settings.json");
    delete parsed.enabledPlugins["pd-daily@packdeck"];
    fs.writeFileSync(claudeSettings, `${JSON.stringify(parsed, null, 2)}\n`);

    ctx.engine.on("Daily");
    const claudeAfterOn = fs.readFileSync(claudeSettings, "utf8");
    assert.deepEqual(JSON.parse(claudeAfterOn), JSON.parse(claudeAfterSet), "engine.on(Daily) restored Claude settings.json");
    assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore, "engine.on(Daily) left Codex config.toml untouched");

    ctx.engine.plugins.undo(set.id);
    assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore, "Undo left Codex config.toml untouched");
    assert.equal(fs.readFileSync(claudeSettings, "utf8"), claudeAfterOn, "Undo left Claude settings.json intact");
    assert.equal(loadProfiles(ctx.homes.packdeck).find((profile) => profile.name === "Daily")!.members.length, 1);
    assert.equal(ctx.namedCount(), ctx.pointers.length);
  }
});

test("examples: Undo still refuses when an outside journal edit or a real settings change intervened", (t) => {
  type AdverseCase = {
    name: string;
    setKind: "edit-daily" | "daily-off" | "new-profile-on" | "drop-takeover";
    recordShape?: RecordShape;
    withTakeover?: boolean;
    expectedError?: RegExp;
    intervene: (ctx: ReturnType<typeof setupOlderCodex>) => void;
  };
  const cases: AdverseCase[] = [
    {
      name: "outside edit adds wrote directly without Packdeck update",
      setKind: "edit-daily",
      intervene: (ctx) => {
        const state = loadState(ctx.homes.packdeck);
        codexEntriesByPointers(state, ctx.config, ctx.pointers)[0].wrote = '"local"';
        fs.writeFileSync(ctx.stateFile, `${JSON.stringify(state, null, 2)}\n`);
      },
    },
    {
      name: "outside edit adds partial wrote before dedupe --fix",
      setKind: "edit-daily",
      intervene: (ctx) => {
        const state = loadState(ctx.homes.packdeck);
        codexEntriesByPointers(state, ctx.config, ctx.pointers)[0].wrote = '"local"';
        fs.writeFileSync(ctx.stateFile, `${JSON.stringify(state, null, 2)}\n`);
        ctx.engine.dedupe({ fix: true });
      },
    },
    {
      name: "outside edit adds agent on a released Codex record without Packdeck update",
      setKind: "edit-daily",
      recordShape: "released-no-agent",
      intervene: (ctx) => {
        const state = loadState(ctx.homes.packdeck);
        codexBook(state, ctx.config).agent = "codex";
        fs.writeFileSync(ctx.stateFile, `${JSON.stringify(state, null, 2)}\n`);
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
        codexEntriesByPointers(state, ctx.config, ctx.pointers)[0].wrote = '"edited"';
        fs.writeFileSync(ctx.stateFile, `${JSON.stringify(state, null, 2)}\n`);
      },
    },
    {
      name: "outside edit removes wrote after dedupe --fix",
      setKind: "edit-daily",
      intervene: (ctx) => {
        ctx.engine.dedupe({ fix: true });
        const state = loadState(ctx.homes.packdeck);
        delete codexEntriesByPointers(state, ctx.config, ctx.pointers)[0].wrote;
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
        assert.notEqual(fs.readFileSync(ctx.config, "utf8"), before, "dedupe --fix should have added Second to config.toml");
      },
    },
    {
      name: "dedupe --fix rewrites hand-edited config.toml while filling in wrote",
      setKind: "edit-daily",
      intervene: (ctx) => {
        const before = fs.readFileSync(ctx.config, "utf8");
        const edited = before.replace('[plugins."pd-daily@packdeck"]\nenabled = true', '[plugins."pd-daily@packdeck"]\nenabled = false');
        assert.notEqual(edited, before, "expected pd-daily enabled = true in config.toml");
        fs.writeFileSync(ctx.config, edited);
        ctx.engine.dedupe({ fix: true });
        assert.equal(fs.readFileSync(ctx.config, "utf8"), before, "dedupe --fix should have rewritten config.toml");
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
    {
      name: "hand edit to Claude settings.json changed during set still refuses even after engine.on(Daily) backfills Codex",
      setKind: "new-profile-on",
      expectedError: /settings\.json changed after this set|state\.json changed after this set/,
      intervene: (ctx) => {
        const claudeSettings = path.join(ctx.homes.claude, "settings.json");
        const parsed = JSON.parse(fs.readFileSync(claudeSettings, "utf8")) as { enabledPlugins: Record<string, boolean>; handEdited?: boolean };
        parsed.handEdited = true;
        fs.writeFileSync(claudeSettings, `${JSON.stringify(parsed, null, 2)}\n`);
        ctx.engine.on("Daily");
      },
    },
  ];

  const unavailMode: UnavailMode = readsEverything ? "emptied" : "closed";
  for (const item of cases) {
    const ctx = setupOlderCodex(t, { withTakeover: item.withTakeover, recordShape: item.recordShape });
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
    assert.throws(() => ctx.engine.plugins.undo(set.id), item.expectedError ?? /state\.json changed after this set/, item.name);
    assert.equal(fs.readFileSync(ctx.stateFile, "utf8"), stateBefore, `${item.name}: state.json unchanged`);
    assert.equal(fs.readFileSync(ctx.config, "utf8"), configBefore, `${item.name}: config.toml unchanged`);
    assert.equal(fs.readFileSync(path.join(ctx.homes.packdeck, "profiles.json"), "utf8"), profilesBefore, `${item.name}: profiles.json unchanged`);
  }
});

test("rebind walks past an unchanged state.json set to an earlier closed-Codex set without blessing an intervening edit", { skip: readsEverything }, (t) => {
  const pointers = [...BASE_CODEX_POINTERS, 'toml-key:[plugins."pd-other@packdeck"]/enabled'] as const;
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
    for (const entry of codexEntriesByPointers(state, ctx.config, pointers)) delete entry.wrote;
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
      codexEntriesByPointers(edited, ctx.config, pointers)[0].before = '"intervening"';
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
