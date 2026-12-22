import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import type { Homes } from "../src/types.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Intent: after Restore, Claude Code's own marketplace list has no entry that points to this library's folder, or
// Restore names the entry and how to remove it. VISION.md: Packdeck changes only what it can match to its own record,
// and names what it leaves.

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));
const settings = '{\n  "theme": "dark"\n}\n';
const command = "claude plugin marketplace remove packdeck";

function library(t: TestContext) {
  const root = scratchFolder(t, "packdeck-claude-list-");
  const homes: Homes = {
    userHome: root,
    packdeck: path.join(root, ".packdeck"),
    claude: path.join(root, ".claude"),
    codex: path.join(root, ".codex"),
    gemini: path.join(root, ".gemini"),
    grok: path.join(root, ".grok"),
    skillRoots: [],
  };
  const claudeHome = (claude: string) => {
    fs.mkdirSync(path.join(claude, "plugins"), { recursive: true });
    fs.writeFileSync(path.join(claude, "settings.json"), settings);
    return { settings: path.join(claude, "settings.json"), list: path.join(claude, "plugins", "known_marketplaces.json") };
  };
  const open = (claude = homes.claude, more: { allowRoots?: string[]; beforeWrite?: (file: string) => void } = {}) =>
    openEngine({ home: homes.packdeck, homes: { ...homes, claude }, allowRoots: [root], registerWithCli: false, ...more });
  const files = claudeHome(homes.claude);
  const engine = open();
  engine.add(matt);
  return { root, homes, files, claudeHome, open, engine, marketplace: path.join(homes.packdeck, "generated", "marketplace") };
}

// The entry Claude Code 2.1.354 writes for a folder marketplace.
const folderEntry = (folder: string) => ({ source: { source: "directory", path: folder }, installLocation: folder, lastUpdated: "2026-12-22T22:11:38.375Z" });
const githubEntry = (repo: string) => ({ source: { source: "github", repo }, installLocation: `/home/me/.claude/plugins/marketplaces/${path.posix.basename(repo)}`, lastUpdated: "2026-12-20T09:14:02.118Z" });
const aboutList = (notices: string[]) => notices.filter((line) => line.includes("known_marketplaces.json"));

test("restore takes out only the entry for this library's folder, whatever else the list holds", (t) => {
  const { root, homes, files, engine, marketplace } = library(t);
  const alias = path.join(root, "alias");
  fs.symlinkSync(homes.packdeck, alias, "junction");
  const kept = path.join(root, "other", "generated", "marketplace");
  fs.mkdirSync(kept, { recursive: true });
  const gone = path.join(root, "gone", "generated", "marketplace");
  const entries: Array<{ name: string; entry?: object; out?: true; names?: string }> = [
    { name: "this library's folder", entry: folderEntry(marketplace), out: true },
    { name: "this library's folder through a link", entry: folderEntry(path.join(alias, "generated", "marketplace")), out: true },
    { name: "another folder", entry: folderEntry(kept), names: kept },
    { name: "another folder that is gone", entry: folderEntry(gone), names: gone },
    { name: "a GitHub marketplace", entry: githubEntry("me/packdeck") },
    { name: "no packdeck entry" },
  ];
  const before = { "packdeck-tools": githubEntry("acme/packdeck-tools") };
  const after = { notes: folderEntry(path.join(root, "notes")) };
  const neighbours = [{ first: {}, last: {} }, { first: before, last: {} }, { first: {}, last: after }, { first: before, last: after }];
  const layouts: Array<[string, (list: object) => string]> = [
    ["as Claude Code writes it", (list) => JSON.stringify(list, null, 2)],
    ["on one line", (list) => JSON.stringify(list)],
    ["with tabs and Windows line endings", (list) => `${JSON.stringify(list, null, "\t")}\n`.replaceAll("\n", "\r\n")],
  ];
  let cases = 0;
  for (const { name, entry, out, names } of entries) {
    for (const { first, last } of neighbours) {
      for (const [layout, write] of layouts) {
        for (const switched of [true, false]) {
          const what = `${name}, ${Object.keys({ ...first, ...last }).length} other entries, ${layout}, ${switched ? "after a switch" : "with nothing on record"}`;
          const text = write({ ...first, ...(entry ? { packdeck: entry } : {}), ...last });
          fs.writeFileSync(files.list, text);
          if (switched) engine.skillSwitch("tdd", false, "matt");
          const notices = aboutList(engine.restore());
          const now = fs.readFileSync(files.list, "utf8");
          const rest = { ...first, ...last };
          if (!out) assert.equal(now, text, what);
          else if (Object.keys(rest).length) assert.equal(now, write(rest), what);
          else assert.deepEqual(JSON.parse(now), {}, what);
          assert.equal(notices.length, names ? 1 : 0, `${what}: ${notices.join("; ")}`);
          for (const part of names ? [files.list, names, command] : []) assert.ok(notices[0].includes(part), `${what}: ${notices[0]}`);
          assert.equal(fs.readFileSync(files.settings, "utf8"), settings, what);
          cases += 1;
        }
      }
    }
  }
  assert.equal(cases, 144);
});

test("restore names a list it cannot change and still puts the settings back", (t) => {
  const { root, homes, files, open, engine, marketplace } = library(t);
  const own = JSON.stringify({ packdeck: folderEntry(marketplace) }, null, 2);
  const restored = (list: string, how: Parameters<typeof open>[1] = {}) => {
    engine.skillSwitch("tdd", false, "matt");
    const notices = aboutList(open(homes.claude, how).restore());
    assert.equal(fs.readFileSync(files.settings, "utf8"), settings);
    assert.equal(fs.readFileSync(files.list, "utf8"), list);
    assert.equal(notices.length, 1, notices.join("; "));
    return notices[0];
  };

  // Claude Code's own command refuses a damaged list as well, so the line must not send anyone to it.
  fs.writeFileSync(files.list, own.slice(0, -4));
  const damaged = restored(own.slice(0, -4));
  assert.match(damaged, /could not read .*known_marketplaces\.json.* repair that file, then run packdeck restore again/);
  assert.ok(!damaged.includes(command));

  fs.writeFileSync(files.list, own);
  const newer = JSON.stringify({ packdeck: folderEntry(marketplace), notes: folderEntry(path.join(root, "notes")) }, null, 2);
  const beforeWrite = (file: string) => { if (file === files.list) fs.writeFileSync(file, newer); };
  assert.ok(restored(newer, { beforeWrite }).includes(command));
  assert.deepEqual(fs.readdirSync(path.dirname(files.list)), ["known_marketplaces.json"]);

  const elsewhere = path.join(scratchFolder(t, "packdeck-dotfiles-"), "plugins");
  fs.renameSync(path.dirname(files.list), elsewhere);
  fs.symlinkSync(elsewhere, path.dirname(files.list), "junction");
  assert.ok(restored(newer).includes(command));
});

test("restore follows the Claude home it wrote, and leaves the list of one it cannot reach", (t) => {
  const { root, homes, files, claudeHome, open, engine, marketplace } = library(t);
  const own = JSON.stringify({ packdeck: folderEntry(marketplace) }, null, 2);
  const now = path.join(root, "work-claude");
  const work = claudeHome(now);
  fs.writeFileSync(files.list, own);
  engine.skillSwitch("tdd", false, "matt");

  // Its settings still declare the marketplace, so Claude Code would list it again at its next start. The line about
  // those settings asks for another Restore, which takes out both.
  const unreached = open(now, { allowRoots: [homes.packdeck, now] }).restore();
  assert.ok(unreached.some((line) => line.includes(files.settings)), unreached.join("; "));
  assert.deepEqual(aboutList(unreached), []);
  assert.equal(fs.readFileSync(files.list, "utf8"), own);

  fs.writeFileSync(work.list, JSON.stringify({ packdeck: folderEntry(path.join(root, "gone")) }));
  const notices = aboutList(open(now).restore());
  assert.deepEqual(JSON.parse(fs.readFileSync(files.list, "utf8")), {});
  assert.equal(notices.length, 1, notices.join("; "));
  assert.ok(notices[0].includes(`${command} with CLAUDE_CONFIG_DIR set to ${now}`), notices[0]);
});
