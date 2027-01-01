// Bounded checks of three rules of the approved Library (a dot on a type that waits for a yes, every way to draw the
// list, and a mod that is only ever shown), each run over every case up to the stated bound against the panel's own code.
import assert from "node:assert/strict";
import test from "node:test";
import { canApproveHook, canApproveMcp, canDenyHook, canDenyMcp } from "../desktop/src/panel/hub-shared.ts";
import { buildMatrixRows } from "../desktop/src/panel/coverage-matrix.ts";
import { canPick, hookEntry, libraryLines, modEntry, NO_FILTERS, serverEntry, shownEntries, typeButtons, waitsForYes, type LibraryEntry } from "../desktop/src/panel/library-model.ts";
import { modCounts, modRecords, modsLeftOutOf } from "../desktop/src/panel/mods-model.ts";
import type { Mod, ShownMod } from "../src/mods.ts";
import type { HookRecord, McpServerRecord, Profile } from "../src/types.ts";

type Approval = NonNullable<HookRecord["approvalStatus"]>;
const HASH = "a".repeat(64);
// What each answer from the engine means to a person: whether the part waits for a yes, and
// whether there is a yes, or a copy still running without one, to take back.
const ANSWERS: Record<Approval, { waits: boolean; takeBack: boolean }> = {
  "needs-yes": { waits: true, takeBack: false },
  changed: { waits: true, takeBack: true },
  "still-active": { waits: true, takeBack: true },
  allowed: { waits: false, takeBack: true },
  refused: { waits: false, takeBack: false },
};

type Part = { from: "library" | "installed"; status: Approval; refused: string | null };
const PARTS: Part[] = (Object.keys(ANSWERS) as Approval[]).flatMap((status) => [null, "Runs a program that is not in the pack."].map((refused): Part => ({ from: "library", status, refused })));
PARTS.push({ from: "installed", status: "needs-yes", refused: null });

const shared = (id: string, part: Part) => ({
  id, name: id, sourceKind: part.from, packId: part.from === "library" ? "guard-pack" : "installed:claude", relativePath: "hooks/hooks.json",
  harnesses: ["claude" as const], states: [{ harness: "claude" as const, status: part.from === "library" ? part.status : "on" as const, canToggle: part.from !== "library" }],
  duplicateStatus: { status: "unique" as const }, ...(part.from === "library" ? { approvalStatus: part.status, approvalHash: HASH, refused: part.refused } : {}),
});
const hook = (id: string, part: Part) => ({ ...shared(id, part), kind: "command", storage: "inline-json", rootId: "claude", event: "PreToolUse", matcher: "Bash", command: "node guard.mjs", sourceFile: "/packs/guard/hooks/hooks.json", sha256: HASH }) as HookRecord;
const server = (id: string, part: Part) => ({ ...shared(id, part), transport: "stdio", command: "node server.mjs", enabled: part.from === "installed", sourceFile: "/packs/guard/mcp.json" }) as McpServerRecord;

// The rule: with no unread pack files, a type shows a dot exactly when a hook or tool server from a pack waits for a yes,
// "Needs your yes" in View then lists exactly the parts the dot counts, and each of them can be allowed in its panel for
// the file with that fingerprint. Unread pack files also show a dot and keep Hooks, Subagents, Tool servers and Commands
// visible (checked in test/unread-pack-lists.test.ts).
test("bounded check: the dot, the Needs your yes filter and Allow agree for every list of up to 3 hooks or tool servers (2,928 lists)", () => {
  const lists: Part[][] = [[]];
  for (let from = 0, length = 1; length <= 3; length++) {
    const end = lists.length;
    for (; from < end; from++) for (const part of PARTS) lists.push([...lists[from], part]);
  }
  let checked = 0;
  for (const kind of ["hooks", "mcp"] as const) for (const list of lists) {
    checked++;
    const which = `${kind}: ${JSON.stringify(list)}`;
    const records = list.map((part, index) => kind === "hooks" ? hook(`part-${index}`, part) : server(`part-${index}`, part));
    const waiting = list.flatMap((part, index) => part.from === "library" && !part.refused && ANSWERS[part.status].waits ? [`part-${index}`] : []);
    const entries: LibraryEntry[] = records.map((record) => kind === "hooks" ? hookEntry(record as HookRecord, [], {}) : serverEntry(record as McpServerRecord, [], {}, false));
    const button = typeButtons({
      counts: { skills: 0, hooks: 0, agents: 0, mcp: 0, commands: 0, "native-plugins": 0, instructions: 0, [kind]: list.length },
      waits: { [kind]: records.filter(waitsForYes).length }, failed: {}, open: "skills",
    }).find((type) => type.id === kind);
    assert.equal(button?.waits ?? 0, waiting.length, which);
    assert.deepEqual(shownEntries(entries, { query: "", filters: { ...NO_FILTERS, status: "needs-approval" }, onlyOn: false }).map((entry) => entry.key), waiting, which);
    for (const [index, part] of list.entries()) {
      const record = records[index];
      const [allow, takeBack] = kind === "hooks" ? [canApproveHook, canDenyHook].map((can) => can(record as HookRecord, false)) : [canApproveMcp, canDenyMcp].map((can) => can(record as McpServerRecord, false));
      assert.equal(allow, waiting.includes(`part-${index}`), `Allow, ${which}`);
      assert.equal(takeBack, part.from === "library" && ANSWERS[part.status].takeBack, `Take back, ${which}`);
      // A part that runs code never gets a switch in the list, since its yes is for one exact file.
      assert.equal(entries[index].control.type === "switch", part.from === "installed", `row control, ${which}`);
    }
  }
  assert.equal(checked, 2928);
});

// The rule: however the list is drawn - rows or tiles of any width, with or without headings - every item is in it once,
// in its own order, under its own pack, and the arrow keys count the items in the order they are drawn.
test("bounded check: every way to draw the list keeps every item once and in order, for every list of up to 6 items in 3 packs (21,860 drawings)", () => {
  const packs = ["guard-pack", "matt", "toolkit"];
  const item = (index: number, packId: string) => ({ ...hookEntry(hook(`part-${index}`, PARTS[0]), [], {}), packId }) as LibraryEntry;
  const headings = [null, [], ["matt"], ["toolkit", "guard-pack", "matt", "empty-pack"]];
  const lists: string[][] = [[]];
  for (let from = 0, length = 1; length <= 6; length++) {
    const end = lists.length;
    for (; from < end; from++) for (const pack of packs) lists.push([...lists[from], pack]);
  }
  let drawn = 0;
  for (const list of lists) {
    const entries = list.map((pack, index) => item(index, pack));
    for (const groups of headings) for (const columns of [0, 1, 2, 3, 4]) {
      drawn++;
      const which = `${JSON.stringify(list)}, headings ${JSON.stringify(groups)}, ${columns ? `${columns} tiles wide` : "rows"}`;
      const lines = libraryLines(entries, { groups, tiles: columns > 0, columns });
      let under: string | null = null;
      const seen: LibraryEntry[] = [];
      for (const line of lines) {
        if (line.type === "group") {
          under = line.packId;
          assert.equal(line.size, list.filter((pack) => pack === line.packId).length, which);
          continue;
        }
        const here = line.type === "row" ? [line.entry] : line.entries;
        assert.ok(here.length >= 1 && here.length <= Math.max(columns, 1), which);
        assert.equal(line.index, seen.length, which);
        if (groups) assert.ok(here.every((entry) => entry.packId === under), which);
        seen.push(...here);
      }
      const numbers = seen.map((entry) => Number(entry.key.slice("part-".length)));
      assert.deepEqual([...numbers].sort((a, b) => a - b), list.map((_, index) => index), which);
      if (!groups) assert.deepEqual(numbers, list.map((_, index) => index), which);
      else for (const pack of packs) assert.deepEqual(numbers.filter((index) => list[index] === pack), list.flatMap((name, index) => name === pack ? [index] : []), which);
      const shownHeadings = lines.flatMap((line) => line.type === "group" ? [line.packId] : []);
      assert.equal(new Set(shownHeadings).size, shownHeadings.length, which);
      if (groups) for (const pack of [...groups, ...list]) assert.ok(shownHeadings.includes(pack), which);
      else assert.equal(shownHeadings.length, 0, which);
    }
  }
  assert.equal(drawn, 21860);
});

// The rule: every mod the engine names is one row of its own in the Library's list and in Who has what, which says whether
// it is a mod or may be one, names its file or what Packdeck could not read, and cannot be switched or picked. It reads as
// on only when its plugin is installed and on and Packdeck can read it as that plugin's one mod. Every count says how many
// are mods and how many may be. A profile names as left out exactly the mods of the packs it takes something from.
test("bounded check: each mod is one row that is only read and counted as what it is, and a profile names exactly the mods it leaves out, for every list of up to 3 mods (20,440 lists)", () => {
  const origins = [
    { packId: "greeter", root: "." }, { packId: "toolkit", root: "plugins/notes" },
    ...(["on", "off", "unknown"] as const).map((state) => ({ pluginId: "notes@local", installPath: "/claude/plugins/notes", state })),
  ];
  const kinds: Array<Omit<Mod, "plugin">> = [
    { declaredIn: "hooks/hooks.json", file: "hooks/register.js" },
    { declaredIn: "hooks/hooks.json", file: "hooks/second.js", note: "Claude Code loads one mod per plugin" },
    { declaredIn: "hooks/hooks.json", file: "hooks/gone.js", declared: '"./gone.js"', problem: "the plugin holds no such file" },
    { declaredIn: "hooks/hooks.json", declared: '"../../outside.js"', problem: "it leaves the plugin folder" },
    { declaredIn: ".", problem: "EACCES", unknown: true },
  ];
  const notHeld = { ...kinds[0], notHeld: true as const };
  const mods = origins.flatMap((origin) => ("packId" in origin ? [...kinds, notHeld] : kinds).map((kind): ShownMod => ({ plugin: "notes", ...kind, ...origin })));
  const member = { packId: "greeter" };
  const profiles = ([[], [member], [{ ...member, skillName: "hello" }], [{ packId: "toolkit" }, { packId: "installed:claude" }], [member, { packId: "toolkit" }]] as Profile["members"][])
    .map((members) => ({ name: "Work", members }) as Profile);
  const counted = (list: readonly ShownMod[]) => {
    const maybe = list.filter((mod) => mod.unknown).length, sure = list.length - maybe;
    return [sure === 1 ? "1 mod" : sure ? `${sure} mods` : "", maybe === 1 ? "1 possible mod" : maybe ? `${maybe} possible mods` : ""].filter(Boolean);
  };
  const lists: ShownMod[][] = [[]];
  for (let from = 0, length = 1; length <= 3; length++) {
    const end = lists.length;
    for (; from < end; from++) for (const mod of mods) lists.push([...lists[from], mod]);
  }
  for (const list of lists) {
    const which = JSON.stringify(list);
    const records = modRecords(list);
    const entries = records.map((record) => modEntry(record, {}));
    const on = list.map((mod) => "state" in mod && mod.state === "on" && !mod.problem && !mod.note);
    assert.deepEqual(records.map(({ mod }) => mod), list, which);
    assert.equal(new Set(entries.map((entry) => entry.key)).size, list.length, which);
    assert.deepEqual(shownEntries(entries, { query: "mod", filters: NO_FILTERS, onlyOn: false }), entries, which);
    assert.deepEqual(shownEntries(entries, { query: "", filters: NO_FILTERS, onlyOn: true }), entries.filter((_, index) => on[index]), which);
    assert.deepEqual(modCounts(list), counted(list), which);
    for (const line of libraryLines(entries, { groups: [], tiles: false, columns: 1 })) {
      if (line.type === "group") assert.deepEqual(line.mods, list.filter((mod) => ("packId" in mod ? mod.packId : "installed:claude") === line.packId), which);
    }
    const rows = buildMatrixRows({ catalog: [], hooks: [], mods: records, subagents: [], mcpServers: [], commands: [], skillDuplicates: new Map(), labels: {} });
    assert.equal(rows.length, list.length, which);
    for (const [index, mod] of list.entries()) {
      const entry = entries[index], label = mod.unknown ? "May hold a mod" : "Mod", known = mod.file ?? mod.declared ?? "its folder";
      assert.equal(entry.control.type === "fixed" && entry.control.text, label, which);
      assert.equal(canPick(entry), false, which);
      assert.equal(entry.on, on[index], which);
      assert.ok(entry.line.includes(known) && entry.line.includes(mod.problem ?? "can change your files and run programs"), which);
      assert.equal(entry.line.includes("not in Packdeck's copy"), Boolean(mod.notHeld), which);
      const row = rows.find((candidate) => candidate.id === entry.key)!;
      assert.equal(row.subtitle, `${label} · ${known}${mod.problem ? `: ${mod.problem}` : mod.notHeld ? ": not in Packdeck's copy" : ""}`, which);
      assert.equal(row.toggle, undefined, which);
      assert.deepEqual(Object.values(row.cells).map((cell) => [cell.state === "on", cell.canToggle]), [[on[index], false]], which);
    }
    for (const profile of profiles) {
      const holds = new Set(profile.members.map((held) => held.packId));
      assert.deepEqual(modsLeftOutOf(profile, records), records.filter((_, index) => "packId" in list[index] && holds.has(list[index].packId)), `${JSON.stringify(profile.members)}, ${which}`);
    }
  }
  assert.equal(lists.length, 20440);
});
