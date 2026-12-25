// Intent: "Importing a profile file refuses a pack that brings the name of an installed skill the profile holds by name
// and that is gone, as adding and updating a pack already do."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { defaultHomes } from "../src/paths.ts";
import {
  PORTABLE_PROFILE_FORMAT,
  PORTABLE_PROFILE_VERSION,
  applyPortableProfileImport,
  exportPortableProfiles,
  previewPortableProfileImport,
  type PortableProfileMember,
} from "../src/profile-sync.ts";
import {
  addPack,
  ensureHome,
  loadProfiles,
  loadTags,
  saveProfiles,
  saveTags,
  scanInstalled,
} from "../src/store.ts";
import type { Homes, Profile, ProfileMember } from "../src/types.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const skillText = (name: string) =>
  `---\nname: ${name}\ndescription: Team ${name} checklist\n---\n\nFollow the ${name} steps.\n`;

const linkDir = (target: string, place: string) =>
  fs.symlinkSync(target, place, process.platform === "win32" ? "junction" : "dir");

type Way = "there" | "folder deleted" | "folder closed" | "linked file deleted";

function setup(t: TestContext) {
  const root = scratchFolder(t, "packdeck-import-gone-");
  const homes = defaultHomes(root);
  for (const dir of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(dir, { recursive: true });
  ensureHome(homes.packdeck);

  const skill = (folder: string, name: string) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), skillText(name));
    fs.writeFileSync(path.join(folder, "notes.md"), "Reference notes.\n");
    return folder;
  };

  const addLocalPack = (packName: string, skillNames: string[], commandName?: string) => {
    const source = path.join(root, packName);
    for (const name of skillNames) skill(path.join(source, "skills", name), name);
    if (commandName) {
      fs.mkdirSync(path.join(source, ".claude-plugin"), { recursive: true });
      fs.writeFileSync(path.join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: packName }));
      fs.mkdirSync(path.join(source, "commands"), { recursive: true });
      fs.writeFileSync(
        path.join(source, "commands", `${commandName}.md`),
        `---\ndescription: Runs ${commandName}\n---\n\nRun ${commandName}.\n`,
      );
    }
    return addPack(homes.packdeck, source);
  };

  const exportFileFor = (
    profiles: Array<{ name: string; members: PortableProfileMember[] }>,
    tags: Record<string, string[]> = {},
  ) => {
    const sourceHome = path.join(root, `export-${Math.random().toString(16).slice(2, 10)}`);
    ensureHome(sourceHome);
    saveProfiles(
      sourceHome,
      profiles.map((profile) => ({
        name: profile.name,
        on: false,
        members: profile.members.map((member): ProfileMember => ({
          packId: member.packId,
          ...(member.kind !== "skill" ? { kind: member.kind } : {}),
          ...(member.skillName !== undefined ? { skillName: member.skillName } : {}),
          ...(member.relativePath !== undefined ? { relativePath: member.relativePath } : {}),
          ...(member.memberId !== undefined ? { memberId: member.memberId } : {}),
          ...(member.memberName !== undefined ? { memberName: member.memberName } : {}),
        })),
      })),
    );
    if (Object.keys(tags).length > 0) saveTags(sourceHome, tags);
    const exported = exportPortableProfiles(sourceHome);
    fs.rmSync(sourceHome, { recursive: true, force: true });
    assert.equal(exported.bundle.format, PORTABLE_PROFILE_FORMAT);
    assert.equal(exported.bundle.version, PORTABLE_PROFILE_VERSION);
    return exported.json;
  };

  const readFileOrNull = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
  const snapshot = () => ({
    profiles: readFileOrNull(path.join(homes.packdeck, "profiles.json")),
    tags: readFileOrNull(path.join(homes.packdeck, "tags.json")),
    heldNames: readFileOrNull(path.join(homes.packdeck, "held-names.json")),
  });

  return { root, homes, skill, addLocalPack, exportFileFor, snapshot };
}

function movable(
  t: TestContext,
  root: string,
  skill: (folder: string, name: string) => string,
  places: Map<string, string>,
) {
  const put = (chosen: Way[] = []) => [...places].forEach(([name, folder], index) => {
    fs.rmSync(folder, { recursive: true, force: true });
    const file = path.join(skill(folder, name), "SKILL.md");
    if (chosen[index] !== "linked file deleted") return;
    const target = path.join(root, `${name}.md`);
    fs.renameSync(file, target);
    fs.symlinkSync(target, file, "file");
  });
  const go = (chosen: Way[]) => {
    const reopen = [...places].flatMap(([name, folder], index) => {
      if (chosen[index] === "folder deleted") fs.rmSync(folder, { recursive: true });
      if (chosen[index] === "linked file deleted") fs.rmSync(path.join(root, `${name}.md`));
      if (chosen[index] !== "folder closed") return [];
      const file = denyRead(path.join(folder, "SKILL.md"));
      const closed = denyRead(folder);
      return [closed, file];
    });
    return () => { for (const open of reopen) open(); };
  };
  const ways: Way[] = ["there", "folder deleted", "folder closed", ...(canLinkFiles(t, root) ? ["linked file deleted" as const] : [])];
  return { put, go, pairs: ways.flatMap((one) => ways.map((two) => [one, two])) };
}

// Formal verification (bounded check on the real profile-sync and store code):
// Rule: Whatever has become of the installed skills a profile holds by name, merging a profile file into it while it is
// off works exactly when the file brings none of their names, and a refusal leaves profiles and tags as they were.
// Bound: every pair of ways two skills can go (16 pairs on Linux), across 3 record states (not scanned, scanned, record
// lost), 2 ways the profile names them (with and without relativePath), and 5 merge-import files (whole pack and single
// skill for each held name, plus a non-clashing merge): 480 cases.
test("whatever has become of installed skills a profile holds by name, merging a profile file works exactly when it brings none of their names and a refusal writes nothing", { skip: readsEverything }, (t) => {
  const { root, homes, skill, addLocalPack, exportFileFor, snapshot } = setup(t);
  const claude = homes.skillRoots.find((item) => item.id === "claude")!.path;
  const places = new Map(["release-notes", "sql-tuning"].map((name) => [name, path.join(claude, name)]));
  for (const [name, folder] of places) skill(folder, name);
  skill(path.join(claude, "code-review"), "code-review");

  addLocalPack("notes", ["release-notes", "other-note"]);
  addLocalPack("tuning", ["sql-tuning"]);
  addLocalPack("handbook", ["api-design"]);
  scanInstalled(homes, homes.packdeck);

  const initialProfiles: Profile[] = [
    {
      name: "Daily",
      on: false,
      members: [
        { packId: "installed:claude", skillName: "release-notes", relativePath: "release-notes" },
        { packId: "installed:claude", skillName: "sql-tuning", relativePath: "sql-tuning" },
      ],
    },
    {
      name: "Release",
      on: false,
      members: [
        { packId: "installed:claude", skillName: "release-notes" },
        { packId: "installed:claude", skillName: "sql-tuning" },
      ],
    },
  ];
  saveProfiles(homes.packdeck, initialProfiles);
  saveTags(homes.packdeck, { "handbook:api-design": ["existing"] });

  type MergeCase = {
    name: string;
    members: PortableProfileMember[];
    refusedSkill: string | null;
  };
  const mergeCases: MergeCase[] = [
    { name: "whole pack with release-notes", members: [{ packId: "notes", kind: "skill" }], refusedSkill: "release-notes" },
    { name: "single skill release-notes", members: [{ packId: "notes", kind: "skill", skillName: "release-notes" }], refusedSkill: "release-notes" },
    { name: "whole pack with sql-tuning", members: [{ packId: "tuning", kind: "skill" }], refusedSkill: "sql-tuning" },
    { name: "single skill sql-tuning", members: [{ packId: "tuning", kind: "skill", skillName: "sql-tuning" }], refusedSkill: "sql-tuning" },
    {
      name: "unrelated pack and non-clashing skill",
      members: [
        { packId: "handbook", kind: "skill" },
        { packId: "notes", kind: "skill", skillName: "other-note" },
      ],
      refusedSkill: null,
    },
  ];

  const bundles = new Map<string, string>();
  for (const profile of ["Daily", "Release"]) {
    for (const item of mergeCases) {
      bundles.set(
        `${profile}\0${item.name}`,
        exportFileFor(
          [
            { name: profile, members: item.members },
            { name: "Other", members: [{ packId: "handbook", kind: "skill" }] },
          ],
          { "handbook:api-design": ["imported"] },
        ),
      );
    }
  }

  const { put, go, pairs } = movable(t, root, skill, places);
  let checked = 0;
  for (const chosen of pairs) {
    for (const looked of ["not scanned", "scanned", "record lost"] as const) {
      put(chosen);
      scanInstalled(homes, homes.packdeck);
      const reopen = go(chosen);
      try {
        if (looked === "scanned") scanInstalled(homes, homes.packdeck);
        if (looked === "record lost") fs.rmSync(path.join(homes.packdeck, "library", "installed--claude"), { recursive: true, force: true });

        for (const profileName of ["Daily", "Release"]) {
          for (const item of mergeCases) {
            const label = `${profileName}, ${item.name}, ${looked}; release-notes ${chosen[0]}, sql-tuning ${chosen[1]}`;
            const json = bundles.get(`${profileName}\0${item.name}`)!;
            const before = snapshot();
            const preview = previewPortableProfileImport(homes.packdeck, json, { mode: "merge" });
            checked += 1;

            if (item.refusedSkill !== null) {
              assert.equal(preview.canApply, false, label);
              assert.deepEqual(preview.blockedProfiles, [profileName], label);
              const entry = preview.profiles.find((p) => p.name === profileName)!;
              assert.equal(entry.blockReason, "clash", label);
              const expectedError = entry.blockDetail!;
              assert.match(expectedError, new RegExp(`^${profileName} already holds a skill named ${item.refusedSkill}, from installed:claude( \\(.+\\))?; the other is from ${item.members[0].packId}$`), label);
              assert.ok(preview.warnings.includes(expectedError), label);
              assert.throws(
                () => applyPortableProfileImport(homes.packdeck, json, { mode: "merge", digest: preview.digest }),
                { message: expectedError },
                label,
              );
              assert.throws(
                () => applyPortableProfileImport(homes.packdeck, json, { mode: "merge" }),
                { message: expectedError },
                label,
              );
              assert.deepEqual(snapshot(), before, label);
            } else {
              assert.equal(preview.canApply, true, label);
              assert.deepEqual(preview.blockedProfiles, [], label);
              const applied = applyPortableProfileImport(homes.packdeck, json, { mode: "merge", digest: preview.digest });
              assert.equal(applied.applied, true, label);
              assert.deepEqual(applied.updatedProfiles, [profileName], label);
              assert.deepEqual(applied.createdProfiles, ["Other"], label);
              const saved = loadProfiles(homes.packdeck).find((p) => p.name === profileName)!;
              assert.deepEqual(saved.members, [
                ...initialProfiles.find((p) => p.name === profileName)!.members,
                { packId: "handbook" },
                { packId: "notes", skillName: "other-note" },
              ], label);
              assert.deepEqual(loadTags(homes.packdeck)["handbook:api-design"], ["existing", "imported"], label);
              saveProfiles(homes.packdeck, initialProfiles);
              saveTags(homes.packdeck, { "handbook:api-design": ["existing"] });
            }
          }
        }
      } finally {
        reopen();
      }
    }
  }
  assert.equal(checked, pairs.length * 3 * 2 * 5);
});

// Intent: two spellings with the same skillLinkName (ops:release and ops-release) map to one folder name in a plugin,
// so merging a pack under the other spelling must refuse and name the skill the profile already holds.
test("merging a profile file refuses a pack whose skill shares a link name with a gone installed skill", (t) => {
  const { homes, skill, addLocalPack, exportFileFor, snapshot } = setup(t);
  const claude = homes.skillRoots.find((item) => item.id === "claude")!.path;
  skill(path.join(claude, "release"), "ops:release");
  addLocalPack("notes", ["ops-release"]);
  scanInstalled(homes, homes.packdeck);

  saveProfiles(homes.packdeck, [
    { name: "Daily", on: false, members: [{ packId: "installed:claude", skillName: "ops:release", relativePath: "release" }] },
    { name: "Whole", on: false, members: [{ packId: "installed:claude" }] },
  ]);
  fs.rmSync(path.join(claude, "release"), { recursive: true });
  scanInstalled(homes, homes.packdeck);

  const byNameFile = exportFileFor([{ name: "Daily", members: [{ packId: "notes", kind: "skill" }] }]);
  const before = snapshot();
  const byNamePreview = previewPortableProfileImport(homes.packdeck, byNameFile, { mode: "merge" });
  assert.equal(byNamePreview.canApply, false);
  assert.equal(
    byNamePreview.profiles[0].blockDetail,
    "Daily already holds ops:release, which links as ops-release, from installed:claude; the other is from notes",
  );
  assert.throws(
    () => applyPortableProfileImport(homes.packdeck, byNameFile, { mode: "merge", digest: byNamePreview.digest }),
    { message: "Daily already holds ops:release, which links as ops-release, from installed:claude; the other is from notes" },
  );
  assert.deepEqual(snapshot(), before);

  const wholeFile = exportFileFor([{ name: "Whole", members: [{ packId: "notes", kind: "skill" }] }]);
  const wholePreview = previewPortableProfileImport(homes.packdeck, wholeFile, { mode: "merge" });
  assert.equal(wholePreview.canApply, false);
  assert.equal(
    wholePreview.profiles[0].blockDetail,
    `Whole already holds ops:release, which links as ops-release, from installed:claude; the other is from notes. ops:release is gone from ${claude}, which Whole holds whole; remove ops:release from Whole to free the name`,
  );
  assert.throws(
    () => applyPortableProfileImport(homes.packdeck, wholeFile, { mode: "merge", digest: wholePreview.digest }),
    { message: wholePreview.profiles[0].blockDetail! },
  );
  assert.deepEqual(snapshot(), before);
});

// Intent: an added Agent's folder (manifestHome) can be marked libraryOnly while its folder or one of its skills is
// missing or a link, or lose its library record; profile import must still protect held names without falsely calling a
// whole-folder skill gone when only the folder record is lost.
test("merging a profile file refuses a clashing pack for an added Agent folder while the folder, a skill or another skill is missing, linked or unrecorded", (t) => {
  const { root, homes, skill, addLocalPack, exportFileFor, snapshot } = setup(t);
  const agentSkills = path.join(root, ".deepseek", "skills");
  const packId = "installed:agent-deepseek-0";
  const withAgent: Homes = {
    ...homes,
    skillRoots: [
      ...homes.skillRoots,
      { id: "agent-deepseek-0", path: agentSkills, harnesses: ["deepseek"], configHarnesses: [], manifest: true, manifestHome: root },
    ],
  };

  for (const name of ["release-notes", "sql-tuning"]) skill(path.join(agentSkills, name), name);
  addLocalPack("notes", ["release-notes"]);
  addLocalPack("handbook", ["api-design"]);
  scanInstalled(withAgent, homes.packdeck);

  const initial: Profile[] = [
    { name: "Daily", on: false, members: [{ packId, skillName: "release-notes", relativePath: "release-notes" }] },
    { name: "Whole", on: false, members: [{ packId }] },
  ];
  saveProfiles(homes.packdeck, initial);

  const clashDaily = exportFileFor([{ name: "Daily", members: [{ packId: "notes", kind: "skill" }] }]);
  const clashWhole = exportFileFor([{ name: "Whole", members: [{ packId: "notes", kind: "skill" }] }]);
  const cleanDaily = exportFileFor([{ name: "Daily", members: [{ packId: "handbook", kind: "skill" }] }]);
  const cleanWhole = exportFileFor([{ name: "Whole", members: [{ packId: "handbook", kind: "skill" }] }]);

  const elsewhere = path.join(root, "elsewhere");
  const assertState = (label: string, expectWholeGoneDetail: boolean) => {
    for (const [profile, clashJson, cleanJson] of [
      ["Daily", clashDaily, cleanDaily],
      ["Whole", clashWhole, cleanWhole],
    ] as const) {
      const before = snapshot();
      const preview = previewPortableProfileImport(homes.packdeck, clashJson, { mode: "merge" });
      assert.equal(preview.canApply, false, `${profile}, ${label}`);
      const expected = preview.profiles[0].blockDetail!;
      const gone = profile === "Whole" && expectWholeGoneDetail
        ? `. release-notes is gone from ${agentSkills}, which Whole holds whole; remove release-notes from Whole to free the name`
        : "";
      assert.ok(expected.startsWith(`${profile} already holds a skill named release-notes, from ${packId}`), `${profile}, ${label}: ${expected}`);
      assert.ok(expected.endsWith(`; the other is from notes${gone}`), `${profile}, ${label}: ${expected}`);
      assert.throws(
        () => applyPortableProfileImport(homes.packdeck, clashJson, { mode: "merge", digest: preview.digest }),
        { message: expected },
        `${profile}, ${label}`,
      );
      assert.deepEqual(snapshot(), before, `${profile}, ${label}`);

      const cleanPreview = previewPortableProfileImport(homes.packdeck, cleanJson, { mode: "merge" });
      assert.equal(cleanPreview.canApply, true, `${profile} clean, ${label}`);
      applyPortableProfileImport(homes.packdeck, cleanJson, { mode: "merge", digest: cleanPreview.digest });
      saveProfiles(homes.packdeck, initial);
    }
  };

  for (const [targetName, target] of [
    ["other skill sql-tuning", path.join(agentSkills, "sql-tuning")],
    ["held skill release-notes", path.join(agentSkills, "release-notes")],
    ["whole agent folder", agentSkills],
  ] as const) {
    for (const became of ["missing", "a link"] as const) {
      for (const scanned of [false, true]) {
        const label = `${targetName} ${became}, ${scanned ? "scanned" : "not scanned"}`;
        fs.renameSync(target, elsewhere);
        if (became === "a link") linkDir(elsewhere, target);
        if (scanned) scanInstalled(withAgent, homes.packdeck);
        // When another skill became a link, release-notes is still readable in pack.skills, so Whole does not call it gone.
        // When release-notes itself is missing (not scanned), pack.skills still lists it until scan.
        const wholeCallsGone =
          targetName === "whole agent folder" ||
          (targetName === "held skill release-notes" && (became === "a link" || scanned));
        assertState(label, wholeCallsGone);
        if (became === "a link") fs.unlinkSync(target);
        fs.renameSync(elsewhere, target);
        scanInstalled(withAgent, homes.packdeck);
      }
    }
  }

  // When the agent folder's library record is lost, neither Daily nor Whole calls release-notes gone, and both refuse.
  fs.rmSync(path.join(homes.packdeck, "library", "installed--agent-deepseek-0"), { recursive: true, force: true });
  assertState("agent folder record lost", false);
});

// Intent: active profiles still block first as active, non-skill members and replace mode go through, removing the gone
// skill frees its name, a stale preview digest cannot slip past the refusal, and a skill held by name and moved into a
// whole folder counts once.
test("profile import keeps active-first refusal, allows non-skill members, replace mode and post-removal merge, and counts a moved skill once", (t) => {
  const { homes, skill, addLocalPack, exportFileFor, snapshot } = setup(t);
  const claude = homes.skillRoots.find((item) => item.id === "claude")!.path;
  const codex = homes.skillRoots.find((item) => item.id === "codex")!.path;
  skill(path.join(claude, "release-notes"), "release-notes");
  skill(path.join(codex, "sql-tuning"), "sql-tuning");
  addLocalPack("notes", ["release-notes"], "deploy");
  addLocalPack("handbook", ["api-design"]);
  scanInstalled(homes, homes.packdeck);

  const clashFile = exportFileFor([{ name: "Daily", members: [{ packId: "notes", kind: "skill" }] }]);
  const commandFile = exportFileFor([{
    name: "Daily",
    members: [{ packId: "notes", kind: "command", memberId: "library:notes:.:commands/deploy.md", memberName: "deploy" }],
  }]);
  const cleanFile = exportFileFor([{ name: "Daily", members: [{ packId: "handbook", kind: "skill" }] }]);

  // Recompute clashes against current disk state even when the caller supplies an earlier clean digest.
  saveProfiles(homes.packdeck, [{ name: "Daily", on: false, members: [] }]);
  const stalePreview = previewPortableProfileImport(homes.packdeck, clashFile, { mode: "merge" });
  assert.equal(stalePreview.canApply, true);

  saveProfiles(homes.packdeck, [
    { name: "Daily", on: true, members: [{ packId: "installed:claude", skillName: "release-notes", relativePath: "release-notes" }] },
  ]);
  fs.rmSync(path.join(claude, "release-notes"), { recursive: true });
  scanInstalled(homes, homes.packdeck);

  const activePreview = previewPortableProfileImport(homes.packdeck, clashFile, { mode: "merge" });
  assert.equal(activePreview.canApply, false);
  assert.equal(activePreview.profiles[0].blockReason, "active");
  assert.throws(
    () => applyPortableProfileImport(homes.packdeck, clashFile, { mode: "merge", digest: stalePreview.digest }),
    /turn off active profile/,
  );

  saveProfiles(homes.packdeck, [
    { name: "Daily", on: false, members: [{ packId: "installed:claude", skillName: "release-notes", relativePath: "release-notes" }] },
  ]);
  const beforeOff = snapshot();
  assert.throws(
    () => applyPortableProfileImport(homes.packdeck, clashFile, { mode: "merge", digest: stalePreview.digest }),
    { message: "Daily already holds a skill named release-notes, from installed:claude; the other is from notes" },
  );
  assert.deepEqual(snapshot(), beforeOff);

  const cmdPreview = previewPortableProfileImport(homes.packdeck, commandFile, { mode: "merge" });
  assert.equal(cmdPreview.canApply, true);
  applyPortableProfileImport(homes.packdeck, commandFile, { mode: "merge", digest: cmdPreview.digest });
  assert.equal(loadProfiles(homes.packdeck)[0].members.length, 2);

  // Moving the named skill into a whole folder the same profile holds, then deleting it there, puts it in both members
  // and held-names.json; goneHeldNames must not count it a second time.
  skill(path.join(codex, "release-notes"), "release-notes");
  saveProfiles(homes.packdeck, [
    {
      name: "Daily",
      on: false,
      members: [
        { packId: "installed:claude", skillName: "release-notes", relativePath: "release-notes" },
        { packId: "installed:codex" },
      ],
    },
  ]);
  scanInstalled(homes, homes.packdeck);
  fs.rmSync(path.join(codex, "release-notes"), { recursive: true });
  scanInstalled(homes, homes.packdeck);
  assert.equal(previewPortableProfileImport(homes.packdeck, cleanFile, { mode: "merge" }).canApply, true);
  assert.equal(previewPortableProfileImport(homes.packdeck, clashFile, { mode: "merge" }).canApply, false);

  const replacePreview = previewPortableProfileImport(homes.packdeck, clashFile, { mode: "replace" });
  assert.equal(replacePreview.canApply, true);
  applyPortableProfileImport(homes.packdeck, clashFile, { mode: "replace", digest: replacePreview.digest });
  assert.deepEqual(loadProfiles(homes.packdeck)[0].members, [{ packId: "notes" }]);

  saveProfiles(homes.packdeck, [
    { name: "Daily", on: false, members: [{ packId: "installed:claude", skillName: "release-notes", relativePath: "release-notes" }] },
  ]);
  assert.equal(previewPortableProfileImport(homes.packdeck, clashFile, { mode: "merge" }).canApply, false);
  saveProfiles(homes.packdeck, [{ name: "Daily", on: false, members: [] }]);
  const afterRemove = previewPortableProfileImport(homes.packdeck, clashFile, { mode: "merge" });
  assert.equal(afterRemove.canApply, true);
  applyPortableProfileImport(homes.packdeck, clashFile, { mode: "merge", digest: afterRemove.digest });
  assert.deepEqual(loadProfiles(homes.packdeck)[0].members, [{ packId: "notes" }]);

  // An off profile naming a skill from an uninstalled library pack keeps no name for it, matching add/update.
  saveProfiles(homes.packdeck, [
    { name: "Daily", on: false, members: [{ packId: "acme/missing-pack", skillName: "release-notes" }] },
  ]);
  const missingLibPreview = previewPortableProfileImport(homes.packdeck, clashFile, { mode: "merge" });
  assert.equal(missingLibPreview.canApply, true);
  applyPortableProfileImport(homes.packdeck, clashFile, { mode: "merge", digest: missingLibPreview.digest });
  assert.deepEqual(loadProfiles(homes.packdeck)[0].members, [
    { packId: "acme/missing-pack", skillName: "release-notes" },
    { packId: "notes" },
  ]);
});
