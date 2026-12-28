import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { parseLink, versionLink } from "../src/link-source.ts";
import { sanitizeRemoteSource } from "../src/profile-sync.ts";
import { parseSource } from "../src/store.ts";
import { fixtureGitEnv } from "./local-git.ts";

// README Adding packs: a version given after # is saved as GitHub's own link to it, and updates, other computers and
// older versions of Packdeck fetch from that saved link alone. So whatever Git lets a branch or tag be called, every
// reader of the link must get that exact name back. Names are unbounded text, so this samples them.
const SCALE = Math.max(1, Number(process.env.PACKDECK_PROPERTY_SCALE ?? 1));
const SEED = 0x11191119;

function makeRng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const int = (limit: number) => Math.floor(next() * limit);
  return { int, pick: <T>(values: readonly T[]) => values[int(values.length)] };
}

const PIECES = ["v", "1", "2", "0", ".", "-", "_", "/", "#", "%", "%2E", "%2F", "@", "&", "+", "=", "!", "'", "(", ")", ",", ";", "\"", "<", "|", "$", "{", "}", "é", "版", "🎉",
  "main", "refs", "heads", "tags", "tree", "blob", "SKILL.md", "marketplace.json", ".well-known", "github.com"];
const ENDINGS = ["", "", "", ".zip", ".ZIP", ".tar.gz", ".tgz", ".git", ".gz", "/SKILL.md", "/marketplace.json"];

// Git's own rules for a branch or tag name (git help check-ref-format), checked against Git below.
function gitAccepts(name: string): boolean {
  return name !== "" && !/[\u0000-\u0020\u007f~^:?*[\\]|\.\.|@\{|\/\/|^\/|\/$|\.$/.test(name) && name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

function names(count: number): string[] {
  const { int, pick } = makeRng(SEED);
  const found: string[] = [];
  while (found.length < count) {
    const name = Array.from({ length: 1 + int(8) }, () => pick(PIECES)).join("") + pick(ENDINGS);
    if (gitAccepts(name)) found.push(name);
  }
  return found;
}

test("property test: the link saved for a version names that exact branch or tag to every reader", (t) => {
  const sampled = names(20_000 * SCALE);
  let refused = 0;
  let shared = 0;
  for (const name of sampled) {
    const link = versionLink("example/skills", name);
    // Every link ending in marketplace.json is read as a marketplace file, so no saved link can carry such a name.
    if (name.split("/").at(-1)!.toLowerCase() === "marketplace.json") {
      assert.equal(link, null, name);
      refused++;
      continue;
    }
    assert.ok(link, name);
    const imported = parseLink(link);
    assert.ok(imported.kind === "git", name);
    assert.equal(imported.refpath, name);
    assert.equal(imported.blob, false, name);
    assert.equal(imported.packBase, "example/skills", name);
    const added = parseSource(link);
    assert.equal(added.refpath, name);
    assert.equal(added.kind, "tree", name);
    assert.equal(added.git, "https://github.com/example/skills.git", name);
    // A profile leaves out a whole source that looks like a path or state file of this computer; it never changes one.
    const exported = sanitizeRemoteSource(link);
    if (!exported) continue;
    assert.equal(exported.source, link);
    shared++;
  }
  assert.ok(shared > sampled.length / 2, `${shared} links exported`);
  assert.ok(refused > 0 && refused < sampled.length / 5, `${refused} names no link can carry`);
  t.diagnostic(`${sampled.length} names, seed 0x${SEED.toString(16)}, ${refused} of them ending in marketplace.json, ${shared} links exported`);
});

test("property test: the name typed after # is the name looked up, typed plainly or as a browser writes it", (t) => {
  const sampled = names(20_000 * SCALE);
  for (const name of sampled) {
    const typed = [encodeURIComponent(name), encodeURI(name), ...(name.includes("%") ? [] : [name])];
    for (const part of typed) for (const base of ["example/skills", "https://github.com/example/skills", "https://github.com/example/skills.git"]) {
      const link = parseLink(`${base}#${part}`);
      assert.ok(link.kind === "git", `${base}#${part}`);
      assert.equal(link.version, name, `${base}#${part}`);
      assert.equal(link.packBase, "example/skills");
    }
  }
  t.diagnostic(`${sampled.length} names, seed 0x${SEED.toString(16)}`);
});

test("the names sampled are ones Git accepts", () => {
  for (const name of names(60)) execFileSync("git", ["check-ref-format", `refs/heads/${name}`], { env: fixtureGitEnv });
  for (const name of ["a..b", "a b", "a@{b", "a.lock", ".a", "a/.b", "a/", "a.", "a?b"]) {
    assert.equal(gitAccepts(name), false, name);
    assert.throws(() => execFileSync("git", ["check-ref-format", `refs/heads/${name}`], { env: fixtureGitEnv, stdio: "ignore" }), name);
  }
});
