import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { packDir } from "../src/paths.ts";
import { describePack, PackdeckError } from "../src/store.ts";
import { canLinkFiles } from "./link-swap.ts";
import { fixtureGitEnv, localGithubFixture, runGit } from "./local-git.ts";
import { localGitTransport } from "./local-git-transport.ts";
import { scratchFolder } from "./scratch-folder.ts";

// README Adding packs: add refuses links on a selected path but skips linked manifests without dropping skills.
// A late refusal is not enough: even asking whether a file exists through the link probes its target.
test("bounded check: add does not look through links on named skill and plugin paths", (t) => {
  const root = scratchFolder(t, "packdeck-add-paths-");
  const fileLinks = canLinkFiles(t, root);
  const through: string[] = [];
  let link: string | undefined;
  for (const op of ["existsSync", "statSync", "lstatSync", "realpathSync", "readFileSync", "openSync", "readdirSync"] as const) {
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
      const pluginLinks = [...(metadata ? [path.join(parent, metadata)] : []), ...(fileLinks ? [manifest] : [])];
      for (const position of [null, "", "catalog", selected, ...pluginLinks]) {
        const place = position === null ? null : path.join(files, position);
        const moved = path.join(path.dirname(files), "outside");
        if (place) {
          fs.renameSync(place, moved);
          fs.symlinkSync(moved, place, position === manifest ? "file" : "junction");
        }
        const linkedManifest = position !== null && pluginLinks.includes(position);
        const checks = linkedManifest ? [...routes, { folders: [], subpath: null }] : routes;
        for (const { folders, subpath } of checks) {
          const context = JSON.stringify({ folders, subpath, manifest, position });
          const describe = () => describePack(files, "handbook", "handbook", "Fallback", null, null, null, folders, subpath);
          link = place ?? undefined;
          if (place && !linkedManifest) {
            assert.throws(describe, (error) => error instanceof PackdeckError && /link/.test(error.message), context);
          } else {
            const pack = describe();
            const author = linkedManifest ? "Fallback" : "Docs team";
            assert.equal(pack.author, author, context);
            assert.deepEqual(pack.skills.map((skill) => [skill.name, skill.author]), [["runbooks", author]], context);
            assert.deepEqual(pack.installedPluginNames, linkedManifest ? [] : ["handbook"], context);
          }
          link = undefined;
          assert.deepEqual(through, [], context);
          cases++;
        }
        if (place) {
          fs.unlinkSync(place);
          fs.renameSync(moved, place);
        }
      }
    }
  }
  t.diagnostic(`${cases} routes and manifest placements`);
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
  const add = (kind: string, entry: string) => {
    const url = `https://github.com/acme/handbook/${kind}/${branch}/${entry}`;
    return spawnSync(process.execPath, [path.resolve("src/bin.js"), "add", url], { env, encoding: "utf8" });
  };
  const refuses = (kind: string, entry: string) => {
    const result = add(kind, entry);
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stderr, /link/);
    assert.ok(result.stderr.includes(path.basename(entry)), result.stderr);
  };
  const home = path.join(root, ".packdeck");
  for (const [kind, entry] of [["tree", "shared"], ["blob", "guide/SKILL.md"]]) {
    refuses(kind, entry);
    assert.deepEqual(fs.readdirSync(path.join(home, "library")), []);
  }

  // The tree and blob URLs have the same pack id. Only the second names the linked file in the saved copy.
  const first = add("tree", "guide");
  assert.equal(first.status, 0, first.stderr);
  const record = path.join(packDir(home, "acme/handbook/guide"), "pack.json");
  const before = fs.readFileSync(record);
  refuses("blob", "guide/SKILL.md");
  assert.deepEqual(fs.readFileSync(record), before);
});
