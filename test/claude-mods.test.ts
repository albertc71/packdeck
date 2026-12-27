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
import { scanNativePlugins } from "../src/native-plugins.ts";
import { packMods, type Mod } from "../src/mods.ts";
import { defaultHomes } from "../src/paths.ts";
import type { PackRecord } from "../src/types.ts";
import { fileOnlyEnv } from "./agent-env.ts";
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
const module_ = (marker: string) => `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "ran");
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
  writeTree(skillsDir, plugin("tool-watch", { modules: ["./register.js"] }, marker));
  // Claude Code loads this one as a plugin beside its skill, and Packdeck listed no such folder as a plugin before.
  const skillWithMod = path.join(homes.claude, "skills", "note-taker");
  writeTree(skillWithMod, { ...plugin("note-taker", { modules: ["./register.js"] }, marker), "SKILL.md": "---\nname: note-taker\ndescription: Takes notes\n---\n\nTake notes.\n" });
  // As claude plugin install 2.1.358 records a plugin from a local marketplace.
  const installed = path.join(homes.claude, "plugins", "cache", "local-mods", "session-note", "0.0.1");
  writeTree(installed, plugin("session-note", { modules: ["./register.js"] }, marker));
  writeTree(homes.claude, {
    "plugins/installed_plugins.json": JSON.stringify({ version: 2, plugins: { "session-note@local-mods": [{ scope: "user", installPath: installed, version: "0.0.1", installedAt: "2026-12-27T22:18:06.093Z", lastUpdated: "2026-12-27T22:18:06.093Z" }] } }),
    "settings.json": JSON.stringify({ enabledPlugins: { "session-note@local-mods": true } }),
  });
  const env = fileOnlyEnv(root);
  const run = (...args: string[]) => new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [BIN, ...args], { env, cwd: root }, (error, stdout, stderr) => (error ? reject(new Error(`${args.join(" ")}: ${stderr}`)) : resolve({ stdout, stderr })));
  });
  const agentFiles = () => contents(sources, skillsDir, skillWithMod, installed);
  const before = agentFiles();
  const warned = (text: string) => {
    assert.match(text, /runs with your own access, not in a sandbox/);
  };

  const added = JSON.parse((await run("add", path.join(sources, "greeter"))).stdout) as { mods: Mod[]; modWarning: string };
  assert.deepEqual(added.mods.map(({ plugin: name, file, problem }) => [name, file, problem]), [["greeter", "hooks/register.js", undefined]]);
  warned(added.modWarning);
  const broken = JSON.parse((await run("add", path.join(sources, "broken"))).stdout) as { mods: Mod[] };
  assert.deepEqual(broken.mods.map(({ plugin: name, file, problem }) => [name, file, problem]), [["broken", "hooks/gone.js", "there is no such file"]]);

  const hooks = (await run("hooks", "list")).stdout;
  for (const name of ["greeter", "tool-watch", "note-taker", "session-note"]) assert.match(hooks, new RegExp(`mod hooks/register\\.js of the plugin ${name} · `));
  assert.match(hooks, /modules entry "\.\/gone\.js" in hooks\/hooks\.json of the plugin broken, which Packdeck cannot read: there is no such file/);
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

test("every modules entry is named once, as the file it leads to inside the plugin or as unreadable", { skip: process.platform === "win32" && "the cases need file links, which a standard Windows account cannot make" }, (t: TestContext) => {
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
  // Each as claude plugin validate 2.1.358 refuses or breaks on it.
  for (const entry of [".\\register.js", "./register.js ", "./REGIST~1.js", "./c:register.js", "./REGISTER.JS", ""]) {
    const [mod, ...rest] = mods(JSON.stringify({ modules: [entry] }));
    assert.deepEqual([rest.length, mod.declared, Boolean(mod.problem)], [0, JSON.stringify(entry), true], entry);
  }
  assert.deepEqual(mods("{\"modules\": \"./register.js\"}"), [{ file: undefined, declared: "\"./register.js\"", problem: "\"modules\" is not a list", unknown: undefined }]);
  assert.deepEqual(mods("{\"modules\": [\"./register.js\"]"), [{ file: undefined, declared: undefined, problem: "it is not valid JSON", unknown: true }]);
  assert.deepEqual(mods("{\"modules\": []}"), []);
  assert.deepEqual(mods("{\"hooks\": {}}"), []);
});
