import assert from "node:assert/strict";
import test from "node:test";
import { clashChoice, homeNeeds, impactSwitches, undoSwitches, type ProfileSwitch } from "../desktop/src/panel/home-model.ts";
import type { HealthNeed, HealthRow } from "../desktop/src/panel/health-needs.ts";
import type { Clash, HealthReport, Member, Pack, PartItem, Profile, Reload } from "../desktop/src/panel/model.ts";
import type { StagedSet } from "../desktop/src/panel/staged-sets.tsx";
import { needsPreview, switchClashes } from "../src/profile-preview-rule.ts";

// Bounded checks of the rules the approved plan for a calmer app gives Home: first, changed and risky switches still
// open the preview, Undo is the opposite switch, and what needs the person shows once with a count in the sidebar.

const subsets = <T>(items: T[]): T[][] => items.reduce<T[][]>((all, item) => [...all, ...all.map((some) => [...some, item])], [[]]);

test("bounded check: a first, changed, clashing or code-running switch opens the preview, and a known skills-only one does not", () => {
  const members: Member[] = [
    { packId: "matt", skillName: "tdd" },
    { packId: "whole" },
    { packId: "guard", kind: "hook", memberId: "h" },
    { packId: "guard", kind: "mcp", memberId: "m" },
    { packId: "guard", kind: "agent", memberId: "a" },
    { packId: "guard", kind: "command", memberId: "c" },
  ];
  const part: PartItem = { id: "p", kind: "hook", packId: "whole", status: "allowed" };
  let cases = 0;
  for (const some of subsets(members)) for (const confirmed of [false, true]) for (const clash of [false, true]) for (const wholeRunsCode of [false, true])
    for (const singleSkillSwitch of [undefined, "on", "off"] as const) for (const partsError of ["", "could not read"]) for (const exclusive of [false, true]) {
      cases++;
      const risky = [
        !confirmed && "first or changed",
        clash && !exclusive && "clashes with a profile that stays on",
        some.includes(members[2]) && "hook",
        some.includes(members[3]) && "tool server",
        some.includes(members[1]) && wholeRunsCode && "whole pack with code",
        singleSkillSwitch === "on" && "one-skill switches are on",
        partsError && "parts unread",
      ].filter(Boolean);
      const needs = needsPreview({
        profile: { name: "Work", on: false, members: some }, confirmed, singleSkillSwitch, partsUnknown: Boolean(partsError), exclusive,
        clashes: clash ? [{ name: "tdd", profiles: ["Work", "Play"] }] : [], parts: wholeRunsCode ? [part] : [],
      });
      assert.equal(needs, risky.length > 0, `members=${some.map((item) => item.kind ?? item.skillName ?? "whole pack")} reasons=${risky}`);
    }
  assert.equal(cases, 64 * 2 * 2 * 2 * 3 * 2 * 2);
});

const apply = (profiles: Profile[], switches: ProfileSwitch[]) =>
  profiles.map((profile) => ({ ...profile, on: switches.findLast((item) => item.name === profile.name)?.enabled ?? profile.on }));

test("bounded check: Undo puts every profile back as it was, and undoing the Undo repeats the switch", () => {
  const names = ["Daily", "Review", "Work", "Play"];
  let cases = 0;
  for (const on of subsets(names)) for (const name of names) for (const enabled of [false, true]) for (const exclusive of enabled ? [false, true] : [false]) {
    cases++;
    const before: Profile[] = names.map((item) => ({ name: item, on: on.includes(item), members: [] }));
    const switches = impactSwitches({ name, enabled, exclusive }, before);
    const after = apply(before, switches);
    assert.deepEqual(after.filter((item) => item.on).map((item) => item.name),
      names.filter((item) => (item === name ? enabled : !exclusive && on.includes(item))));
    const back = undoSwitches(switches, before);
    assert.equal(back.length, names.filter((_, at) => before[at].on !== after[at].on).length, "Undo moves only what the switch moved");
    if (!back.length) continue;
    const undo = impactSwitches({ ...back[0], back }, after);
    assert.ok(undo.findLastIndex((item) => !item.enabled) < undo.length - undo.filter((item) => item.enabled).length, "profiles going off go first");
    assert.deepEqual(apply(after, undo), before);
    assert.deepEqual(apply(before, undoSwitches(undo, after)), after);
  }
  assert.equal(cases, 16 * 4 * 3);
});

test("bounded check: each thing that needs the person is in exactly one row, and nothing else is", () => {
  const clashes: Clash[] = [
    { name: "tdd", profiles: ["Daily", "Work"] },
    { name: "TDD", profiles: ["Work", "Play"] },
    { name: "tdd", profiles: ["Daily", "Play"], kind: "command" },
  ];
  const parts: PartItem[] = [
    { id: "1", kind: "hook", packId: "guard", status: "needs-yes" },
    { id: "1", kind: "hook", packId: "guard", status: "needs-yes" },
    { id: "2", kind: "server", packId: "guard", status: "changed" },
    { id: "3", kind: "server", root: "/someone/else", name: "docs", status: "needs-yes" },
    { id: "4", kind: "hook", packId: "guard", status: "allowed" },
    { id: "5", kind: "hook", packId: "other", status: "refused" },
  ];
  const steps: Reload[] = [{ agent: "Claude Code", step: "Run /reload-plugins" }];
  let cases = 0;
  for (const someClashes of subsets(clashes)) for (const someParts of subsets(parts)) for (const reload of [[], steps]) for (const reloadShown of [false, true]) {
    cases++;
    const needs = homeNeeds({ clashes: someClashes, parts: someParts, dedupe: undefined, reload, reloadShown, packTitle: () => undefined });
    assert.equal(new Set(needs.map((need) => need.id)).size, needs.length, "no row is shown twice");
    const clashRows = needs.flatMap((need) => (need.kind === "clash" ? [need.clash] : []));
    for (const clash of someClashes) {
      const rows = clashRows.filter((row) => row.kind === clash.kind && row.name.toLowerCase() === clash.name.toLowerCase());
      assert.equal(rows.length, 1);
      assert.ok(clash.profiles.every((name) => rows[0].profiles.filter((other) => other === name).length === 1));
    }
    const waiting = [...new Set(someParts.filter((part) => ["1", "2", "3"].includes(part.id!)).map((part) => part.id!))].sort();
    assert.deepEqual(needs.flatMap((need) => (need.kind === "approval" ? need.parts.map((part) => part.id!) : [])).sort(), waiting);
    assert.equal(needs.filter((need) => need.kind === "reload").length, reload.length && !reloadShown ? 1 : 0);
    assert.equal(needs.length, new Set(someClashes.map((clash) => clash.kind ?? "skill")).size + Number(waiting.some((id) => id !== "3")) + Number(waiting.includes("3")) + Number(reload.length > 0 && !reloadShown));
  }
  assert.equal(cases, 8 * 64 * 4);
});

// Intent: the approved plan for health problems on Home. "Each row says the problem, the agent and one next step; the rest
// folds into one row", and tool servers and warnings stay visible. The review of that change asked that skills an agent
// cannot see wait for the first profile, since the first screen shows and settles the same. The closed-folder journey
// also requires that reopening a folder never moves its old notice into the count while the next check is pending.
test("bounded check: each health problem is in exactly one row, and a credential, an unread file or anything Home listed before is never folded", () => {
  const missed = (harness: HealthReport["skippedFolders"][number]["harness"], display: string, folder: string, skills: string[]) =>
    ({ harness, display, rootId: folder, folder, skills, skillCount: skills.length, readBy: ["Claude Code"] });
  const folders = [
    missed("codex", "Codex", "~/.claude/skills", ["docs", "tdd"]), missed("codex", "Codex", "~/.pi/agent/skills", ["TDD"]),
    missed("pi", "Pi", "~/.claude/skills", ["docs", "tdd"]), missed("copilot", "GitHub Copilot CLI", "~/.pi/agent/skills", ["TDD"]),
  ];
  const cut = (harness: HealthReport["clippedDescriptions"][number]["harness"], display: string, skill: string) => ({ harness, display, skill, source: "", chars: 1799, capChars: 1536, effect: "" });
  const descriptions = [cut("claude", "Claude Code", "docs"), cut("claude", "Claude Code", "tdd"), cut("codex", "Codex", "docs")];
  const secret = (server: string, field: string, project?: string) => ({ kind: "secret" as const, severity: "warning" as const, message: "", harnesses: ["claude"], file: "~/.claude.json", server, field, ...(project ? { project } : {}) });
  const secrets = [secret("github", "env.PASSWORD"), secret("github", "env.TOKEN"), secret("github", "env.TOKEN", "/work/api")];
  const unread = [{ file: "~/.codex/config.toml", path: "/home/me/.codex/config.toml" }, { file: "~/.cursor/mcp.json", path: "/home/me/.cursor/mcp.json" }];
  const before = { clashes: [{ name: "tdd", profiles: ["Daily", "Work"] }], parts: [{ id: "1", kind: "hook", packId: "guard", status: "needs-yes" }] as PartItem[], reload: [{ agent: "Claude Code", step: "Run /reload-plugins" }] };
  const none = { clashes: [], parts: [], reload: [] };
  const text = (items: unknown[]) => items.map((item) => JSON.stringify(item)).sort();
  let cases = 0;
  for (const skippedFolders of subsets(folders)) for (const clippedDescriptions of subsets(descriptions)) for (const findings of subsets(secrets)) for (const files of subsets(unread))
    for (const namedAtRead of [[], ["/home/me/.cursor"]]) for (const named of [[], ["/home/me/.codex"]]) for (const already of [none, before]) for (const noProfile of [false, true]) {
    cases++;
    const report: HealthReport = { readOnly: true, scanned: { mcpServers: 0, skills: 0, linkFolders: 0 }, summary: { error: 0, warning: 0, info: 0 }, findings, skippedFolders, clippedDescriptions, unread: files };
    const shared = { ...already, dedupe: undefined, packTitle: () => undefined };
    const listed = homeNeeds(shared);
    const needs = homeNeeds({ ...shared, health: { report, error: "", namedAtRead }, named, noProfile });
    assert.deepEqual(needs.slice(0, listed.length), listed, "what Home listed before stays first and in the open");
    const added = needs.slice(listed.length) as HealthNeed[];
    const open = added.filter((need): need is HealthRow => need.kind !== "smaller"), folds = added.flatMap((need) => (need.kind === "smaller" ? [need.rows] : []));
    const rows = [...open, ...folds.flat()];
    assert.equal(new Set([...listed, ...added, ...folds.flat()].map((need) => need.id)).size, listed.length + added.length + folds.flat().length, "no row is shown twice");

    assert.deepEqual(text(rows.flatMap((need) => (need.kind === "unseen" ? need.folders : []))), text(noProfile ? [] : skippedFolders));
    assert.deepEqual(text(rows.flatMap((need) => (need.kind === "clipped" ? need.skills : []))), text(clippedDescriptions));
    assert.deepEqual(text(open.flatMap((need) => (need.kind === "secret" ? need.servers.flatMap(({ server, project, fields }) => fields.map((field) => ({ server, field, project }))) : []))),
      text(findings.map(({ server, field, project }) => ({ server, field, project }))));
    const visible = files.filter(({ file }) => !(named.length && file.startsWith("~/.codex/")) && !(namedAtRead.length && file.startsWith("~/.cursor/")));
    assert.deepEqual(open.flatMap((need) => (need.kind === "unread" ? need.files : [])), visible.map(({ file }) => file));

    // One row an agent and problem: the first of each kind in the open, and the fold only when it hides two or more.
    const further = Math.max(0, new Set(noProfile ? [] : skippedFolders.map((item) => item.harness)).size - 1) + Math.max(0, new Set(clippedDescriptions.map((item) => item.harness)).size - 1);
    assert.deepEqual(folds.map((fold) => fold.length), further > 1 ? [further] : []);
    assert.ok(folds.flat().every((need) => need.kind === "unseen" || need.kind === "clipped"));
  }
  assert.equal(cases, 16 * 8 * 8 * 4 * 2 * 2 * 2 * 2);
});

// The ask for agents' proposals on Home: several waiting sets share one row with a count, a lone one is named, and the
// row goes when every set is decided. Sets that cannot be read are said, never passed over.
test("bounded check: Needs you holds one row for staged sets exactly while one waits, naming a lone one and counting several, or says they could not be read", () => {
  const kinds = [undefined, "applied", "undone", "unconfirmed"].flatMap((decision) => [false, true].map((titled) => ({ decision, titled })));
  let lists: typeof kinds[] = [[]], cases = 0;
  for (let size = 0; size <= 5; size++, lists = lists.flatMap((list) => kinds.map((kind) => [...list, kind]))) for (const list of lists) {
    cases++;
    const staged = list.map(({ decision, titled }, at) => ({ id: `id-${at}`, name: `set-${at}.json`, set: { ...(titled ? { title: `Set ${at}` } : {}), operations: [] }, decision }) as unknown as StagedSet);
    const waiting = list.flatMap(({ decision, titled }, at) => (decision ? [] : [titled ? `Set ${at}` : `set-${at}.json`]));
    const needs = homeNeeds({ clashes: [], parts: [], dedupe: undefined, reload: [], packTitle: () => undefined, staged });
    assert.deepEqual(needs.map((need) => need.title),
      waiting.length === 0 ? [] : [waiting.length === 1 ? `Your coding agent staged “${waiting[0]}”` : `Your coding agent staged ${waiting.length} change sets`]);
    const unread = homeNeeds({ clashes: [], parts: [], dedupe: undefined, reload: [], packTitle: () => undefined, staged, stagedError: "permission denied" });
    assert.deepEqual(unread.map((need) => [need.title, need.detail]), [["The sets your coding agent staged could not be read", "permission denied"]]);
  }
  assert.equal(cases, 1 + 8 + 8 ** 2 + 8 ** 3 + 8 ** 4 + 8 ** 5);
});
test("bounded check: settling a clash leaves the skill only in the kept profile and takes nothing else away", () => {
  const pack = (id: string, skills: string[]): Pack => ({ id, author: "", source: "", skills: skills.map((name) => ({ name, relativePath: `skills/${name}` })) as Pack["skills"] });
  const packs = [pack("one", ["tdd", "lint"]), pack("two", ["TDD", "docs"]), pack("three", ["notes"])];
  const packFor = (id: string) => packs.find((item) => item.id === id);
  const held = (members: Member[]) => new Set(members.flatMap((member) => (member.skillName ? [member.skillName] : packFor(member.packId)!.skills.map((skill) => skill.name)).map((skill) => `${member.packId}/${skill}`)));
  const holdings = subsets<Member>([
    { packId: "one" }, { packId: "one", skillName: "tdd" }, { packId: "one", skillName: "lint" }, { packId: "two" }, { packId: "two", skillName: "TDD" }, { packId: "three" },
  ]).filter((members) => !members.some((member) => member.skillName && members.some((other) => other.packId === member.packId && !other.skillName)));
  const isClash = (id: string) => id.toLowerCase().endsWith("/tdd");
  let cases = 0;
  for (const mine of holdings) for (const theirs of holdings) for (const splittable of [true, false]) {
    const profiles: Profile[] = [{ name: "Daily", on: true, members: mine }, { name: "Work", on: true, members: theirs }];
    if (!profiles.every((profile) => [...held(profile.members)].some(isClash))) continue;
    cases++;
    const choice = clashChoice("Daily", { name: "tdd", profiles: ["Daily", "Work"] }, profiles, packFor, () => !splittable);
    if (choice.open) {
      assert.equal(choice.open, "Work");
      assert.deepEqual(choice.operations, [], "a profile opened for the person is not changed too");
      assert.ok(!splittable && theirs.some((member) => !member.skillName && member.packId !== "three"), "only a pack that cannot be split is handed to the person");
      continue;
    }
    let after = [...theirs];
    for (const operation of choice.operations) {
      assert.ok("profile" in operation && operation.profile === "profile:Work", "the kept profile is not touched");
      const { op, pack: from, skill } = operation as { op: string; pack: string; skill?: string };
      const same = (member: Member) => `pack:${member.packId}` === from && member.skillName === skill;
      assert.equal(after.some(same), op === "remove-member", `${op} ${from} ${skill}`);
      after = op === "remove-member" ? after.filter((member) => !same(member)) : [...after, { packId: from.slice(5), skillName: skill }];
    }
    assert.deepEqual([...held(after)].sort(), [...held(theirs)].filter((id) => !isClash(id)).sort());
  }
  assert.ok(cases > 100, `${cases} clashing pairs`);
});

// Intent: turning on a profile whose skill clashes with one already on shows the preview and names every such clash
// before anything is written, also when that profile was confirmed before; confirmed non-clashing and exclusive
// switches stay quiet.
// Bounded check over all 3-profile on/off states, all subsets holding two skills (tdd and lint), confirmation states,
// single on/off toggles, exclusive switches, and multi-profile Undo switches.
test("bounded check: turning on any clashing profile projects every clash and forces preview even when confirmed", () => {
  const names = ["Daily", "Review", "Work"] as const;
  type Action = { label: string; switches: ProfileSwitch[]; exclusive: boolean };
  const actions: Action[] = [
    ...names.map((name) => ({ label: `on:${name}`, switches: [{ name, enabled: true }], exclusive: false })),
    ...names.map((name) => ({ label: `off:${name}`, switches: [{ name, enabled: false }], exclusive: false })),
    ...names.map((name) => ({
      label: `only:${name}`,
      switches: [...names.filter((other) => other !== name).map((other) => ({ name: other, enabled: false })), { name, enabled: true }],
      exclusive: true,
    })),
    // Multi-profile Undo restoring two profiles while turning the third off.
    { label: "undo:Daily+Review", switches: [{ name: "Work", enabled: false }, { name: "Daily", enabled: true }, { name: "Review", enabled: true }], exclusive: false },
    { label: "undo:Daily+Work", switches: [{ name: "Review", enabled: false }, { name: "Daily", enabled: true }, { name: "Work", enabled: true }], exclusive: false },
    { label: "undo:Review+Work", switches: [{ name: "Daily", enabled: false }, { name: "Review", enabled: true }, { name: "Work", enabled: true }], exclusive: false },
    // Multi-profile Undo swapping one profile off and another on.
    ...names.flatMap((off) => names.filter((on) => on !== off).map((on) => ({
      label: `undo:${off}->${on}`,
      switches: [{ name: off, enabled: false }, { name: on, enabled: true }],
      exclusive: false,
    }))),
  ];

  // Independent oracle from raw per-profile skill sets (never calling switchClashes or needsPreview).
  const clashesIn = (onSet: Set<string>, tdd: string[], lint: string[]): Clash[] => {
    const out: Clash[] = [];
    const tddOn = tdd.filter((name) => onSet.has(name));
    if (tddOn.length > 1) out.push({ name: "tdd", profiles: tddOn });
    const lintOn = lint.filter((name) => onSet.has(name));
    if (lintOn.length > 1) out.push({ name: "lint", profiles: lintOn });
    return out;
  };

  let cases = 0;
  for (const onNow of subsets([...names])) {
    const beforeSet = new Set(onNow);
    const profiles: Profile[] = names.map((name) => ({ name, on: beforeSet.has(name), members: [{ packId: "matt", skillName: "notes" }] }));
    for (const tdd of subsets([...names])) {
      for (const lint of subsets([...names])) {
        const allClashes: Clash[] = [
          ...(tdd.length > 1 ? [{ name: "tdd", profiles: tdd }] : []),
          ...(lint.length > 1 ? [{ name: "lint", profiles: lint }] : []),
        ];
        const activeClashes = clashesIn(beforeSet, tdd, lint);
        for (const action of actions) {
          const turningOn = new Set(action.switches.filter((item) => item.enabled).map((item) => item.name));
          const turningOff = new Set(action.switches.filter((item) => !item.enabled).map((item) => item.name));
          const afterSet = new Set(beforeSet);
          for (const item of action.switches) {
            if (item.enabled) afterSet.add(item.name);
            else afterSet.delete(item.name);
          }
          const expectedClashes = action.exclusive
            ? []
            : turningOn.size > 0
              ? clashesIn(afterSet, tdd, lint).filter((clash) => clash.profiles.some((name) => turningOn.has(name)))
              : activeClashes.filter((clash) => clash.profiles.some((name) => turningOff.has(name)));

          const actualClashes = switchClashes(profiles, action.switches, allClashes, activeClashes, action.exclusive);
          assert.deepEqual(actualClashes, expectedClashes, `on=${onNow} tdd=${tdd} lint=${lint} action=${action.label}`);

          for (const confirmed of [false, true]) {
            cases++;
            const movedProfiles = action.exclusive
              ? [profiles.find((profile) => profile.name === action.switches.at(-1)!.name)!]
              : action.switches.map((item) => profiles.find((profile) => profile.name === item.name)!);
            const previewRequired = movedProfiles.some((profile) =>
              needsPreview({
                confirmed,
                profile,
                clashes: actualClashes,
                parts: [],
                partsUnknown: false,
                singleSkillSwitch: "off",
                exclusive: action.exclusive,
              }),
            );
            const expectedPreview = !confirmed || expectedClashes.length > 0;
            assert.equal(previewRequired, expectedPreview, `on=${onNow} tdd=${tdd} lint=${lint} action=${action.label} confirmed=${confirmed}`);
          }
        }
      }
    }
  }
  assert.equal(cases, 8 * 8 * 8 * actions.length * 2);
});
