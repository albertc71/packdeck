// Intent: "The packdeck command names every Claude Code mod it meets." add, hooks list, parts and native-plugins each
// name the mod, its plugin and its file; a profile that leaves a pack's mod out says so by name; a modules entry
// Packdeck cannot read is named, never guessed; Packdeck reads the declaration and never runs, blocks or changes a mod;
// and it says in plain words that a mod runs with the person's own access and is not sandboxed. VISION.md: "Failures
// are named, never guessed."
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { shownMods } from "../desktop/src/panel/mods-model.ts";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { packMods, type Mod } from "../src/mods.ts";
import { defaultHomes } from "../src/paths.ts";
import type { PackRecord } from "../src/types.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { passesThrough } from "./agent-folders.ts";
import { denyList, denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "bin.js");

function writeTree(folder: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(folder, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

// A module that leaves a file behind if anything ever runs it, in the form claude plugin validate 2.1.358 accepts.
const module_ = (marker: string) => `globalThis.process?.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");
export function register(on) {
  on("session.start", async ($, e, next) => next(e));
}
`;

const plugin = (name: string, hooks: unknown, marker: string): Record<string, string> => ({
  ".claude-plugin/plugin.json": JSON.stringify({ name, version: "0.0.1", description: "Small test mod" }),
  "hooks/hooks.json": JSON.stringify(hooks),
  "hooks/register.js": module_(marker),
});

// Every file and link under each folder, with what it holds.
function contents(...folders: string[]): string[] {
  return folders.flatMap((folder) => fs.readdirSync(folder, { recursive: true, encoding: "utf8" }).sort().flatMap((name) => {
    const full = path.join(folder, name);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) return `${full} -> ${fs.readlinkSync(full)}`;
    return stat.isFile() ? `${full} ${createHash("sha256").update(fs.readFileSync(full)).digest("hex")}` : [];
  }));
}

test("every command that lists a plugin names its mod, warns what a mod can do, and neither runs nor changes it", async (t) => {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-mods-"));
  const homes = defaultHomes(root);
  const marker = path.join(root, "ran");
  const sources = path.join(root, "sources");
  const skill = "---\nname: hello\ndescription: Says hello\n---\n\nSay hello.\n";
  writeTree(path.join(sources, "greeter"), { ...plugin("greeter", { modules: ["./register.js"] }, marker), "skills/hello/SKILL.md": skill });
  writeTree(path.join(sources, "broken"), plugin("broken", { modules: ["./gone.js"] }, marker));
  const skillsDir = path.join(homes.claude, "skills", "tool-watch");
  writeTree(skillsDir, { ...plugin("tool-watch", { modules: ["./register.js"] }, marker), "hooks/helper.js": "export {};\n" });
  // Claude Code loads this one as a plugin beside its skill, and Packdeck listed no such folder as a plugin before.
  const skillWithMod = path.join(homes.claude, "skills", "note-taker");
  writeTree(skillWithMod, { ...plugin("note-taker", { modules: ["./register.js"] }, marker), "SKILL.md": "---\nname: note-taker\ndescription: Takes notes\n---\n\nTake notes.\n" });
  // As claude plugin install 2.1.358 records a plugin from a local marketplace.
  const installed = path.join(homes.claude, "plugins", "cache", "local-mods", "session-note", "0.0.1");
  writeTree(installed, plugin("session-note", { modules: ["./register.js"] }, marker));
  // Codex runs no mods, so the module and its helper are not hooks in a copy it holds either.
  const codexCopy = path.join(homes.codex, "plugins", "cache", "local-mods", "session-note", "0.0.1");
  writeTree(codexCopy, { ...plugin("session-note", { modules: ["./register.js"] }, marker), "hooks/helper.js": "export {};\n" });
  // A skill with a plugin manifest and no mod is recognized as a skills-dir plugin without reporting a mod.
  writeTree(path.join(homes.claude, "skills", "plain-skill"), { ".claude-plugin/plugin.json": JSON.stringify({ name: "plain-skill" }), "SKILL.md": "---\nname: plain-skill\ndescription: Plain\n---\n\nPlain.\n" });
  // An ordinary standalone skill without a plugin manifest is not listed as a plugin.
  writeTree(path.join(homes.claude, "skills", "standalone-skill"), { "SKILL.md": "---\nname: standalone-skill\ndescription: Standalone\n---\n\nStandalone.\n" });
  writeTree(homes.claude, {
    "plugins/installed_plugins.json": JSON.stringify({ version: 2, plugins: { "session-note@local-mods": [{ scope: "user", installPath: installed, version: "0.0.1", installedAt: "2026-12-27T22:18:06.093Z", lastUpdated: "2026-12-27T22:18:06.093Z" }] } }),
    "settings.json": JSON.stringify({ enabledPlugins: { "session-note@local-mods": true, "plain-skill@skills-dir": true } }),
  });
  const env = fileOnlyEnv(root);
  const run = (...args: string[]) => new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [BIN, ...args], { env, cwd: root }, (error, stdout, stderr) => (error ? reject(new Error(`${args.join(" ")}: ${stderr}`)) : resolve({ stdout, stderr })));
  });
  const agentFiles = () => contents(sources, skillsDir, skillWithMod, installed, codexCopy);
  const before = agentFiles();
  const warned = (text: string) => {
    assert.match(text, /runs with your own access, not in a sandbox/);
  };

  const added = JSON.parse((await run("add", path.join(sources, "greeter"))).stdout) as { mods: Mod[]; modWarning: string };
  assert.deepEqual(added.mods.map(({ plugin: name, file, problem }) => [name, file, problem]), [["greeter", "hooks/register.js", undefined]]);
  warned(added.modWarning);
  const broken = JSON.parse((await run("add", path.join(sources, "broken"))).stdout) as { mods: Mod[] };
  assert.deepEqual(broken.mods.map(({ plugin: name, file, problem }) => [name, file, problem]), [["broken", "hooks/gone.js", "Packdeck's copy holds no such file"]]);

  const hooks = (await run("hooks", "list")).stdout;
  for (const name of ["greeter", "tool-watch", "note-taker", "session-note"]) assert.match(hooks, new RegExp(`mod hooks/register\\.js of the plugin ${name} · `));
  assert.match(hooks, /modules entry "\.\/gone\.js" in hooks\/hooks\.json of the plugin broken, which Packdeck cannot read: Packdeck's copy holds no such file/);
  assert.doesNotMatch(hooks, /No hooks found/);
  warned(hooks);
  const asJson = await run("hooks", "list", "--json");
  assert.deepEqual(JSON.parse(asJson.stdout), []);
  assert.match(asJson.stderr, /mod hooks\/register\.js of the plugin tool-watch/);
  warned(asJson.stderr);
  // Mods are Claude Code's, so a list of another agent's hooks names none.
  assert.equal((await run("hooks", "list", "--harness", "codex")).stdout, "No hooks found.\n");

  const parts = await run("parts");
  type Row = Mod & { kind: string; packId: string; leftOut: string };
  assert.deepEqual((JSON.parse(parts.stdout) as Row[]).map((row) => [row.kind, row.packId, row.plugin, row.file]), [
    ["mod", "broken", "broken", "hooks/gone.js"],
    ["mod", "greeter", "greeter", "hooks/register.js"],
  ]);
  warned(parts.stderr);

  const native = (await run("native-plugins")).stdout;
  for (const name of ["tool-watch@skills-dir", "note-taker@skills-dir", "session-note@local-mods"]) {
    assert.match(native, new RegExp(`${name} · on[^\n]*\n  mod hooks/register\\.js of the plugin ${name.split("@")[0]}\n`));
  }
  assert.doesNotMatch(native, /\d hooks?\b/);
  warned(native);
  // The app's Third-party plugins tab draws each of these counts as a badge.
  const report = JSON.parse((await run("native-plugins", "--json")).stdout) as ReturnType<typeof scanNativePlugins>;
  const watch = report.plugins.find((item) => item.pluginId === "tool-watch@skills-dir")!;
  assert.deepEqual(watch.parts.hooks, { count: 0, events: [] });
  assert.deepEqual(watch.parts.other, [{ kind: "mod", count: 1 }]);
  assert.equal(report.plugins.find((item) => item.id === "codex:session-note@local-mods")!.parts.hooks.count, 0);
  const plain = report.plugins.find((item) => item.pluginId === "plain-skill@skills-dir")!;
  assert.deepEqual([plain.source, plain.state, plain.mods, plain.parts.skills, plain.warnings], ["skills-dir", "on", undefined, ["plain-skill"], []]);
  assert.equal(report.plugins.some((item) => item.pluginId === "standalone-skill@skills-dir"), false);

  await run("profile", "create", "demo");
  // One skill of the pack brings its mod no more than the whole pack does.
  await run("profile", "add", "demo", "--pack", "greeter", "--skill", "hello");
  const leftOut = "demo: left out the mod hooks/register.js of the plugin greeter from greeter; Packdeck writes no mods into a profile's plugin";
  const switched = await run("on", "demo");
  assert.ok(switched.stdout.includes(leftOut), switched.stdout);
  const profileParts = JSON.parse((await run("parts", "demo")).stdout) as Row[];
  assert.deepEqual(profileParts.map((row) => [row.kind, row.packId, row.file]), [["mod", "greeter", "hooks/register.js"]]);

  // A staged review's Save keeps skills and the parts it reads, not a mod, and says so.
  const staged = path.join(root, "staged");
  writeTree(staged, { ...plugin("staged", { modules: ["./register.js"] }, marker), "skills/wave/SKILL.md": skill.replace("name: hello", "name: wave") });
  const stagedBefore = contents(staged);
  const draft = JSON.parse((await run("stage", "folder", staged)).stdout) as { id: string; mods: Array<Mod & { saved: boolean }>; modWarning: string; choices: Array<{ code: string }> };
  assert.deepEqual(draft.mods.map((mod) => [mod.plugin, mod.file, mod.saved]), [["staged", "hooks/register.js", false]]);
  warned(draft.modWarning);
  writeTree(root, { "selection.json": JSON.stringify({ selection: draft.choices.map((choice) => choice.code) }) });
  await run("validate", draft.id, "--draft", path.join(root, "selection.json"));
  const confirmed = await run("confirm", draft.id);
  assert.match(confirmed.stderr, /not saved into the library: mod hooks\/register\.js of the plugin staged/);
  warned(confirmed.stderr);

  // A plugin that holds only a mod is named after Save too, though the pack it becomes has no skill.
  const onlyMod = path.join(root, "only-mod");
  writeTree(onlyMod, plugin("only-mod", { modules: ["./register.js"] }, marker));
  const onlyDraft = JSON.parse((await run("stage", "folder", onlyMod)).stdout) as { id: string };
  await run("confirm", onlyDraft.id);
  assert.match((await run("hooks", "list")).stdout, /of the plugin only-mod, which Packdeck cannot read: Packdeck's copy holds no such file · library pack only-mod/);
  assert.ok((JSON.parse((await run("parts")).stdout) as Row[]).some((row) => row.packId === "only-mod" && row.kind === "mod"));

  // add answers with no list of unreadable files, so it names one here; the lists that have one name the file once, there.
  const garbled = path.join(root, "garbled");
  writeTree(garbled, { ...plugin("garbled", {}, marker), "hooks/hooks.json": "{", "skills/nod/SKILL.md": skill.replace("name: hello", "name: nod") });
  const garbledAdd = JSON.parse((await run("add", garbled)).stdout) as { mods: Mod[] };
  assert.deepEqual(garbledAdd.mods.map(({ plugin: name, declaredIn, problem }) => [name, declaredIn, problem]), [["garbled", "hooks/hooks.json", "it is not valid JSON"]]);
  const garbledRows = (JSON.parse((await run("parts")).stdout) as Row[]).filter((row) => row.packId === "garbled");
  assert.deepEqual(garbledRows.map((row) => row.kind), ["unread"]);
  // A pack saved without a skill has no other reader of its files.
  fs.writeFileSync(path.join(root, ".packdeck", "library", "only-mod", "files", "hooks", "hooks.json"), "{");
  assert.match((await run("hooks", "list")).stdout, /hooks\/hooks\.json of the plugin only-mod, which Packdeck cannot read \(it is not valid JSON\)/);

  // The reader of a pack's parts looks only at the plugins above its skills, and at only the SKILL.md of a skill with no
  // manifest above it, so the mod reader names the files of another plugin and of such a skill's folder.
  const pair = path.join(root, "pair");
  writeTree(pair, {
    "alpha/.claude-plugin/plugin.json": JSON.stringify({ name: "alpha" }),
    "alpha/skills/bow/SKILL.md": skill.replace("name: hello", "name: bow"),
    ...Object.fromEntries(Object.entries(plugin("beta", {}, marker)).map(([file, text]) => [`beta/${file}`, file === "hooks/hooks.json" ? "{" : text])),
    "gamma/SKILL.md": skill.replace("name: hello", "name: gamma"),
    "gamma/hooks/hooks.json": "{",
  });
  await run("add", pair);
  const unread = /hooks\/hooks\.json of the plugin beta, which Packdeck cannot read \(it is not valid JSON\)/;
  const pairList = (await run("hooks", "list")).stdout;
  assert.match(pairList, unread);
  assert.match(pairList, /hooks\/hooks\.json of the plugin gamma, which Packdeck cannot read \(it is not valid JSON\)/);
  const pairRows = (JSON.parse((await run("parts")).stdout) as Row[]).filter((row) => row.packId === "pair");
  assert.deepEqual(pairRows.map((row) => [row.kind, row.plugin]), [["mod", "beta"], ["mod", "gamma"]]);
  await run("profile", "add", "demo", "--pack", "pair");
  const pairOn = (await run("on", "demo")).stdout;
  assert.ok(pairOn.includes("demo: left out what hooks/hooks.json of the plugin beta may declare as a mod from pair; Packdeck cannot read it: it is not valid JSON"), pairOn);

  await run("off", "demo");
  assert.deepEqual(agentFiles(), before);
  assert.deepEqual(contents(staged), stagedBefore);
  assert.equal(fs.existsSync(marker), false, "no mod ran");
});

// Rule: every modules entry a plugin's hooks file declares is named exactly once, as a mod whose file is there inside
// the plugin or as one Packdeck cannot read, with the reason; no other file is ever named.
// Bounded: every entry of up to three names from NAMES, bare, after "./" or after "/", and every JSON value that is not
// a string, in the default hooks file and in one the manifest names. A path is resolved by its words first, as
// claude plugin validate 2.1.358 does with "register.js/." and "nope/../register.js", and the file system then says what
// is there.
const NAMES = ["register.js", "lib", "..", ".", "notes.txt", "gone.js", "inside.js", "outside.js"];
const paths = (length: number): string[] => (length === 0 ? [""] : paths(length - 1).flatMap((head) => NAMES.map((name) => (head ? `${head}/${name}` : name))));
const ENTRIES: unknown[] = [
  ...[1, 2, 3].flatMap(paths).flatMap((entry) => [entry, `./${entry}`, `/${entry}`]),
  7, 0, true, false, null, {}, { path: "./register.js" }, [], ["./register.js"],
];

function assertNamed(mods: Mod[], folder: string, hooksFiles: string[], linksFollowed: boolean): void {
  assert.equal(mods.length, hooksFiles.length * ENTRIES.length, "one name for each declared entry");
  let found = 0;
  hooksFiles.forEach((declaredIn, at) => {
    ENTRIES.forEach((entry, index) => {
      const mod = mods[at * ENTRIES.length + index];
      assert.equal(mod.declaredIn, declaredIn);
      let target: string | null = null;
      if (typeof entry === "string" && !entry.startsWith("/")) {
        try {
          const written = path.resolve(folder, path.dirname(declaredIn), entry);
          const real = fs.realpathSync.native(written);
          // A library pack's links are not followed; a plugin Claude Code holds is read through those that stay inside it.
          if (fs.statSync(real).isFile() && real.startsWith(folder + path.sep) && real.endsWith(".js") && (linksFollowed || real === written)) target = real;
        } catch { /* nothing is there */ }
      }
      const where = `${declaredIn} ${JSON.stringify(entry)}: ${JSON.stringify(mod)}`;
      if (target === null) {
        assert.ok(mod.problem, `named as unreadable with a reason, ${where}`);
        assert.equal(mod.declared, JSON.stringify(entry), where);
      } else {
        found += 1;
        assert.equal(mod.problem, undefined, where);
        assert.equal(fs.realpathSync.native(path.join(folder, mod.file!)), target, where);
      }
    });
  });
  assert.ok(found > 0);
}

test("every modules entry is named once, as the file it leads to inside the plugin or as unreadable", { skip: process.platform === "win32" && "Links to files need a right that Windows accounts lack by default." }, (t: TestContext) => {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-mod-entries-"));
  const homes = defaultHomes(root);
  const marker = path.join(root, "ran");
  const hooksFiles = ["hooks/hooks.json", "config/extra.json"];
  const build = (folder: string) => {
    const declared = JSON.stringify({ modules: ENTRIES });
    writeTree(folder, {
      // Naming the default file again declares nothing more.
      ".claude-plugin/plugin.json": JSON.stringify({ name: "every-entry", hooks: ["./hooks/hooks.json", "./config/extra.json"] }),
      ...Object.fromEntries(hooksFiles.map((file) => [file, declared])),
    });
    for (const dir of [".", "hooks", "config", "lib", "hooks/lib", "config/lib", "lib/lib", "hooks/lib/lib", "config/lib/lib"]) {
      writeTree(folder, { [`${dir}/register.js`]: module_(marker), [`${dir}/notes.txt`]: "notes\n" });
      fs.symlinkSync("register.js", path.join(folder, dir, "inside.js"));
      fs.symlinkSync(path.join(root, "outside.js"), path.join(folder, dir, "outside.js"));
    }
  };
  writeTree(root, { "outside.js": module_(marker) });

  const library = path.join(root, "library");
  build(library);
  const pack = { id: "every-entry", skills: [] } as unknown as PackRecord;
  assertNamed(packMods(library, pack), library, hooksFiles, false);

  const installed = path.join(homes.claude, "skills", "every-entry");
  build(installed);
  const record = scanNativePlugins(homes).plugins.find((item) => item.pluginId === "every-entry@skills-dir")!;
  assertNamed(record.mods!, installed, hooksFiles, true);
  assert.equal(fs.existsSync(marker), false, "no mod ran");
});

test("an entry Claude Code refuses and a declaration Packdeck cannot read are named with why", (t: TestContext) => {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-mod-faults-"));
  const pack = { id: "faults", skills: [] } as unknown as PackRecord;
  const marker = path.join(root, "ran");
  const mods = (hooks: string) => {
    fs.rmSync(path.join(root, "files"), { recursive: true, force: true });
    writeTree(path.join(root, "files"), { ...plugin("faults", {}, marker), "hooks/hooks.json": hooks });
    return packMods(path.join(root, "files"), pack).map(({ file, declared, problem, unknown }) => ({ file, declared, problem, unknown }));
  };
  // Each as claude plugin validate 2.1.358 refuses or breaks on it. No file has these names, so the reason is what tells a
  // refused name from a missing file.
  for (const [entry, why] of [[".\\register.js", /refuses/], ["./register.js ", /refuses/], ["./REGIST~1.js", /refuses/], ["./c:register.js", /refuses/], ["./REGISTER.JS", /does not end in/], ["", /does not end in/]] as const) {
    const [mod, ...rest] = mods(JSON.stringify({ modules: [entry] }));
    assert.deepEqual([rest.length, mod.declared], [0, JSON.stringify(entry)], entry);
    assert.match(mod.problem ?? "", why, entry);
  }
  assert.deepEqual(mods("{\"modules\": \"./register.js\"}"), [{ file: undefined, declared: "\"./register.js\"", problem: "\"modules\" is not a list", unknown: undefined }]);
  assert.deepEqual(mods("{\"modules\": [\"./register.js\"]"), [{ file: undefined, declared: undefined, problem: "it is not valid JSON", unknown: true }]);
  assert.deepEqual(mods("{\"modules\": []}"), []);
  assert.deepEqual(mods("{\"hooks\": {}}"), []);
});

test("where Packdeck cannot look for a mod, hooks list says so instead of finding no hooks", { skip: process.platform === "win32" && "Links to files need a right that Windows accounts lack by default." }, async (t) => {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-mod-unseen-"));
  const outside = fs.realpathSync(scratchFolder(t, "packdeck-mod-elsewhere-"));
  const homes = defaultHomes(root);
  const marker = path.join(root, "ran");
  const env = fileOnlyEnv(root);
  const run = (...args: string[]) => new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [BIN, ...args], { env, cwd: root }, (error, stdout, stderr) => (error ? reject(new Error(`${args.join(" ")}: ${stderr}`)) : resolve({ stdout, stderr })));
  });
  const said = async (...what: RegExp[]) => {
    const { stdout, stderr } = await run("hooks", "list");
    assert.doesNotMatch(stdout, /No hooks found/);
    for (const words of what) assert.match(stdout + stderr, words);
  };
  const installedList = path.join(homes.claude, "plugins", "installed_plugins.json");
  writeTree(root, { ".claude/plugins/installed_plugins.json": "{" });
  await said(/installed_plugins\.json/);

  // One copy is outside the home folder, for the user and for a project, and another has its manifest behind a link.
  const linked = path.join(homes.claude, "plugins", "cache", "local-mods", "linked", "0.0.1");
  writeTree(linked, { "hooks/register.js": module_(marker) });
  writeTree(outside, plugin("far", { modules: ["./register.js"] }, marker));
  fs.mkdirSync(path.join(linked, ".claude-plugin"), { recursive: true });
  fs.symlinkSync(path.join(outside, ".claude-plugin", "plugin.json"), path.join(linked, ".claude-plugin", "plugin.json"));
  const near = path.join(homes.claude, "plugins", "cache", "local-mods", "near", "0.0.1");
  writeTree(near, plugin("near", {}, marker));
  const at = (installPath: string, scope = "user") => ({ scope, installPath, version: "0.0.1" });
  fs.writeFileSync(installedList, JSON.stringify({ version: 2, plugins: {
    "far@local-mods": [at(outside)],
    "near@local-mods": [at(near), at(outside, "project")],
    "linked@local-mods": [at(linked)],
  } }));
  // A skills folder entry that leaves the folder, with a manifest that names a hooks file of its own.
  writeTree(path.join(outside, "elsewhere"), { ".claude-plugin/plugin.json": JSON.stringify({ name: "elsewhere", hooks: "./mods.json" }) });
  fs.mkdirSync(path.join(homes.claude, "skills"), { recursive: true });
  fs.symlinkSync(path.join(outside, "elsewhere"), path.join(homes.claude, "skills", "elsewhere"));
  await said(
    /the folder of the plugin far, which Packdeck cannot read \(it is outside your home folder/,
    /the folder of the plugin near, which Packdeck cannot read \(it is outside your home folder/,
    /\.claude-plugin\/plugin\.json of the plugin linked, which Packdeck cannot read \(it leads outside the plugin folder\)/,
    /skills\/elsewhere is a plugin reached through a link/,
  );
  // The copy it cannot look in is not the one whose parts are listed, so its line says which it is.
  assert.match((await run("native-plugins")).stdout, new RegExp(`\n  the folder of the plugin near, which Packdeck cannot read [^\n]*, in ${outside}\n`));

  // The whole skills folder can be the link.
  fs.rmSync(installedList);
  fs.rmSync(path.join(homes.claude, "skills"), { recursive: true });
  fs.symlinkSync(outside, path.join(homes.claude, "skills"));
  await said(/skills\/elsewhere is a plugin reached through a link/);
  assert.equal(fs.existsSync(marker), false, "no mod ran");
});

// Rule: a plugin's card says once that Packdeck cannot read a hooks file, or a manifest that may name one: in a warning that
// names that file or its folder, or in a row of its own.
// Bounded: every fault below at every place a plugin can declare a mod, in one installed copy, in two that share it and in a
// plugin in the skills folder, alone and beside each other trouble that looks like it. Each fixture states the one warning about its file, or none, and then the
// file has a row; the other trouble states its own. The card's warnings and rows must be exactly those. Warnings speak for
// the first copy alone.
test("bounded check: a card says once that Packdeck cannot read a hooks file, whatever else is wrong in the plugin", { skip: process.platform === "win32" && "Links to files need a right that Windows accounts lack by default." }, (t: TestContext) => {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-mod-said-"));
  const homes = defaultHomes(root);
  const outside = path.join(root, "outside");
  writeTree(outside, { "plugin.json": "{}", "hooks.json": "{}", "more.json": "{}" });
  const reopen: Array<() => void> = [];
  const close = (at: string) => { reopen.push(denyRead(at)); };
  const link = (to: string, at: string) => { fs.rmSync(at, { recursive: true }); fs.symlinkSync(to, at); };
  const unopened = (folder: string, why: string) => `Could not open ${folder === "." ? "plugin folder" : `${folder}/`} (${why}); anything inside it is missing here`;

  // Packdeck reads the manifest, hooks/hooks.json, hooks.json, each tool server file and the one hooks file a manifest names
  // in place of a list. Its warning has the manifest's spelling. It looks in some folders whatever a manifest names there.
  // "near" is another file or folder there, and "says" the warning it gets, which is not about this file.
  type Place = { file: string; hooks?: unknown; server?: string; read?: string; fixed?: true; near?: Record<string, string>; says?: (fault: string) => string };
  const manifest = ".claude-plugin/plugin.json";
  const named = (read: string, file: string): Place => ({ file, hooks: read, read });
  const listed = (file: string): Place => ({ file, hooks: [`./${file}`] });
  const places: Place[] = [
    { file: manifest, read: manifest, fixed: true }, { file: "hooks/hooks.json", read: "hooks/hooks.json", fixed: true },
    { ...listed("hooks.json"), read: "hooks.json", fixed: true }, { ...listed("tools.json"), read: "./tools.json", server: "./tools.json" },
    named("./more.json", "more.json"), named("./config/more.json", "config/more.json"), named("./config/./more.json", "config/more.json"),
    named("./other/..//config/more.json/", "config/more.json"), listed("more.json"), listed("hooks/more.json"), listed("skills/more.json"), listed("commands/more.json"),
    { ...listed(".mcp.json/more.json"), says: (fault) => fault === "has a folder that leads outside" ? "Skipped symlink outside boundary: .mcp.json" : "Could not read .mcp.json (not a regular file)" },
    // The reader takes a backslash for a slash, so what it opens is another file.
    { file: "config\\more.json", hooks: "config\\more.json", near: { "config/more.json": "{" }, says: () => "Invalid JSON in config\\more.json" },
    listed("hooks/hooks.json (ENAMETOOLONG)"), named("hooks/hooks.json (ENAMETOOLONG)", "hooks/hooks.json (ENAMETOOLONG)"),
  ];
  const looksIn = ({ file, fixed }: Place) => fixed || /^(?:hooks|skills|commands)\//.test(file);
  // "also" is a warning the same fault gives about something else: a skill of that name, never the hooks file.
  type Fault = { to: (at: string) => void; warns: (place: Place) => string | false | undefined; also?: (place: Place) => string | false };
  const inside: Record<string, Fault> = {
    "is not JSON": { to: (at) => fs.writeFileSync(at, "{"), warns: ({ read }) => read && `Invalid JSON in ${read}` },
    "is too large": { to: (at) => fs.writeFileSync(at, " ".repeat(300 * 1024)), warns: ({ read }) => read && `Skipped oversized file (${300 * 1024} bytes): ${read}` },
  };
  const faults: Record<string, Fault> = {
    ...inside,
    "is a link that leads outside": {
      to: (at) => link(path.join(outside, path.basename(at)), at),
      warns: ({ file, fixed }) => fixed && `Skipped symlink outside boundary: ${file}`,
      also: ({ file }) => file.startsWith("skills/") && `Skipped skill symlink outside plugin root: ${path.basename(file)}`,
    },
    "is a link to a name that is too long": {
      to: (at) => link("x".repeat(300), at),
      warns: ({ file, read, fixed }) => fixed && file !== manifest ? `Could not read ${file} (ENAMETOOLONG)` : (read || file.startsWith("skills/")) && unopened(path.dirname(file), "ENAMETOOLONG"),
    },
    "has a folder that leads outside": {
      to: (at) => link(outside, path.dirname(at)),
      warns: (place) => looksIn(place) && (place.file.startsWith("skills/") ? "Skipped symlinked skills folder outside plugin root" : `Skipped ${path.dirname(place.file)}/ symlink outside plugin root`),
    },
    ...readsEverything ? {} : {
      "is closed": { to: close, warns: ({ read }: Place) => read && `Could not read ${read}` },
      "has a closed folder": { to: (at: string) => close(path.dirname(at)), warns: (place: Place) => (place.read || looksIn(place)) && unopened(path.dirname(place.file), "permission denied, EACCES") },
    },
  };
  // "unread" is another hooks file this trouble leaves unread, which a copy without the card's warnings has in a row.
  type Other = { server?: (file: string) => string; adds?: (folder: string, file: string) => void; warns?: (file: string) => string | false; unread?: string; only?: object };
  const beside: Record<string, Other> = {
    nothing: {},
    "a tool server file whose name ends the same": {
      server: (file) => `./mcp ${file}`, adds: (folder, file) => writeTree(folder, { [`mcp ${file}`]: "{" }),
      // A manifest Packdeck cannot read names no tool server file, and only a .json file without a backslash is one.
      warns: (file) => file !== manifest && /^[^\\]+\.json$/.test(file) && `Invalid JSON in ./mcp ${file}`,
    },
    "a skill link with the same name": {
      adds: (folder, file) => { fs.mkdirSync(path.join(folder, "skills")); fs.symlinkSync(outside, path.join(folder, "skills", path.basename(file))); },
      warns: (file) => `Skipped skill symlink outside plugin root: ${path.basename(file)}`,
    },
    "a hooks file whose warning is spelled like another file's name": {
      adds: (folder) => { writeTree(folder, { "hooks/hooks.json": "" }); link("x".repeat(300), path.join(folder, "hooks", "hooks.json")); },
      warns: () => "Could not read hooks/hooks.json (ENAMETOOLONG)", unread: "hooks/hooks.json",
    },
    ...readsEverything ? {} : { "a hooks folder that cannot be listed": {
      adds: (folder: string) => { writeTree(folder, { "hooks/note.txt": "" }); reopen.push(denyList(path.join(folder, "hooks"))); },
      warns: () => unopened("hooks", "permission denied, EACCES"), only: inside,
    } },
  };
  const cases = Object.keys(beside).flatMap((other) => Object.keys(beside[other].only ?? faults).flatMap((fault) => places.flatMap((place) => [["user"], ["user", "project"], ["skills"]].map((scopes) => ({ other, fault, place, scopes })))))
    // Claude Code loads no plugin whose manifest is not JSON, a file at the top has the plugin's own folder, no skill link
    // fits beside a file of its name, and a second hooks file needs a place and a folder of its own.
    .filter(({ other, fault, place: { file } }) => !(file === manifest && fault === "is not JSON") && !(path.dirname(file) === "." && fault.startsWith("has ")) && !(file.startsWith("skills/") && other.startsWith("a skill link"))
      && !(beside[other].unread && (file === beside[other].unread || (file.startsWith("hooks/") && fault.startsWith("has ")))));
  const copies = cases.map(({ other, fault, place: { file, hooks, server, near }, scopes }, index) => scopes.map((scope) => {
    const folder = scope === "skills" ? path.join(homes.claude, "skills", `said-${index}`) : path.join(homes.claude, "plugins/cache/said", String(index), scope);
    writeTree(folder, { [file]: "{}", ...near, [manifest]: JSON.stringify({ name: `said-${index}`, hooks, mcpServers: [server, beside[other].server?.(file)].filter(Boolean) }) });
    beside[other].adds?.(folder, file);
    faults[fault].to(path.join(folder, file));
    return { scope, installPath: folder };
  }));
  // A plugin's own folder can be out of reach too: outside the home folder, closed, or inside a closed one.
  const cache = path.join(homes.claude, "plugins", "cache");
  const beyond: Record<string, string[]> = { away: ["/elsewhere/user", "/elsewhere/project"] };
  for (const name of readsEverything ? [] : ["shut", "within"]) {
    beyond[name] = ["user", "project"].map((scope) => path.join(cache, name, scope));
    for (const folder of beyond[name]) writeTree(folder, { [manifest]: JSON.stringify({ name }) });
    for (const at of name === "shut" ? beyond[name] : [path.join(cache, name)]) close(at);
  }
  const installed = [...copies.flatMap((scopes, index) => scopes[0].scope === "skills" ? [] : [[`said-${index}@said`, scopes]]), ...Object.entries(beyond).map(([name, [user, project]]) => [`${name}@said`, [{ scope: "user", installPath: user }, { scope: "project", installPath: project }]])];
  writeTree(homes.claude, { "plugins/installed_plugins.json": JSON.stringify({ version: 2, plugins: Object.fromEntries(installed) }) });
  try {
    const cards = new Map(scanNativePlugins(homes).plugins.map((card) => [card.pluginId, card]));
    for (const [index, { other, fault, place, scopes }] of cases.entries()) {
      const inSkills = scopes[0] === "skills", card = cards.get(`said-${index}@${inSkills ? "skills-dir" : "said"}`)!;
      let warning = faults[fault].warns(place);
      // Before it is taken for a plugin, a folder in the skills folder has its manifest read, and named from there.
      if (inSkills && warning && place.file === manifest) {
        const from = `skills/said-${index}/${manifest}`;
        warning = warning === "Skipped .claude-plugin/ symlink outside plugin root" ? `Skipped path outside boundary: ${from}` : warning.replace(manifest, from);
      }
      const what = `${place.file}, named as ${JSON.stringify(place.hooks)}, ${fault}, beside ${other}, in ${scopes.join(" and ")}`;
      assert.deepEqual([...card.warnings].sort(), [warning, place.says?.(fault), faults[fault].also?.(place), beside[other].warns?.(place.file)].filter(Boolean).sort(), what);
      // Packdeck always looks for hooks/hooks.json, so a hooks folder it cannot open leaves that file unread too.
      const second = fault.startsWith("has ") && place.file.startsWith("hooks/") ? "hooks/hooks.json" : beside[other].unread;
      const rows = copies[index].flatMap(({ installPath }, at) => [...new Set([...at && second ? [second] : [], ...at || !warning ? [place.file] : []])].map((file) => `${installPath} may: ${file}`));
      assert.deepEqual(shownMods(card).map((mod) => `${mod.installPath} ${mod.unknown ? "may" : "does"}: ${mod.declaredIn}`).sort(), rows.sort(), what);
    }
    for (const [name, [, second]] of Object.entries(beyond)) {
      const card = cards.get(`${name}@said`)!;
      // In another copy that is closed itself, Packdeck names each file it always looks for.
      const rows = (name === "shut" ? [manifest, "hooks/hooks.json"] : ["."]).map((place) => `${second} ${place}`);
      assert.deepEqual([card.warnings.length, shownMods(card).map((mod) => `${mod.installPath} ${mod.declaredIn}`)], [1, rows], `${name}: ${card.warnings.join("; ")}`);
    }
    t.diagnostic(`${cards.size} plugins, ${copies.flat().length + Object.keys(beyond).length * 2} copies`);
  } finally {
    for (const open of reopen) open();
  }
});

test("a skills folder entry Packdeck cannot open is named without being called a plugin", { skip: passesThrough || readsEverything }, (t: TestContext) => {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-mod-closed-"));
  const homes = defaultHomes(root);
  const skillsDir = path.join(homes.claude, "skills");
  writeTree(skillsDir, { "closed-skill/SKILL.md": "---\nname: closed-skill\ndescription: Closed\n---\n\nClosed.\n" });
  fs.symlinkSync(path.join(root, "locked", "inside"), path.join(skillsDir, "linked-closed"));
  writeTree(root, { "locked/inside/.claude-plugin/plugin.json": "{}" });
  const closed = [path.join(skillsDir, "closed-skill"), path.join(root, "locked")];
  for (const folder of closed) fs.chmodSync(folder, 0);
  try {
    const report = scanNativePlugins(homes);
    assert.deepEqual(report.plugins.map((item) => item.pluginId), []);
    for (const name of ["closed-skill", "linked-closed"]) {
      assert.ok(report.unseenMods?.includes(`Claude Code: skills/${name} cannot be looked into for a plugin manifest, so Packdeck cannot tell whether it holds a mod`), `${name}: ${report.unseenMods}`);
    }
  } finally {
    for (const folder of closed) fs.chmodSync(folder, 0o755);
  }
});

// A pack with skills has its parts read only at the plugins above them, so no other list would name this folder.
test("a folder Packdeck cannot open in a pack's plugin without a skill is named", { skip: readsEverything }, async (t) => {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-mod-shut-"));
  const env = fileOnlyEnv(root);
  const run = (...args: string[]) => new Promise<string>((resolve, reject) => {
    execFile(process.execPath, [BIN, ...args], { env, cwd: root }, (error, stdout, stderr) => (error ? reject(new Error(`${args.join(" ")}: ${stderr}`)) : resolve(stdout)));
  });
  const pair = path.join(root, "pair");
  writeTree(pair, {
    "alpha/.claude-plugin/plugin.json": JSON.stringify({ name: "alpha" }),
    "alpha/skills/bow/SKILL.md": "---\nname: bow\ndescription: Ties a bow\n---\n\nTie it.\n",
    "beta/.claude-plugin/plugin.json": JSON.stringify({ name: "beta" }),
    "beta/servers/notes.txt": "notes\n",
  });
  await run("add", pair);
  const shut = path.join(root, ".packdeck", "library", "pair", "files", "beta", "servers");
  const open = denyRead(shut);
  try {
    assert.match(await run("hooks", "list"), /beta\/servers of the plugin pair, which Packdeck cannot read \((EACCES|EPERM)\)/);
  } finally {
    open();
  }
});
