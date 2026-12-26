import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { describePack, PackdeckError } from "../src/store.ts";
import { canLinkFiles } from "./link-swap.ts";
import { fixtureGitEnv, localGithubFixture, runGit } from "./local-git.ts";
import { localGitTransport } from "./local-git-transport.ts";
import { scratchFolder } from "./scratch-folder.ts";

// README Adding packs: add refuses a link anywhere from the files root to the selected folder or a manifest it reads.
// A late refusal is not enough: even asking whether a file exists through the link probes its target.
test("bounded check: add does not look through links on named skill and plugin paths", (t) => {
  const root = scratchFolder(t, "packdeck-add-paths-");
  const fileLinks = canLinkFiles(t, root);
  const through: string[] = [];
  let link: string | undefined;
  for (const op of ["existsSync", "statSync", "lstatSync", "readFileSync", "openSync", "readdirSync"] as const) {
    const original = fs[op];
    t.mock.method(fs, op, (...args: unknown[]) => {
      const file = String(args[0]);
      if (link && ((file === link && op !== "lstatSync") || file.startsWith(link + path.sep))) through.push(`${op} ${file}`);
      return Reflect.apply(original, fs, args);
    });
  }
  const selected = "catalog/guides";
  const routes = [
    { folders: [selected], subpath: null },
    { folders: [], subpath: selected },
    { folders: ["guides"], subpath: "catalog" },
  ];
  let cases = 0;
  for (const parent of ["", "catalog", selected]) {
    for (const metadata of ["", ".claude-plugin", ".cursor-plugin", ".codex-plugin", ".grok-plugin"]) {
      const manifest = path.join(parent, metadata, "plugin.json");
      const files = path.join(root, String(cases), "files");
      fs.mkdirSync(path.join(files, selected), { recursive: true });
      fs.writeFileSync(path.join(files, selected, "SKILL.md"), "---\nname: runbooks\ndescription: Write service recovery steps.\n---\n\nStart with a health check.\n");
      fs.mkdirSync(path.dirname(path.join(files, manifest)), { recursive: true });
      fs.writeFileSync(path.join(files, manifest), JSON.stringify({ name: "handbook", author: { name: "Docs team" } }));
      const positions = ["", "catalog", selected, ...(metadata ? [path.join(parent, metadata)] : []), ...(fileLinks ? [manifest] : [])];
      for (const position of [null, ...positions]) {
        const place = position === null ? null : path.join(files, position);
        const moved = path.join(path.dirname(files), "outside");
        if (place) {
          fs.renameSync(place, moved);
          fs.symlinkSync(moved, place, position === manifest ? "file" : "junction");
        }
        for (const { folders, subpath } of routes) {
          const context = JSON.stringify({ folders, subpath, manifest, position });
          const describe = () => describePack(files, "handbook", "handbook", "Fallback", null, null, null, folders, subpath);
          if (place) {
            link = place;
            assert.throws(describe, (error) => error instanceof PackdeckError && /link/.test(error.message), context);
            link = undefined;
            assert.deepEqual(through, [], context);
          } else {
            const pack = describe();
            assert.deepEqual(pack.skills.map((skill) => [skill.name, skill.author]), [["runbooks", "Docs team"]], context);
            assert.deepEqual(pack.installedPluginNames, ["handbook"], context);
          }
          cases++;
        }
        if (place) {
          fs.unlinkSync(place);
          fs.renameSync(moved, place);
        }
      }
    }
  }
  t.diagnostic(`${cases} selected routes and manifest placements`);
});

// README Adding packs: a GitHub file URL selects its parent, but the file it names must not be a link either.
test("add refuses a committed link before classifying a GitHub subpath as a file or selecting its parent", (t) => {
  const root = scratchFolder(t, "packdeck-git-paths-");
  if (!canLinkFiles(t, root)) return;
  const repo = localGithubFixture(root, undefined, undefined, [["shared", "plugin.json"], ["guide/SKILL.md", "../skills/tdd/SKILL.md"]]);
  const branch = runGit(repo, ["branch", "--show-current"]);
  const transport = localGitTransport(repo);
  const env = {
    ...fixtureGitEnv, HOME: root, USERPROFILE: root, GIT_ALLOW_PROTOCOL: transport.protocol,
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: `url.${transport.url}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/acme/handbook.git",
    GIT_CONFIG_KEY_1: "core.symlinks", GIT_CONFIG_VALUE_1: "true",
  };
  for (const [kind, entry] of [["tree", "shared"], ["blob", "guide/SKILL.md"]]) {
    const url = `https://github.com/acme/handbook/${kind}/${branch}/${entry}`;
    const result = spawnSync(process.execPath, [path.resolve("src/bin.js"), "add", url], { env, encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stderr, /link/);
    assert.ok(result.stderr.includes(path.basename(entry)), result.stderr);
    assert.deepEqual(fs.readdirSync(path.join(root, ".packdeck", "library")), []);
  }
});
