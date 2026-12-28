// Intent: the approved "fetch any link" plan. Any public https link stages a pinned, hashed draft;
// http, ssh, file and git:// links, credentials, sign-ins, private addresses (after DNS and on each
// redirect), unsafe archives and npm or command marketplace entries are refused; Git runs with
// hooks, filters, LFS, submodules and credential helpers off; nothing from a source executes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getCallSites } from "node:util";
import zlib from "node:zlib";
import { engineFromEnv } from "../src/engine.ts";
import { cancelImport, hardenedGit, stageImport } from "../src/import-draft.ts";
import { describePack } from "../src/store.ts";
import { parseLink } from "../src/link-source.ts";
import { fetchPublic, FETCH_TIMEOUT_MS, openTunnel, type NetworkOptions, type ResolvedAddress, type TransportResponse } from "../src/net-guard.ts";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { caseSensitive } from "./case-folders.ts";
import { answer, fixture, fixtureGitEnv, githubAddress, githubCertificate, gitArchive, gitTrace, localGithubFixture, plainRepository, refList, runGit, stageLocalGithub, stubNetwork, type FixtureServer } from "./local-git.ts";

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-link-"));
  const env = { ...process.env, PACKDECK_HOME: path.join(dir, "library"), PACKDECK_CLAUDE_HOME: path.join(dir, "claude"), PACKDECK_CODEX_HOME: path.join(dir, "codex"), PACKDECK_GEMINI_HOME: path.join(dir, "gemini"), PACKDECK_GROK_HOME: path.join(dir, "grok"), PACKDECK_AGENTS_SKILLS: path.join(dir, "agents"), PACKDECK_REGISTER_CLI: "0" };
  return { dir, env };
}

// Takes away this account's right to read a file's contents; a program that already has the file
// open keeps writing to it.
function denyReading(file: string) {
  if (process.platform !== "win32") return fs.chmodSync(file, 0o200);
  // Named by full path: a PATH from Git Bash puts its own whoami, which takes no /user, ahead of Windows'.
  const system = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const run = (program: string, args: string[]) => {
    const result = spawnSync(path.join(system, program), args, { encoding: "utf8", windowsHide: true });
    assert.equal(result.error, undefined, `${program} did not start`);
    assert.equal(result.status, 0, `${program} exited with ${result.status}: ${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  const listed = run("whoami.exe", ["/user", "/fo", "csv", "/nh"]);
  const account = /"(S-1-[\d-]+)"/.exec(listed)?.[1];
  assert.ok(account, `no security identifier in whoami's answer: ${listed}`);
  run("icacls.exe", [file, "/deny", `*${account}:(RD)`]);
}

// Each wait fails with its phase named instead of hanging the run, and clears its timer either way.
async function within<T>(promise: Promise<T>, what: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 5000); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function until(ready: () => boolean, what: string) {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const tddSkill = fs.readFileSync(path.join(fixture, "skills", "tdd", "SKILL.md"));
const grillSkill = fs.readFileSync(path.join(fixture, "skills", "grill-with-docs", "SKILL.md"));

function tarHeader(name: string, size: number, type: string, link = ""): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(size.toString(8).padStart(11, "0") + "\0", 124);
  block.write("00000000000\0", 136);
  block.write("        ", 148);
  block.write(type, 156);
  block.write(link, 157, 100, "utf8");
  block.write("ustar\u000000", 257, "binary");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return block;
}

function tarGz(entries: { name: string; data?: Buffer; type?: string; link?: string }[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.data ?? Buffer.alloc(0);
    parts.push(tarHeader(entry.name, data.length, entry.type ?? "0", entry.link));
    parts.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}

// A one-entry zip whose entry carries the Unix mode given, as zip tools on Linux and macOS write it.
function zipWithMode(name: string, content: Buffer, mode: number, deflate = false): Buffer {
  const nameBytes = Buffer.from(name);
  const crc = zlib.crc32(content);
  const data = deflate ? zlib.deflateRawSync(content) : content;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(deflate ? 8 : 0, 8); local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18); local.writeUInt32LE(content.length, 22); local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x0314, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(deflate ? 8 : 0, 10); central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20); central.writeUInt32LE(content.length, 24); central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt32LE((mode << 16) >>> 0, 38); central.writeUInt32LE(0, 42);
  const localPart = Buffer.concat([local, nameBytes, data]);
  const centralPart = Buffer.concat([central, nameBytes]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralPart.length, 12); end.writeUInt32LE(localPart.length, 16);
  return Buffer.concat([localPart, centralPart, end]);
}

test("refuses http, ssh, file and git links, credentials and private addresses before any download", () => {
  for (const [link, reason] of [
    ["http://github.com/example/skills", /http links are refused/],
    ["git@github.com:example/skills.git", /ssh links are refused/],
    ["ssh://git@github.com/example/skills.git", /ssh links are refused/],
    ["file:///C:/skills", /file links are refused/],
    ["git://github.com/example/skills.git", /git links are refused/],
    ["https://user:token@github.com/example/skills", /credentials/],
    ["https://localhost/skills.zip", /private and loopback/],
    ["https://127.0.0.1/skills.zip", /private and loopback/],
    ["https://10.0.0.1/skills.zip", /private and loopback/],
    ["https://169.254.169.254/latest/meta-data/skills.zip", /private and loopback/],
    ["https://[::1]/skills.zip", /private and loopback/],
    ["https://[::ffff:127.0.0.1]/skills.zip", /private and loopback/],
    ["https://[fe80::1]/skills.zip", /private and loopback/],
    // A second pin or skill would otherwise replace the first one silently.
    [`https://example.com/skills.zip#sha256=${"a".repeat(64)}&sha256=${"b".repeat(64)}`, /one #sha256=/],
    ["https://example.com/skills.zip#@tdd&@grill-with-docs", /one #sha256=/],
  ] as const) {
    assert.throws(() => parseLink(link), reason, link);
  }
});

test("reads each supported link form as its source kind", () => {
  assert.deepEqual(parseLink("example/skills@v1"), { kind: "git", remote: "https://github.com/example/skills.git", packBase: "example/skills", author: "example", at: "v1" });
  assert.equal(parseLink("https://gitlab.com/group/sub/skills.git").kind, "git");
  assert.equal((parseLink("https://gitlab.com/group/skills/-/tree/main/skills") as { refpath: string }).refpath, "main/skills");
  const archive = parseLink(`https://example.com/skills.tar.gz#sha256=${"a".repeat(64)}`);
  assert.equal(archive.kind, "archive");
  assert.equal((archive as { sha256: string }).sha256, "a".repeat(64));
  assert.equal(parseLink("https://raw.githubusercontent.com/example/skills/main/skills/tdd/SKILL.md").kind, "skill-file");
  assert.deepEqual(parseLink("https://skills.sh/example/skills/tdd"), { kind: "skills-sh", url: new URL("https://skills.sh/example/skills/tdd"), owner: "example", repo: "skills", skill: "tdd" });
  assert.equal((parseLink("https://example.com") as { url: URL }).url.href, "https://example.com/.well-known/agent-skills/index.json");
  assert.equal(parseLink("https://raw.githubusercontent.com/example/skills/main/.claude-plugin/marketplace.json").kind, "marketplace");
});

test("refuses a public name that resolves to a private address without connecting", async () => {
  const { network, requests } = stubNetwork({}, { "rebind.example.com": "127.0.0.1" });
  await assert.rejects(fetchPublic("https://rebind.example.com/skills.zip", network), /private or loopback/);
  assert.deepEqual(requests, []);
});

test("checks every redirect target again and refuses one that reaches a private address", async () => {
  const { network, requests } = stubNetwork({
    "https://downloads.example.com/skills.zip": { status: 302, headers: { location: "https://internal.example.com/skills.zip" } },
  }, { "internal.example.com": "10.0.0.5" });
  await assert.rejects(fetchPublic("https://downloads.example.com/skills.zip", network), /private or loopback/);
  assert.deepEqual(requests.map((request) => request.url), ["https://downloads.example.com/skills.zip"]);
  const downgrade = stubNetwork({ "https://downloads.example.com/a.zip": { status: 301, headers: { location: "http://downloads.example.com/a.zip" } } });
  await assert.rejects(fetchPublic("https://downloads.example.com/a.zip", downgrade.network), /http links are refused/);
});

// The IANA IPv6 special-purpose registry marks benchmarking (2001:2::/48) and the second documentation prefix
// (3fff::/20) not globally reachable, and ORCHIDv2 (2001:20::/28) globally reachable.
test("refuses IPv6 benchmarking and documentation addresses as a literal, a DNS answer and a redirect target, leaving no draft, and stages from ORCHIDv2", async (t) => {
  for (const link of ["https://[3fff::1]/skills.zip", "https://[2001:2::1]/skills.zip"]) {
    assert.throws(() => parseLink(link), /private and loopback/, link);
  }
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const drafts = path.join(env.PACKDECK_HOME!, "drafts");
  const answered = stubNetwork({}, { "docs.example.com": "3fff::1" });
  await assert.rejects(stageImport(env.PACKDECK_HOME!, "https://docs.example.com/skills.zip", undefined, { network: answered.network }), /private or loopback/);
  assert.deepEqual(answered.requests, []);
  assert.deepEqual(fs.readdirSync(drafts), []);
  const moved = stubNetwork({
    "https://downloads.example.com/skills.zip": { status: 302, headers: { location: "https://bench.example.com/skills.zip" } },
  }, { "downloads.example.com": "2a00:1450:4009::1", "bench.example.com": "2001:2::5" });
  await assert.rejects(stageImport(env.PACKDECK_HOME!, "https://downloads.example.com/skills.zip", undefined, { network: moved.network }), /private or loopback/);
  assert.deepEqual(moved.requests, [{ url: "https://downloads.example.com/skills.zip", address: "2a00:1450:4009::1" }]);
  assert.deepEqual(fs.readdirSync(drafts), []);
  const bytes = gitArchive(plainRepository(dir), "zip");
  const orchid = stubNetwork({ "https://[2001:20::5]/skills.zip": { body: bytes }, "https://orchid.example.com/skills.zip": { body: bytes } }, { "orchid.example.com": "2001:20::5" });
  for (const link of ["https://[2001:20::5]/skills.zip", "https://orchid.example.com/skills.zip"]) {
    const draft = await stageImport(env.PACKDECK_HOME!, `${link}#sha256=${sha(bytes)}`, undefined, { network: orchid.network });
    assert.ok("choices" in draft, link);
    assert.equal(draft.version, `sha256:${sha(bytes)}`);
  }
  assert.deepEqual(orchid.requests.map((request) => request.address), ["2001:20::5", "2001:20::5"]);
});

test("Git's second address check refuses a documentation IPv6 answer before the forwarder dials, and dials an allowed IPv6 answer", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = localGithubFixture(dir);
  // The redirect probe resolves first and gets a public answer; the check before the forwarder resolves again.
  let lookups = 0;
  const refused: FixtureServer = { sent: 0, dials: [] };
  const rebinding: NetworkOptions = { lookup: async () => [lookups++ === 0 ? githubAddress : { address: "3fff::1", family: 6 }] };
  await assert.rejects(stageLocalGithub(env, repo, undefined, { network: rebinding }, [], refused), /private or loopback/);
  assert.equal(lookups, 2);
  assert.deepEqual(refused.dials, []);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME!, "drafts")), []);
  const orchid: ResolvedAddress = { address: "2001:20::5", family: 6 };
  const allowed: FixtureServer = { sent: 0, dials: [] };
  const draft = await stageLocalGithub(env, repo, undefined, { network: { lookup: async () => [orchid] } }, [], allowed);
  assert.ok("choices" in draft);
  assert.ok(allowed.dials!.length > 0);
  for (const dial of allowed.dials!) assert.deepEqual(dial, { address: orchid, port: 443, servername: "github.com" });
});

test("refuses a link that asks for a sign-in", async () => {
  const { network } = stubNetwork({ "https://example.com/private.zip": { status: 401, headers: { "www-authenticate": "Basic" } } });
  await assert.rejects(fetchPublic("https://example.com/private.zip", network), /needs a sign-in/);
});

test("stages a zip and a tar.gz archive with their SHA-256 as the version, through a redirect", async (t) => {
  for (const format of ["zip", "tar.gz"] as const) {
    const { dir, env } = workspace();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const repo = plainRepository(dir);
    const bytes = gitArchive(repo, format);
    const link = `https://github.com/example/skills/archive/refs/heads/main.${format}`;
    const direct = `https://codeload.github.com/example/skills/${format}/refs/heads/main`;
    const { network, requests } = stubNetwork({ [link]: { status: 302, headers: { location: direct } }, [direct]: { body: bytes } });
    const draft = await stageImport(env.PACKDECK_HOME, `${link}#sha256=${sha(bytes)}`, undefined, { network });
    assert.ok("choices" in draft);
    assert.equal(draft.version, `sha256:${sha(bytes)}`);
    assert.deepEqual(draft.choices.map((choice) => choice.name).sort(), ["grill-with-docs", "tdd"]);
    assert.deepEqual(requests.map((request) => request.url), [link, direct]);
    const engine = engineFromEnv(env);
    engine.validateDraft(draft.id, { selection: [draft.choices.find((choice) => choice.name === "tdd")!.code] });
    const saved = engine.confirmDraft(draft.id) as { id: string; version?: string; skills: { name: string }[] };
    assert.equal(saved.version, `sha256:${sha(bytes)}`);
    assert.deepEqual(saved.skills.map((skill) => skill.name), ["tdd"]);
  }
});

test("refuses an archive whose SHA-256 differs from its pin and leaves no draft", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bytes = gitArchive(plainRepository(dir), "zip");
  const { network } = stubNetwork({ "https://example.com/skills.zip": { body: bytes } });
  await assert.rejects(stageImport(env.PACKDECK_HOME, `https://example.com/skills.zip#sha256=${"0".repeat(64)}`, undefined, { network }), /not the pinned/);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
});

test("refuses archives with unsafe paths, links, devices, colliding names or extreme compression", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cases: [string, Buffer, RegExp][] = [
    ["traversal", tarGz([{ name: "skills/../../evil/SKILL.md", data: tddSkill }]), /unsafe archive path/],
    ["absolute", tarGz([{ name: "/etc/SKILL.md", data: tddSkill }]), /unsafe archive path/],
    ["drive", tarGz([{ name: "C:/Windows/SKILL.md", data: tddSkill }]), /unsafe archive path/],
    ["reserved", tarGz([{ name: "skills/tdd/CON.md", data: tddSkill }]), /unsafe archive path/],
    ["symlink", tarGz([{ name: "skills/tdd/SKILL.md", data: tddSkill }, { name: "skills/tdd/secrets", type: "2", link: "../../../.ssh" }]), /links are refused/],
    ["hard link", tarGz([{ name: "skills/tdd/SKILL.md", data: tddSkill }, { name: "skills/tdd/copy", type: "1", link: "skills/tdd/SKILL.md" }]), /links are refused/],
    ["device", tarGz([{ name: "skills/tdd/SKILL.md", data: tddSkill }, { name: "skills/tdd/disk", type: "3" }]), /devices and special files/],
    ["duplicate", tarGz([{ name: "skills/tdd/SKILL.md", data: tddSkill }, { name: "skills/tdd/SKILL.md", data: grillSkill }]), /duplicate or case-colliding/],
    ["case collision", tarGz([{ name: "skills/tdd/SKILL.md", data: tddSkill }, { name: "skills/TDD/SKILL.md", data: grillSkill }]), /duplicate or case-colliding/],
    ["bomb", tarGz([{ name: "skills/tdd/SKILL.md", data: tddSkill }, { name: "skills/tdd/padding.txt", data: Buffer.alloc(20 * 1024 * 1024) }]), /more than 100 to 1/],
    ["zip bomb", zipWithMode("skills/tdd/padding.txt", Buffer.alloc(20 * 1024 * 1024), 0o100644, true), /more than 100 to 1/],
    ["zip symlink", zipWithMode("skills/tdd/SKILL.md", Buffer.from("../../../.ssh/id_rsa"), 0o120777), /links are refused/],
    ["repository metadata", tarGz([{ name: "skills/tdd/SKILL.md", data: tddSkill }, { name: "skills/tdd/.git/config", data: Buffer.from("[core]\n") }]), /unsafe archive path/],
    ["repeated folder", tarGz([{ name: "skills/tdd/", type: "5" }, { name: "skills/tdd/", type: "5" }, { name: "skills/tdd/SKILL.md", data: tddSkill }]), /duplicate or case-colliding/],
    ["repeated top folder", tarGz([{ name: "wrapper/", type: "5" }, { name: "wrapper/", type: "5" }, { name: "wrapper/skills/tdd/SKILL.md", data: tddSkill }]), /duplicate or case-colliding/],
    ["folder case", tarGz([{ name: "skills/tdd/SKILL.md", data: tddSkill }, { name: "skills/TDD/notes.md", data: grillSkill }]), /duplicate or case-colliding/],
    ["folder normalization", tarGz([{ name: "skills/caf\u00e9/SKILL.md", data: tddSkill }, { name: "skills/cafe\u0301/notes.md", data: grillSkill }]), /duplicate or case-colliding/],
    // Folder records are entries too, and count toward the 10,000 limit with files.
    ["folder records", tarGz([{ name: "SKILL.md", data: tddSkill }, ...Array.from({ length: 10000 }, (_, index) => ({ name: `f${index}/`, type: "5" }))]), /10,000-file or 100 MB limit/],
    ["long path", zipWithMode(`${"a/".repeat(600)}SKILL.md`, tddSkill, 0o100644), /longer than 1024 characters/],
    // Folders only named as parents count too: 5,001 files in 5,000 folders are 10,001 entries.
    ["parent folders", tarGz([{ name: "SKILL.md", data: tddSkill }, ...Array.from({ length: 5000 }, (_, index) => ({ name: `f${index}/notes.md` }))]), /10,000-file or 100 MB limit/],
    // A pax header larger than any path and its attributes need, and two pax headers for one entry.
    ["oversized pax header", tarGz([{ name: "pax", type: "x", data: Buffer.alloc(70 * 1024, 0x41) }, { name: "SKILL.md", data: tddSkill }]), /oversized or repeated tar extension header/],
    ["repeated pax header", tarGz([{ name: "pax", type: "x", data: Buffer.from("17 path=SKILL.md\n") }, { name: "pax", type: "x", data: Buffer.from("17 path=SKILL.md\n") }, { name: "x", data: tddSkill }]), /oversized or repeated tar extension header/],
  ];
  for (const [name, bytes, reason] of cases) {
    const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: bytes } });
    await assert.rejects(stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz", undefined, { network }), reason, name);
  }
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
  assert.equal(fs.existsSync(path.join(dir, "evil")), false);
});

test("an archive's folders count once toward the entry limit whatever the order of its records", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 9,999 files and their one folder are exactly 10,000 entries, with the folder's own record
  // before or after its contents; one file more is over the limit in either order.
  const files = (count: number) => [{ name: "d/SKILL.md", data: tddSkill }, ...Array.from({ length: count - 1 }, (_, index) => ({ name: `d/${index}.md`, data: Buffer.from(String(index)) }))];
  const folder = { name: "d/", type: "5" };
  for (const [order, entries] of [["first", [folder, ...files(9999)]], ["last", [...files(9999), folder]]] as const) {
    const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: tarGz(entries) } });
    const draft = await stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz", undefined, { network });
    assert.ok("choices" in draft, order);
    cancelImport(env.PACKDECK_HOME, draft.id);
  }
  for (const [order, entries] of [["first", [folder, ...files(10000)]], ["last", [...files(10000), folder]]] as const) {
    const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: tarGz(entries) } });
    await assert.rejects(stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz", undefined, { network }), /10,000-file or 100 MB limit/, order);
  }
});

test("stages a direct SKILL.md link with its SHA-256 as the version", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const link = "https://raw.githubusercontent.com/example/skills/main/skills/tdd/SKILL.md";
  const { network } = stubNetwork({
    [link]: { body: tddSkill },
    "https://example.com/notes/SKILL.md": { body: "# No frontmatter\n" },
    "https://example.com/open/SKILL.md": { body: "---\nname: open\ndescription: The block is never closed\n" },
    "https://example.com/dashes/SKILL.md": { body: "---\nname: dashes\ndescription: Four dashes are not a closing line\n----\n" },
    "https://example.com/longer/SKILL.md": { body: "---\nname: longer\ndescription: Nor is a line that only starts with them\n---more\n" },
  });
  const draft = await stageImport(env.PACKDECK_HOME, link, undefined, { network });
  assert.ok("choices" in draft);
  assert.deepEqual(draft.choices.map((choice) => choice.name), ["tdd"]);
  assert.equal(draft.version, `sha256:${sha(tddSkill)}`);
  const withPart = await stageImport(env.PACKDECK_HOME, `${link}#usage`, undefined, { network });
  assert.ok("choices" in withPart);
  assert.deepEqual([draft.ignoredLinkPart, withPart.ignoredLinkPart, withPart.source], [undefined, "usage", link]);
  await assert.rejects(stageImport(env.PACKDECK_HOME, "https://example.com/notes/SKILL.md", undefined, { network }), /frontmatter/);
  for (const name of ["open", "dashes", "longer"]) {
    await assert.rejects(stageImport(env.PACKDECK_HOME, `https://example.com/${name}/SKILL.md`, undefined, { network }), /frontmatter/, name);
  }
});

test("stages a well-known skills index and checks each declared digest", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const indexUrl = "https://skills.example.com/.well-known/agent-skills/index.json";
  const index = JSON.stringify({ $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json", skills: [{ name: "tdd", type: "skill-md", description: "Test first", url: "tdd/SKILL.md", digest: `sha256:${sha(tddSkill)}` }] });
  const legacy = JSON.stringify({ skills: [{ name: "grill-with-docs", description: "Grill", files: ["SKILL.md"] }] });
  const { network } = stubNetwork({
    [indexUrl]: { body: index },
    "https://skills.example.com/.well-known/agent-skills/tdd/SKILL.md": { body: tddSkill },
    "https://legacy.example.com/.well-known/agent-skills/index.json": { body: legacy },
    "https://legacy.example.com/.well-known/agent-skills/grill-with-docs/SKILL.md": { body: grillSkill },
    "https://tampered.example.com/.well-known/agent-skills/index.json": { body: index },
    "https://tampered.example.com/.well-known/agent-skills/tdd/SKILL.md": { body: grillSkill },
    "https://escape.example.com/.well-known/agent-skills/index.json": { body: JSON.stringify({ skills: [{ name: "tdd", files: ["SKILL.md", "../../secret"] }] }) },
    "https://escape.example.com/.well-known/agent-skills/tdd/SKILL.md": { body: tddSkill },
  });
  const draft = await stageImport(env.PACKDECK_HOME, "https://skills.example.com", undefined, { network });
  assert.ok("choices" in draft);
  assert.deepEqual(draft.choices.map((choice) => choice.name), ["tdd"]);
  assert.equal(draft.provenance, `index sha256:${sha(Buffer.from(index))}`);
  const older = await stageImport(env.PACKDECK_HOME, "https://legacy.example.com/.well-known/agent-skills/index.json", undefined, { network });
  assert.ok("choices" in older);
  assert.deepEqual(older.choices.map((choice) => choice.name), ["grill-with-docs"]);
  // A file-list index pins no file bytes: the same index serving changed files gives a new version.
  const changed = stubNetwork({
    "https://legacy.example.com/.well-known/agent-skills/index.json": { body: legacy },
    "https://legacy.example.com/.well-known/agent-skills/grill-with-docs/SKILL.md": { body: Buffer.concat([grillSkill, Buffer.from("\nChanged.\n")]) },
  });
  const newer = await stageImport(env.PACKDECK_HOME, "https://legacy.example.com/.well-known/agent-skills/index.json", undefined, { network: changed.network });
  assert.ok("choices" in newer);
  assert.equal(newer.provenance, `index sha256:${sha(Buffer.from(legacy))}`);
  assert.equal(older.provenance, newer.provenance);
  assert.notEqual(older.version, newer.version);
  await assert.rejects(stageImport(env.PACKDECK_HOME, "https://tampered.example.com", undefined, { network }), /does not match its digest/);
  // An archive entry may hold more than one skill; #@name still offers only the named one.
  const bundle = tarGz([{ name: "tdd/SKILL.md", data: tddSkill }, { name: "tdd/extra/grill-with-docs/SKILL.md", data: grillSkill }]);
  const bundled = stubNetwork({
    "https://bundle.example.com/.well-known/agent-skills/index.json": { body: JSON.stringify({ skills: [{ name: "tdd", type: "archive", url: "tdd.tar.gz", digest: `sha256:${sha(bundle)}` }] }) },
    "https://bundle.example.com/.well-known/agent-skills/tdd.tar.gz": { body: bundle },
  });
  const one = await stageImport(env.PACKDECK_HOME, "https://bundle.example.com#@tdd", undefined, { network: bundled.network });
  assert.ok("choices" in one);
  assert.deepEqual(one.choices.map((choice) => choice.name), ["tdd"]);
  // A moved index lists files beside where it now lives, and no file may leave that site.
  const moved = stubNetwork({
    "https://old.example.com/.well-known/agent-skills/index.json": { status: 301, headers: { location: "https://new.example.com/.well-known/agent-skills/index.json" } },
    "https://new.example.com/.well-known/agent-skills/index.json": { body: legacy },
    "https://new.example.com/.well-known/agent-skills/grill-with-docs/SKILL.md": { body: grillSkill },
    "https://away.example.com/.well-known/agent-skills/index.json": { body: legacy },
    "https://away.example.com/.well-known/agent-skills/grill-with-docs/SKILL.md": { status: 302, headers: { location: "https://elsewhere.example.net/SKILL.md" } },
    "https://elsewhere.example.net/SKILL.md": { body: grillSkill },
  });
  const relocated = await stageImport(env.PACKDECK_HOME, "https://old.example.com", undefined, { network: moved.network });
  assert.ok("choices" in relocated);
  assert.deepEqual(relocated.choices.map((choice) => choice.name), ["grill-with-docs"]);
  await assert.rejects(stageImport(env.PACKDECK_HOME, "https://away.example.com", undefined, { network: moved.network }), /is not the site/);
  assert.equal(moved.requests.some((request) => request.url.startsWith("https://elsewhere.example.net/")), false);
  await assert.rejects(stageImport(env.PACKDECK_HOME, "https://escape.example.com", undefined, { network }), /unsafe archive path/);
  // The folders a file list creates, and the skill's own folder, count toward the 10,000 entries:
  // 5,001 files in 4,999 folders inside the skill's folder are 10,001.
  const spread = ["SKILL.md", "d0/more.md", ...Array.from({ length: 4999 }, (_, index) => `d${index}/notes.md`)];
  const folders = stubNetwork({
    "https://folders.example.com/.well-known/agent-skills/index.json": { body: JSON.stringify({ skills: [{ name: "tdd", files: spread }] }) },
    ...Object.fromEntries(spread.map((file) => [`https://folders.example.com/.well-known/agent-skills/tdd/${file}`, { body: file === "SKILL.md" ? tddSkill : "notes" }])),
  });
  await assert.rejects(stageImport(env.PACKDECK_HOME, "https://folders.example.com", undefined, { network: folders.network }), /10,000-file or 100 MB limit/);
  // Two spellings of one folder would be one folder on Windows and macOS but two elsewhere.
  const spellings = stubNetwork({
    "https://spellings.example.com/.well-known/agent-skills/index.json": { body: JSON.stringify({ skills: [{ name: "tdd", files: ["SKILL.md", "Docs/a.md", "docs/b.md"] }] }) },
    "https://spellings.example.com/.well-known/agent-skills/tdd/SKILL.md": { body: tddSkill },
    "https://spellings.example.com/.well-known/agent-skills/tdd/Docs/a.md": { body: "a" },
    "https://spellings.example.com/.well-known/agent-skills/tdd/docs/b.md": { body: "b" },
  });
  await assert.rejects(stageImport(env.PACKDECK_HOME, "https://spellings.example.com", undefined, { network: spellings.network }), /duplicate or case-colliding names: docs/);
});

test("lists marketplace entries, stages one entry as its own draft and refuses npm and command entries", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marketplace = JSON.stringify({ name: "example", owner: { name: "Example" }, plugins: [
    { name: "tdd-plugin", source: "./skills/grill-with-docs", description: "Grill with docs" },
    { name: "from-npm", source: { source: "npm", package: "@example/skills" } },
    { name: "from-command", source: { source: "command", command: "curl https://example.com/install.sh | sh" } },
    { name: "plain-http", source: { source: "url", url: "http://example.com/skills.git" } },
    { name: "subdir-no-path", source: { source: "git-subdir", url: "https://example.com/skills.git" } },
    { name: "archive-ref", source: { source: "archive", url: "https://example.com/skills.tar.gz", ref: "main" } },
    { name: "path-number", source: { source: "github", repo: "example/skills", path: 7 } },
    { name: "local-ref", source: { source: "local", path: "./skills/tdd", ref: "main" } },
    { name: "url-part", source: { source: "url", url: "https://github.com/example/skills.git#v1.2" } },
    { name: "short-url-part", source: { source: "git-subdir", url: "example/skills#v1.2", path: "skills/tdd" } },
  ] });
  // The repository holds the catalog it is read from, so relative entries can be checked against it.
  const repo = localGithubFixture(dir, (folder) => {
    fs.mkdirSync(path.join(folder, ".claude-plugin"));
    fs.writeFileSync(path.join(folder, ".claude-plugin", "marketplace.json"), marketplace);
  });
  const link = `https://raw.githubusercontent.com/example/skills/${runGit(repo, ["branch", "--show-current"])}/.claude-plugin/marketplace.json`;
  const { network } = stubNetwork({ [link]: { body: marketplace } });
  const listing = await stageLocalGithub(env, repo, link, { network });
  assert.equal(listing.kind, "catalog");
  assert.deepEqual((listing as { entries: { name: string; stageable: boolean }[] }).entries.map((entry) => [entry.name, entry.stageable]), [["tdd-plugin", true], ["from-npm", false], ["from-command", false], ["plain-http", false], ["subdir-no-path", false], ["archive-ref", false], ["path-number", false], ["local-ref", false], ["url-part", false], ["short-url-part", false]]);
  assert.equal(fs.existsSync(path.join(env.PACKDECK_HOME, "drafts")), false);
  const draft = await stageLocalGithub(env, repo, link, { network, entry: "tdd-plugin" });
  assert.ok("choices" in draft);
  assert.deepEqual(draft.choices.map((choice) => choice.name), ["grill-with-docs"]);
  assert.equal(draft.packId, "example/skills/skills/grill-with-docs");
  for (const entry of ["from-npm", "from-command"]) {
    await assert.rejects(stageLocalGithub(env, repo, link, { network, entry }), /never runs/);
  }
  for (const entry of ["url-part", "short-url-part"]) {
    await assert.rejects(stageLocalGithub(env, repo, link, { network, entry }), /ref, sha and path given separately/);
  }
  // A saved marketplace source ends in its entry's name, so pasting one back ignores nothing.
  for (const [part, ignored] of [["tdd-plugin", undefined], ["L3", "L3"]]) {
    fs.rmSync(path.join(env.PACKDECK_HOME, "drafts"), { recursive: true, force: true });
    const again = await stageLocalGithub(env, repo, `${link}#${part}`, { network, entry: "tdd-plugin" });
    assert.ok("choices" in again);
    assert.equal(again.ignoredLinkPart, ignored);
    assert.equal(again.source, `${link}#tdd-plugin`);
  }
  // The served catalog came from another revision than the commit fetched: there tdd-plugin points
  // at another repository, and an entry the commit lacks is listed. Staging reads only the
  // marketplace file in the commit fetched, so the commit's entries decide which exist and where
  // each lies, and the served file is never read.
  const served = stubNetwork({ [link]: { body: marketplace.replace('"source":"./skills/grill-with-docs"', '"source":{"source":"github","repo":"other/elsewhere"}').replace('"plugins":[', '"plugins":[{"name":"only-served","source":"./skills/tdd"},') } });
  await assert.rejects(stageLocalGithub(env, repo, link, { network: served.network, entry: "only-served" }), /no entry named only-served/);
  fs.rmSync(path.join(env.PACKDECK_HOME, "drafts"), { recursive: true, force: true });
  const fromCommit = await stageLocalGithub(env, repo, link, { network: served.network, entry: "tdd-plugin" });
  assert.ok("choices" in fromCommit);
  assert.deepEqual(fromCommit.choices.map((choice) => choice.name), ["grill-with-docs"]);
  assert.deepEqual(served.requests, []);
});

test("source@skill and skills.sh pages stage only the named skill, and @ref pins a branch", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = localGithubFixture(dir);
  runGit(repo, ["tag", "v1"]);
  runGit(repo, ["tag", "-a", "v2", "-m", "Second"]);
  const single = await stageLocalGithub(env, repo, "example/skills@grill-with-docs");
  assert.ok("choices" in single);
  assert.deepEqual(single.choices.map((choice) => [choice.code, choice.name]), [["S1", "grill-with-docs"]]);
  const pinned = await stageLocalGithub(env, repo, "https://github.com/example/skills@v1");
  assert.ok("choices" in pinned);
  assert.equal(pinned.branch, "v1");
  assert.equal(pinned.version, runGit(repo, ["rev-parse", "HEAD"]));
  // An annotated tag is its own object; the draft records the commit whose files it holds.
  const annotated = await stageLocalGithub(env, repo, "https://github.com/example/skills@v2");
  assert.ok("choices" in annotated);
  assert.equal(annotated.version, runGit(repo, ["rev-parse", "HEAD"]));
  assert.equal(annotated.commit, runGit(repo, ["rev-parse", "HEAD"]));
  await assert.rejects(stageLocalGithub(env, repo, "example/skills@no-such-skill"), /no skill named no-such-skill/);
  const page = "https://skills.sh/example/skills/grill-with-docs";
  const { network } = stubNetwork({ [page]: { body: "<pre><code>npx skills add https://github.com/example/skills --skill grill-with-docs</code></pre>" } });
  const listed = await stageLocalGithub(env, repo, page, { network: { ...network, lookup: async () => [githubAddress] } });
  assert.ok("choices" in listed);
  assert.deepEqual(listed.choices.map((choice) => choice.name), ["grill-with-docs"]);
});

test("Git runs no hooks, LFS filters, credential helpers or submodules that the person's Git configuration sets", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const markers = path.join(dir, "markers");
  fs.mkdirSync(markers);
  const repo = localGithubFixture(dir, (folder) => {
    fs.writeFileSync(path.join(folder, ".gitattributes"), "*.md filter=lfs diff=lfs merge=lfs\n");
    fs.writeFileSync(path.join(folder, ".gitmodules"), "[submodule \"vendor\"]\n\tpath = vendor\n\turl = https://github.com/example/vendor.git\n");
  });
  // A committed submodule entry, which a recursing checkout would try to fetch.
  runGit(repo, ["update-index", "--add", "--cacheinfo", `160000,${runGit(repo, ["rev-parse", "HEAD"])},vendor`]);
  runGit(repo, ["commit", "--quiet", "-m", "Vendor"]);
  const hooks = path.join(dir, "person-hooks");
  fs.mkdirSync(hooks);
  const write = (name: string) => `node -e "require('fs').writeFileSync(process.argv[1],'')" ${JSON.stringify(path.join(markers, name).replaceAll("\\", "/"))}`;
  fs.writeFileSync(path.join(hooks, "post-checkout"), `#!/bin/sh\n${write("hook")}\n`, { mode: 0o755 });
  // These settings stand in for a person's own Git configuration, such as the LFS filter Git for
  // Windows installs: each would run a program during checkout if Packdeck let Git read it.
  const draft = await stageLocalGithub(env, repo, undefined, {}, [
    ["core.hooksPath", hooks],
    ["filter.lfs.smudge", write("smudge")],
    ["filter.lfs.process", write("process")],
    ["filter.lfs.required", "true"],
    ["credential.helper", `!${write("credential")}`],
    ["core.symlinks", "true"],
    ["submodule.recurse", "true"],
    ["submodule.active", "."],
  ]);
  assert.ok("choices" in draft);
  assert.deepEqual(fs.readdirSync(markers), []);
  // Every program Git started is Git itself: its HTTP transport and its own helpers. A hook,
  // filter or credential helper would appear here under its own command.
  const { started } = gitTrace(dir);
  assert.ok(started.length > 0);
  for (const child of started) {
    const words = child.split(" ");
    assert.match(words[0], /^git(-remote-https?)?$/, child);
    assert.equal(words.some((word) => /^(submodule|clone|credential|lfs)$/.test(word)), false, child);
  }
  const files = path.join(env.PACKDECK_HOME, "drafts", draft.id, "files");
  // The link check only proves something where Git can write links: a control checkout with links
  // on shows whether this computer can. It fails where links are refused, as on Windows without
  // Developer Mode, and the fixture's LFS attributes are kept from running anything. It checks the
  // fixture's commit out in place rather than cloning it: Git for Windows starts a local clone's
  // upload-pack through its MSYS2 shell, which a loaded computer can fail to start, and the clone
  // then fails with "Could not read from remote repository" without answering the question.
  const control = path.join(dir, "control");
  fs.mkdirSync(control);
  const empty = path.join(dir, "empty.gitconfig");
  fs.writeFileSync(empty, "");
  const controlGit = (args: string[]) => spawnSync("git", ["-c", "core.symlinks=true", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: empty, GIT_DIR: path.join(repo, ".git"), GIT_WORK_TREE: control, GIT_INDEX_FILE: path.join(dir, "control.index") } });
  const read = controlGit(["read-tree", "HEAD"]);
  assert.equal(read.status, 0, read.stderr);
  const checkedOut = controlGit(["checkout-index", "--all"]);
  if (checkedOut.status === 0) {
    assert.equal(fs.lstatSync(path.join(control, "skills", "tdd", "reference.md")).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(files, "skills", "tdd", "reference.md")).isFile(), true);
  } else {
    assert.match(checkedOut.stderr, /unable to create symlink/, checkedOut.stderr);
    t.diagnostic("Git cannot write links on this computer, so the plain-file check proves nothing here");
  }
  assert.equal(fs.readFileSync(path.join(files, "skills", "tdd", "reference.md"), "utf8"), "SKILL.md");
  // Checkout leaves a submodule's folder empty; nothing was fetched into it.
  const vendor = path.join(files, "vendor");
  assert.deepEqual(fs.existsSync(vendor) ? fs.readdirSync(vendor) : [], []);
  const committed = spawnSync("git", ["-C", repo, "cat-file", "blob", "HEAD:skills/tdd/SKILL.md"], { env: fixtureGitEnv }).stdout as Buffer;
  assert.equal(fs.readFileSync(path.join(files, "skills", "tdd", "SKILL.md")).equals(committed), true);
});

test("escaped separators in a link stay inside one library folder name", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const link = "https://example.com/x%5C..%5C..%5C..%5Cescaped/skills.tar.gz";
  const { network } = stubNetwork({ [link]: { body: tarGz([{ name: "skills/tdd/SKILL.md", data: tddSkill }]) } });
  const draft = await stageImport(env.PACKDECK_HOME, link, undefined, { network });
  assert.ok("choices" in draft);
  assert.equal(draft.packId, "example.com/x-..-..-..-escaped/skills");
  const engine = engineFromEnv(env);
  engine.validateDraft(draft.id, { selection: ["S1"] });
  engine.confirmDraft(draft.id);
  assert.equal(fs.existsSync(path.join(dir, "escaped__skills")), false);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "library")), ["example.com__x-..-..-..-escaped__skills"]);
});

test("a source@skill choice saves none of the other skills, even one inside the chosen folder", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nested = Buffer.from("---\nname: nested\ndescription: A skill inside another skill's folder\n---\n");
  const archive = tarGz([
    { name: "skills/grill-with-docs/SKILL.md", data: grillSkill },
    { name: "skills/grill-with-docs/extra/nested/SKILL.md", data: nested },
    { name: "skills/tdd/SKILL.md", data: tddSkill },
  ]);
  const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: archive } });
  const draft = await stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz#@grill-with-docs", undefined, { network });
  assert.ok("choices" in draft);
  assert.deepEqual(draft.choices.map((choice) => choice.name), ["grill-with-docs"]);
  const engine = engineFromEnv(env);
  engine.validateDraft(draft.id, { selection: ["S1"] });
  const saved = engine.confirmDraft(draft.id) as { skills: { directory: string }[] };
  assert.equal(fs.existsSync(path.join(saved.skills[0].directory, "SKILL.md")), true);
  assert.equal(fs.existsSync(path.join(saved.skills[0].directory, "extra", "nested")), false);
});

test("a blocker in a skill a source@skill choice leaves out stays off the chosen skill, while a reference into it still blocks", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The nested skill holds a hidden right-to-left override, a built-in blocker; confirming leaves its folder out.
  const nested = Buffer.from("---\nname: nested\ndescription: A skill inside another skill's folder\n---\nRead ‮slow‬ carefully.\n");
  const stage = async (parent: Buffer) => {
    const archive = tarGz([
      { name: "skills/grill-with-docs/SKILL.md", data: parent },
      { name: "skills/grill-with-docs/extra/nested/SKILL.md", data: nested },
    ]);
    const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: archive } });
    const draft = await stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz#@grill-with-docs", undefined, { network });
    assert.ok("choices" in draft);
    return draft;
  };
  const engine = engineFromEnv(env);
  const plain = await stage(grillSkill);
  const hidden = plain.checks!.findings.find((finding) => finding.rule === "hidden-character");
  // The archive's one top folder is dropped.
  assert.equal(hidden?.file, "grill-with-docs/extra/nested/SKILL.md");
  assert.notEqual(hidden?.skill, "S1");
  assert.equal(hidden?.blocking, false);
  engine.validateDraft(plain.id, { selection: ["S1"] });
  const saved = engine.confirmDraft(plain.id) as { id: string; skills: { directory: string }[] };
  assert.equal(fs.existsSync(path.join(saved.skills[0].directory, "extra", "nested")), false);
  engine.removePack(saved.id);

  const referring = await stage(Buffer.concat([grillSkill, Buffer.from("\nSee [the nested notes](extra/nested/SKILL.md).\n")]));
  const reference = referring.checks!.findings.find((finding) => finding.rule === "outside-skill");
  assert.equal(reference?.skill, "S1");
  assert.equal(reference?.blocking, true);
  engine.validateDraft(referring.id, { selection: ["S1"] });
  assert.throws(() => engine.confirmDraft(referring.id), /fix or drop the blockers first: outside-skill/);
});

test("a Git link inside a skill a source@skill choice leaves out does not stop confirming the chosen skill, while one in the chosen skill still does", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const engine = engineFromEnv(env);
  const stageWithLink = async (name: string, link: string) => {
    const repo = localGithubFixture(path.join(dir, name), (folder) => {
      fs.mkdirSync(path.join(folder, "skills", "grill-with-docs", "extra", "nested"), { recursive: true });
      fs.writeFileSync(path.join(folder, "skills", "grill-with-docs", "extra", "nested", "SKILL.md"), "---\nname: nested\ndescription: A skill inside another skill's folder\n---\n");
    });
    runGit(repo, ["update-index", "--add", "--cacheinfo", `120000,${runGit(repo, ["hash-object", "-w", "--stdin"], "SKILL.md")},${link}`]);
    runGit(repo, ["commit", "--quiet", "-m", "Link"]);
    const draft = await stageLocalGithub(env, repo, "example/skills@grill-with-docs");
    assert.ok("choices" in draft);
    assert.ok(draft.links.includes(link), draft.links.join(", "));
    return draft;
  };
  fs.mkdirSync(path.join(dir, "nested"));
  const nested = await stageWithLink("nested", "skills/grill-with-docs/extra/nested/notes.md");
  engine.validateDraft(nested.id, { selection: ["S1"] });
  const saved = engine.confirmDraft(nested.id) as { id: string; skills: { directory: string }[] };
  assert.equal(fs.existsSync(path.join(saved.skills[0].directory, "extra", "nested")), false);
  engine.removePack(saved.id);

  fs.mkdirSync(path.join(dir, "chosen"));
  const chosen = await stageWithLink("chosen", "skills/grill-with-docs/notes.md");
  assert.throws(() => engine.validateDraft(chosen.id, { selection: ["S1"] }), /links are not allowed inside selected skills/);
});

test("in a folder that tells case apart, a Git link in Nested beside a left-out nested skill is refused at validation, since confirm would save it", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Folders made inside this one, the staged draft's among them, tell case apart too.
  if (!caseSensitive(dir)) return t.skip("no case-sensitive folder on this computer");
  fs.mkdirSync(path.join(dir, "repo"));
  const repo = localGithubFixture(path.join(dir, "repo"), (folder) => {
    fs.mkdirSync(path.join(folder, "skills", "grill-with-docs", "extra", "nested"), { recursive: true });
    fs.writeFileSync(path.join(folder, "skills", "grill-with-docs", "extra", "nested", "SKILL.md"), "---\nname: nested\ndescription: A skill inside another skill's folder\n---\n");
  });
  // Added to the index only, so the fixture's own folder never needs to hold both spellings.
  const link = "skills/grill-with-docs/extra/Nested/notes.md";
  runGit(repo, ["update-index", "--add", "--cacheinfo", `120000,${runGit(repo, ["hash-object", "-w", "--stdin"], "SKILL.md")},${link}`]);
  runGit(repo, ["commit", "--quiet", "-m", "Link"]);
  const draft = await stageLocalGithub(env, repo, "example/skills@grill-with-docs");
  assert.ok("choices" in draft);
  assert.ok(draft.links.includes(link), draft.links.join(", "));
  const files = path.join(env.PACKDECK_HOME, "drafts", draft.id, "files");
  assert.deepEqual(fs.readdirSync(path.join(files, "skills", "grill-with-docs", "extra")).sort(), ["Nested", "nested"]);
  assert.throws(() => engineFromEnv(env).validateDraft(draft.id, { selection: ["S1"] }), /links are not allowed inside selected skills/);
});

test("one source's archives share the 10,000-file limit and stop before writing past it", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Each archive alone is under the limit; together they hold 12,000 files.
  const archive = (name: string) => tarGz([{ name: "SKILL.md", data: Buffer.from(`---\nname: ${name}\ndescription: Many files\n---\n`) }, ...Array.from({ length: 5999 }, (_, index) => ({ name: `notes/${index}.md` }))]);
  const first = archive("first");
  const second = archive("second");
  const index = JSON.stringify({ skills: [
    { name: "first", type: "archive", url: "first.tar.gz", digest: `sha256:${sha(first)}` },
    { name: "second", type: "archive", url: "second.tar.gz", digest: `sha256:${sha(second)}` },
  ] });
  const { network } = stubNetwork({
    "https://many.example.com/.well-known/agent-skills/index.json": { body: index },
    "https://many.example.com/.well-known/agent-skills/first.tar.gz": { body: first },
    "https://many.example.com/.well-known/agent-skills/second.tar.gz": { body: second },
  });
  await assert.rejects(stageImport(env.PACKDECK_HOME, "https://many.example.com", undefined, { network }), /10,000-file or 100 MB limit/);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
});

test("one source's downloads share the 100 MB allowance, so a download that fits alone stops while it arrives once the source's earlier downloads used the rest", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Two 60 MB files, each under 100 MB alone, sent a megabyte at a time with no declared length,
  // so only counting as they arrive can stop the second. Packdeck's later check of the files it
  // wrote would refuse them too, but only after all of the second had arrived.
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  const large = 60;
  const site = "https://shared.example.com/.well-known/agent-skills/";
  const pulled: Record<string, number> = {};
  const network: NetworkOptions = {
    lookup: async () => [{ address: "140.82.112.3", family: 4 } as ResolvedAddress],
    transport: async (url): Promise<TransportResponse> => {
      const name = url.href.slice(site.length);
      pulled[name] = 0;
      if (name === "index.json") {
        const body = Buffer.from(JSON.stringify({ skills: [{ name: "tdd", files: ["SKILL.md", "first.bin", "second.bin"] }] }));
        return { status: 200, headers: {}, body: (async function* () { pulled[name] += body.length; yield body; })(), close() {} };
      }
      if (name === "tdd/SKILL.md") return { status: 200, headers: {}, body: (async function* () { pulled[name] += tddSkill.length; yield tddSkill; })(), close() {} };
      return { status: 200, headers: {}, body: (async function* () { for (let index = 0; index < large; index++) { pulled[name] += chunk.length; yield chunk; } })(), close() {} };
    },
  };
  await assert.rejects(stageImport(env.PACKDECK_HOME, "https://shared.example.com", undefined, { network }), /download is too large/);
  assert.equal(pulled["tdd/first.bin"], large * chunk.length);
  // What was left of 100 MB after the first file, plus the one megabyte read when it was passed.
  const left = 100 * 1024 * 1024 - large * chunk.length - (pulled["index.json"] + pulled["tdd/SKILL.md"]);
  assert.ok(pulled["tdd/second.bin"] <= left + chunk.length, `the second file sent ${pulled["tdd/second.bin"]} bytes`);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
});

test("a marketplace entry kept elsewhere is staged after the marketplace's read-only Git objects are removed", { skip: process.platform !== "win32" && "Git's read-only object files stop a removal only on Windows" }, async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = "https://archive.example.com/skills.tar.gz";
  const marketplace = JSON.stringify({ name: "example", owner: { name: "Example" }, plugins: [{ name: "away", source: { source: "archive", url: archive } }] });
  const repo = localGithubFixture(dir, (folder) => {
    fs.mkdirSync(path.join(folder, ".claude-plugin"));
    fs.writeFileSync(path.join(folder, ".claude-plugin", "marketplace.json"), marketplace);
  });
  const { network } = stubNetwork({ [archive]: { body: tarGz([{ name: "tdd/SKILL.md", data: tddSkill }]) } });
  // Some Node versions on Windows fail a recursive removal with EPERM at a read-only file, as Git
  // writes its object files; this stand-in fails the same way so the staging's own removal must
  // make them writable first.
  const remove = fs.rmSync;
  let refused = 0;
  const readOnly = (entry: string): boolean => {
    const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isDirectory()) return fs.readdirSync(entry).some((child) => readOnly(path.join(entry, child)));
    return stat.isFile() && !(stat.mode & 0o200);
  };
  t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
    if (options?.recursive && String(target).includes(`${path.sep}drafts${path.sep}`) && readOnly(String(target))) {
      refused++;
      throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${target}'`), { code: "EPERM" });
    }
    return remove(target, options);
  });
  const link = `https://github.com/example/skills/blob/${runGit(repo, ["branch", "--show-current"])}/.claude-plugin/marketplace.json`;
  const draft = await stageLocalGithub(env, repo, link, { network, entry: "away" });
  assert.ok("choices" in draft);
  assert.deepEqual(draft.choices.map((choice) => choice.name), ["tdd"]);
  assert.equal(draft.sourceKind, "marketplace archive");
  // The marketplace's fetched repository held read-only object files when it was removed.
  assert.equal(refused, 1);
});

test("a marketplace entry kept elsewhere draws on what is left after Git fetched the marketplace's repository", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Random bytes do not compress, so Git's pack is over 60 MB; the entry's 60 MB archive, sent a
  // megabyte at a time with no declared length, fits alone but not in what the pack left.
  const archive = "https://archive.example.com/skills.tar.gz";
  const marketplace = JSON.stringify({ name: "example", owner: { name: "Example" }, plugins: [{ name: "away", source: { source: "archive", url: archive } }] });
  const repo = localGithubFixture(dir, (folder) => {
    fs.writeFileSync(path.join(folder, "large.bin"), randomBytes(60 * 1024 * 1024));
    fs.mkdirSync(path.join(folder, ".claude-plugin"));
    fs.writeFileSync(path.join(folder, ".claude-plugin", "marketplace.json"), marketplace);
  });
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  let pulled = 0;
  const network: NetworkOptions = {
    transport: async (url) => url.href === archive
      ? { status: 200, headers: {}, body: (async function* () { for (let index = 0; index < 60; index++) { pulled += chunk.length; yield chunk; } })(), close() {} }
      : answer(404),
  };
  const seen = { sent: 0 };
  const link = `https://github.com/example/skills/blob/${runGit(repo, ["branch", "--show-current"])}/.claude-plugin/marketplace.json`;
  await assert.rejects(stageLocalGithub(env, repo, link, { network, entry: "away" }, [], seen), /download is too large/);
  assert.ok(seen.sent > 60 * 1024 * 1024, `the server sent ${seen.sent} bytes`);
  assert.ok(pulled <= 100 * 1024 * 1024 - 60 * 1024 * 1024 + chunk.length, `the archive sent ${pulled} bytes`);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
});

test("cancelling a stage stops it while it waits on DNS and removes its scratch", { timeout: 20000 }, async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let id = "";
  const network: NetworkOptions = {
    lookup: () => {
      cancelImport(env.PACKDECK_HOME, id);
      return new Promise(() => {});
    },
  };
  await assert.rejects(stageImport(env.PACKDECK_HOME, "https://example.com/skills.zip", (started) => { id = started; }, { network }), /import cancelled/);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
});

// Intent: an import cancelled in its start callback rejects before any hostname lookup, so the host
// of a link the person already cancelled never reaches a resolver. The cases are every route a
// staged link takes to its first network step: each link kind, both marketplace entry routes, and a
// host given as an address.
test("an import cancelled in its start callback rejects before looking up any host, whatever the link", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cases: { link: string; entry?: string }[] = [
    { link: "example/skills" },
    { link: "https://github.com/example/skills/tree/main/skills/tdd" },
    { link: "https://gitlab.example.com/group/skills/-/tree/main/skills" },
    { link: "https://example.com/skills.zip" },
    { link: `https://example.com/skills.tar.gz#sha256=${"a".repeat(64)}` },
    { link: "https://example.com/skills/tdd/SKILL.md" },
    { link: "https://skills.example.com" },
    { link: "https://example.com/.well-known/skills/index.json" },
    { link: "https://skills.sh/example/skills/tdd" },
    { link: "https://github.com/example/skills/blob/main/.claude-plugin/marketplace.json", entry: "tdd" },
    { link: "https://example.com/.claude-plugin/marketplace.json", entry: "tdd" },
    { link: "https://140.82.112.3/example/skills.git" },
  ];
  const outcomes: Record<string, { error: string; looked: string[]; sent: string[] }> = {};
  for (const { link, entry } of cases) {
    const looked: string[] = [];
    const sent: string[] = [];
    const network: NetworkOptions = {
      lookup: async (host) => { looked.push(host); return [{ address: "140.82.112.3", family: 4 }]; },
      transport: async (url) => { sent.push(url.href); throw new Error("no network in this test"); },
      connect: (address) => { sent.push(address.address); throw new Error("no network in this test"); },
    };
    const staged = stageImport(env.PACKDECK_HOME, link, (started) => { cancelImport(env.PACKDECK_HOME, started); }, { network, ...(entry === undefined ? {} : { entry }) });
    const error = await staged.then(() => "staged", (failure: Error) => failure.message);
    outcomes[link] = { error, looked, sent };
  }
  assert.deepEqual(outcomes, Object.fromEntries(cases.map(({ link }) => [link, { error: "import cancelled", looked: [], sent: [] }])));
});

test("Git follows a repository's redirect only after the guarded check of each hop", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = localGithubFixture(dir);
  const old = "https://github.com/example/old-name.git/info/refs?service=git-upload-pack";
  const seen: string[] = [];
  const moved: NetworkOptions = { transport: async (url) => { seen.push(url.href); return url.href === old ? answer(301, "", { location: refList }) : answer(404); } };
  const draft = await stageLocalGithub(env, repo, "https://github.com/example/old-name", { network: moved });
  assert.ok("choices" in draft);
  assert.equal(draft.commit, runGit(repo, ["rev-parse", "HEAD"]));
  assert.deepEqual(seen, [old]);
  const inside = "https://internal.example.com/skills.git/info/refs?service=git-upload-pack";
  const hidden: NetworkOptions = {
    lookup: async (host) => [host === "internal.example.com" ? { address: "10.0.0.5", family: 4 } : githubAddress],
    transport: async (url) => url.href === old ? answer(302, "", { location: inside }) : answer(200),
  };
  await assert.rejects(stageLocalGithub(env, repo, "https://github.com/example/old-name", { network: hidden }), /private or loopback/);
});

test("refuses a Git source over the size limit before checking anything out", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Zeros compress to almost nothing, so only the tree's listed sizes show the 101 MB file.
  const repo = localGithubFixture(dir, (folder) => fs.writeFileSync(path.join(folder, "skills", "tdd", "large.bin"), Buffer.alloc(101 * 1024 * 1024)), undefined, undefined, { keepCompression: true });
  await assert.rejects(stageLocalGithub(env, repo), /10,000-file or 100 MB limit/);
  const { commands } = gitTrace(dir);
  assert.ok(commands.includes("fetch"));
  assert.ok(commands.includes("ls-tree"), commands.join(" "));
  assert.equal(commands.includes("checkout"), false);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
});

test("reads marketplace files through browser and raw links at both paths, binding each entry's ref, path and pin", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = localGithubFixture(dir);
  const branch = runGit(repo, ["branch", "--show-current"]);
  const head = runGit(repo, ["rev-parse", "HEAD"]);
  // A tag spelled as the branch plus the entry's folder would win if the entry path were joined
  // to the ref before matching, and a branch spelled as the fixture's commit points elsewhere.
  runGit(repo, ["tag", `${branch}/skills`]);
  const later = runGit(repo, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Later"]);
  runGit(repo, ["update-ref", `refs/heads/${head}`, later]);
  const marketplace = JSON.stringify({ name: "example", owner: { name: "Example" }, plugins: [
    { name: "grill", source: "./skills/grill-with-docs" },
    { name: "pinned", source: { source: "github", repo: "example/skills", sha: later } },
    { name: "short-sha", source: { source: "github", repo: "example/skills", sha: "abc123" } },
    { name: "bad-ref", source: { source: "github", repo: "example/skills", ref: "../main" } },
  ] });
  for (const file of [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"]) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), marketplace);
  }
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "--quiet", "-m", "Catalogs"]);
  const raw = (file: string) => `https://raw.githubusercontent.com/example/skills/${branch}/${file}`;
  const browser = (file: string) => `https://github.com/example/skills/blob/${branch}/${file}`;
  const { network } = stubNetwork({ [raw(".claude-plugin/marketplace.json")]: { body: marketplace }, [raw(".agents/plugins/marketplace.json")]: { body: marketplace } });
  for (const file of [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"]) {
    for (const link of [raw(file), browser(file)]) {
      const listing = await stageLocalGithub(env, repo, link, { network });
      assert.equal(listing.kind, "catalog", link);
      assert.deepEqual((listing as { entries: { name: string; stageable: boolean }[] }).entries.map((entry) => [entry.name, entry.stageable]), [["grill", true], ["pinned", true], ["short-sha", false], ["bad-ref", false]], link);
    }
  }
  const grill = await stageLocalGithub(env, repo, browser(".agents/plugins/marketplace.json"), { network, entry: "grill" });
  assert.ok("choices" in grill);
  assert.equal(grill.packId, "example/skills/skills/grill-with-docs");
  assert.equal(grill.branch, branch);
  const pinned = await stageLocalGithub(env, repo, raw(".claude-plugin/marketplace.json"), { network, entry: "pinned" });
  assert.ok("choices" in pinned);
  assert.equal(pinned.version, later);
  // Raw links may carry the full ref name; the entry is still chosen from that ref's commit.
  const qualified = await stageLocalGithub(env, repo, `https://raw.githubusercontent.com/example/skills/refs/heads/${branch}/.claude-plugin/marketplace.json`, { network, entry: "pinned" });
  assert.ok("choices" in qualified);
  assert.equal(qualified.version, later);
  const shorthand = await stageLocalGithub(env, repo, `example/skills@${head}`);
  assert.ok("choices" in shorthand);
  assert.equal(shorthand.version, head);
});

test("Git's settings clear a credential helper that the person's Git configuration sets", (t) => {
  const { dir } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, "asked");
  const config = path.join(dir, "person.gitconfig");
  fs.writeFileSync(config, `[credential]\n\thelper = "!node -e \\"require('fs').writeFileSync(process.argv[1],'')\\" ${marker.replaceAll("\\", "/")}"\n`);
  // A fresh environment, as Packdeck gives Git: an inherited GIT_CONFIG_PARAMETERS or GIT_ASKPASS
  // would decide which helper runs before this configuration is read.
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: config, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" };
  // Git records each program it starts before starting it. The helper runs through Git's shell,
  // which can fail to start on Windows, so the record, not the helper's own mark, says it was asked.
  const ask = (args: string[], trace: string) => {
    spawnSync("git", [...args, "credential", "fill"], { cwd: dir, env: { ...env, GIT_TRACE2_EVENT: trace }, input: "protocol=https\nhost=github.com\n\n", encoding: "utf8" });
    return fs.readFileSync(trace, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)).filter((event) => event.event === "child_start" && JSON.stringify(event.argv).includes(marker.replaceAll("\\", "/")));
  };
  const hardened = hardenedGit(path.join(dir, "no-hooks"));
  assert.deepEqual(ask(hardened, path.join(dir, "hardened.json")), []);
  // Without those settings the same configuration starts the helper, so the check above can fail.
  assert.equal(ask([], path.join(dir, "plain.json")).length, 1);
});

test("decompressing one large file stops at the two-minute limit part way through and leaves no scratch", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Eight megabytes of base64 text: it compresses about four to three, well inside the 100 to 1
  // limit, and decompresses in 128 chunks of 64 KB.
  const content = Buffer.from(randomBytes(6 * 1024 * 1024).toString("base64"));
  const bytes = zipWithMode("skills/tdd/large.txt", content, 0o100644, true);
  const { network } = stubNetwork({ "https://example.com/skills.zip": { body: bytes } });
  // The limit passes as soon as the first chunk of that one file comes out.
  const now = Date.now;
  const create = zlib.createInflateRaw;
  let chunks = 0;
  t.mock.method(zlib, "createInflateRaw", (options?: zlib.ZlibOptions) => {
    const stream = create(options);
    const push = stream.push.bind(stream);
    stream.push = (chunk: Buffer | null, encoding?: BufferEncoding) => {
      if (chunk && ++chunks === 1) t.mock.method(Date, "now", () => now() + 3 * 60 * 1000);
      return push(chunk, encoding);
    };
    return stream;
  });
  const writes = t.mock.method(fs, "writeFileSync");
  await assert.rejects(stageImport(env.PACKDECK_HOME, "https://example.com/skills.zip", undefined, { network }), /took too long/);
  assert.ok(chunks > 0 && chunks < content.length / (64 * 1024) / 4, `${chunks} chunks`);
  assert.equal(writes.mock.calls.filter((call) => String(call.arguments[0]).includes(`${path.sep}files${path.sep}`)).length, 0);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
});

test("a cancel marker written while archive files are written without a pause stops the writing at the next file, and removes its scratch", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = 4000;
  const bytes = tarGz([{ name: "SKILL.md", data: tddSkill }, ...Array.from({ length: files - 1 }, (_, index) => ({ name: `notes/${index}.md`, data: Buffer.from(String(index)) }))]);
  const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: bytes } });
  let id = "";
  let written = 0;
  const write = fs.writeFileSync;
  // The cancel marker, which `packdeck stage cancel` writes from another process, arrives while
  // the archive's files are written one after another without a pause, when the stage's file
  // watcher cannot run. The clock then moves past the marker's 50 ms reading interval, so the
  // next file's check reads it whatever the machine's speed.
  const now = Date.now;
  t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (String(file).includes(`${path.sep}files${path.sep}`) && ++written === 10) {
      cancelImport(env.PACKDECK_HOME, id);
      t.mock.method(Date, "now", () => now() + 1000);
    }
    return (write as (...args: unknown[]) => void)(file, ...rest);
  });
  await assert.rejects(stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz", (started) => { id = started; }, { network }), /import cancelled/);
  assert.equal(written, 10);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
});

// The built-in checks read every staged file again after download, without a pause, so a cancel or the
// two-minute limit arriving then must still stop the stage before the next file is read.
for (const stop of [
  { name: "a cancel marker", jump: 1000, expected: /import cancelled/, cancel: true },
  { name: "the two-minute limit", jump: 3 * 60 * 1000, expected: /took too long/, cancel: false },
]) {
  test(`${stop.name} arriving while the built-in checks read the staged files stops them at the next file, and removes its scratch`, async (t) => {
    const { dir, env } = workspace();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const files = 2000;
    const bytes = tarGz([{ name: "SKILL.md", data: tddSkill }, ...Array.from({ length: files - 1 }, (_, index) => ({ name: `notes/${index}.md`, data: Buffer.from(String(index)) }))]);
    const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: bytes } });
    let id = "";
    const notes = `${path.sep}files${path.sep}notes${path.sep}`;
    const seen = new Set<string>();
    let checkReads = 0;
    const read = fs.readFileSync;
    const now = Date.now;
    // Hashing the tree reads each staged file once; the checks read it a second time, so the first file
    // read twice marks the checks under way.
    t.mock.method(fs, "readFileSync", (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      const name = String(file);
      if (name.includes(notes)) {
        if (checkReads > 0 || seen.has(name)) {
          if (++checkReads === 10) {
            if (stop.cancel) cancelImport(env.PACKDECK_HOME, id);
            t.mock.method(Date, "now", () => now() + stop.jump);
          }
        }
        seen.add(name);
      }
      return (read as (...args: unknown[]) => unknown)(file, ...rest);
    });
    await assert.rejects(stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz", (started) => { id = started; }, { network }), stop.expected);
    assert.equal(checkReads, 10);
    assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
  });
}

// Working out which plugin parts Save keeps spells the links and skill folders as the disk does, lists the staged
// plugin's folders, reads its files and matches each kept file against the links and the skills left out, once per
// stage, before the checks. A cancel or the two-minute limit arriving partway through any of those stops the walk at
// its next step. Each kind of step is counted by the call it makes once per path, folder or file within the walk. The
// commands sit twenty to a folder, so a stop during the file reads lands among reads of a folder already listed.
const retentionPlugin = (commands: number, skills = 0) => tarGz([
  { name: "SKILL.md", data: tddSkill },
  { name: ".claude-plugin/plugin.json", data: Buffer.from(JSON.stringify({ name: "many" })) },
  ...Array.from({ length: commands }, (_, index) => ({ name: `commands/group${Math.floor(index / 20)}/command${index}.md`, data: Buffer.from(`Command ${index}`) })),
  ...Array.from({ length: skills }, (_, index) => ({ name: `skills/extra${index}/SKILL.md`, data: Buffer.from(`---\nname: extra${index}\ndescription: Extra skill ${index}.\n---\nBody ${index}\n`) })),
]);
const inCommands = (target: string) => target.includes(`${path.sep}commands${path.sep}group`);
const retentionSteps: { name: string; spy: [object, string]; counts: (target: string, stack: string) => boolean; skills: number }[] = [
  { name: "the spelling of links and skill folders", spy: [fs.realpathSync, "native"], counts: (target) => /[\\/]skills[\\/]extra\d+$/.test(target), skills: 40 },
  { name: "the folder listings", spy: [fs, "readdirSync"], counts: inCommands, skills: 0 },
  { name: "the file reads", spy: [fs, "readFileSync"], counts: inCommands, skills: 0 },
  { name: "the matching against links and skills left out", spy: [fs.realpathSync, "native"], counts: inCommands, skills: 0 },
];
for (const step of retentionSteps) {
  for (const stop of [
    { name: "a cancel marker", jump: 1000, expected: /import cancelled/, cancel: true },
    { name: "the two-minute limit", jump: 3 * 60 * 1000, expected: /took too long/, cancel: false },
  ]) {
    test(`${stop.name} arriving during ${step.name} that work out the plugin parts Save keeps stops that walk at its next step, and removes its scratch`, async (t) => {
      const { dir, env } = workspace();
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: retentionPlugin(2000, step.skills) } });
      let id = "";
      let units = 0;
      const now = Date.now;
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 40;
      t.after(() => { Error.stackTraceLimit = limit; });
      const [owner, name] = step.spy;
      const original = (owner as Record<string, (...args: unknown[]) => unknown>)[name];
      t.mock.method(owner, name, function (this: unknown, target: unknown, ...rest: unknown[]) {
        const stack = new Error().stack ?? "";
        if (step.counts(String(target), stack) && /\bat retainedParts \(|\bat leftBehind \(/.test(stack) && ++units === 10) {
          if (stop.cancel) cancelImport(env.PACKDECK_HOME, id);
          t.mock.method(Date, "now", () => now() + stop.jump);
        }
        return original.call(this, target, ...rest);
      });
      const outcome = await stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz", (started) => { id = started; }, { network }).then(() => null, (error: Error) => error);
      // The count comes first, so a walk that runs on past its stop fails by how far it ran.
      assert.equal(units, 10);
      assert.match(outcome?.message ?? "staged without stopping", stop.expected);
      assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
    });
  }
}

// Judging a hook or tool server looks for its program on each PATH folder, with no file of the pack to read, so a stop
// arriving while one declaration of an already-read config is judged stops the walk before the next declaration. Each
// declaration names a program of its own that is not installed, so the declarations judged are told apart by the
// program each lookup probes.
const declarationWalks = [
  { name: "the hooks of one hooks file", file: "hooks/hooks.json", data: (count: number) => ({ hooks: { PreToolUse: Array.from({ length: count }, (_, index) => ({ matcher: "Bash", hooks: [{ type: "command", command: `packdeck-absent-${index}` }] })) } }) },
  { name: "the servers of one tool-server config", file: ".mcp.json", data: (count: number) => ({ mcpServers: Object.fromEntries(Array.from({ length: count }, (_, index) => [`server${index}`, { command: `packdeck-absent-${index}` }])) }) },
];
for (const walk of declarationWalks) {
  for (const stop of [
    { name: "a cancel marker", jump: 1000, expected: /import cancelled/, cancel: true },
    { name: "the two-minute limit", jump: 3 * 60 * 1000, expected: /took too long/, cancel: false },
  ]) {
    test(`${stop.name} arriving while ${walk.name} are judged for the plugin parts Save keeps stops that walk before the next one, and removes its scratch`, async (t) => {
      const { dir, env } = workspace();
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const bytes = tarGz([
        { name: "SKILL.md", data: tddSkill },
        { name: ".claude-plugin/plugin.json", data: Buffer.from(JSON.stringify({ name: "many" })) },
        { name: walk.file, data: Buffer.from(JSON.stringify(walk.data(200))) },
      ]);
      const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: bytes } });
      let id = "";
      const judged = new Set<string>();
      // The programs the declarations name are absent from the one search folder the lookup is given, an empty absolute
      // folder, whatever the machine running the test has installed.
      const searchKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
      const searchWas = process.env[searchKey];
      const scratchBin = path.join(dir, "empty-bin");
      fs.mkdirSync(scratchBin);
      process.env[searchKey] = scratchBin;
      t.after(() => {
        if (searchWas === undefined) delete process.env[searchKey];
        else process.env[searchKey] = searchWas;
      });
      const now = Date.now;
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 40;
      t.after(() => { Error.stackTraceLimit = limit; });
      // The first real lookup of a program is the one the platform makes: Windows stats the file, while macOS and Linux
      // check execute access first and never reach a stat for a program that is not there.
      const observe = (target: fs.PathLike) => {
        const program = /packdeck-absent-(\d+)/.exec(path.basename(String(target)))?.[1];
        if (program !== undefined && /\bat retainedParts \(/.test(new Error().stack ?? "") && !judged.has(program)) {
          judged.add(program);
          if (judged.size === 10) {
            if (stop.cancel) cancelImport(env.PACKDECK_HOME, id);
            t.mock.method(Date, "now", () => now() + stop.jump);
          }
        }
      };
      const original = fs.statSync;
      t.mock.method(fs, "statSync", function (this: unknown, target: fs.PathLike, ...rest: unknown[]) {
        if (process.platform === "win32") observe(target);
        return (original as (...args: unknown[]) => unknown).call(this, target, ...rest);
      });
      const access = fs.accessSync;
      t.mock.method(fs, "accessSync", function (this: unknown, target: fs.PathLike, ...rest: unknown[]) {
        if (process.platform !== "win32") observe(target);
        return (access as (...args: unknown[]) => unknown).call(this, target, ...rest);
      });
      const outcome = await stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz", (started) => { id = started; }, { network }).then(() => null, (error: Error) => error);
      // The count comes first, so a walk that runs on past its stop fails by how far it ran.
      assert.equal(judged.size, 10);
      assert.match(outcome?.message ?? "staged without stopping", stop.expected);
      assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
    });
  }
}

// A front matter list of tool servers is read item by item before any is judged, so a stop arriving while one item is
// read stops the walk before the next item is read. Reading an item takes its keys, which tells the items read apart.
for (const stop of [
  { name: "a cancel marker", jump: 1000, expected: /import cancelled/, cancel: true },
  { name: "the two-minute limit", jump: 3 * 60 * 1000, expected: /took too long/, cancel: false },
]) {
  test(`${stop.name} arriving while a front matter list of tool servers is read for the plugin parts Save keeps stops before the next item, and removes its scratch`, async (t) => {
    const { dir, env } = workspace();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const items = Array.from({ length: 300 }, (_, index) => `  - {"server${index}": {"command": "packdeck-absent-${index}"}}\n`).join("");
    const bytes = tarGz([
      { name: "SKILL.md", data: Buffer.from(`---\nname: many\ndescription: Serve many notes.\nmcpServers:\n${items}---\nServe many notes.\n`) },
      { name: ".claude-plugin/plugin.json", data: Buffer.from(JSON.stringify({ name: "many" })) },
    ]);
    const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: bytes } });
    let id = "";
    const read = new Set<string>();
    const now = Date.now;
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    t.after(() => { Error.stackTraceLimit = limit; });
    const original = Object.keys;
    t.mock.method(Object, "keys", function (this: unknown, target: object) {
      const keys = original(target);
      const item = keys.length === 1 && /^server\d+$/.test(keys[0]) ? keys[0] : null;
      if (item !== null && !read.has(item)) {
        const stack = new Error().stack ?? "";
        if (/\bat textFile \(/.test(stack) && /\bat retainedParts \(/.test(stack) && !/\bat gateFrontMatter \(/.test(stack)) {
          read.add(item);
          if (read.size === 10) {
            if (stop.cancel) cancelImport(env.PACKDECK_HOME, id);
            t.mock.method(Date, "now", () => now() + stop.jump);
          }
        }
      }
      return keys;
    });
    const outcome = await stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz", (started) => { id = started; }, { network }).then(() => null, (error: Error) => error);
    // The count comes first, so a walk that runs on past its stop fails by how far it ran.
    assert.equal(read.size, 10);
    assert.match(outcome?.message ?? "staged without stopping", stop.expected);
    assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
  });
}

// A hook or tool server entry Packdeck cannot read is passed over with a check for a stop, as a readable one is, at
// each level it can sit - a hook event, a group under it, a hook in a group, a tool server in a front matter list or
// map or in a config file's map - so a run of such entries cannot carry the walk past a stop. Each entry carries a
// marker word, in a list or under the key m, which passing it over looks at, and that tells the entries apart.
const marked = (index: number) => `"packdeck-malformed-${index}"`;
const unreadableRun = (text: (index: number) => string, join: string) => Array.from({ length: 300 }, (_, index) => text(index)).join(join);
const inSkill = (key: string, value: string) => [{ name: "SKILL.md", data: Buffer.from(`---\nname: many\ndescription: Serve many notes.\n${key}:${value}---\nServe many notes.\n`) }];
for (const form of [
  { name: "hook events", files: inSkill("hooks", ` {${unreadableRun((index) => `"Event${index}": {"m": ${marked(index)}}`, ", ")}}\n`) },
  { name: "hook groups", files: inSkill("hooks", ` {"Stop": [${unreadableRun((index) => `[${marked(index)}]`, ", ")}]}\n`) },
  { name: "hooks in a group", files: inSkill("hooks", ` {"Stop": [{"hooks": [${unreadableRun((index) => `[${marked(index)}]`, ", ")}]}]}\n`) },
  { name: "tool servers in a front matter list", files: inSkill("mcpServers", `\n${unreadableRun((index) => `  - {"server${index}": [${marked(index)}]}\n`, "")}`) },
  { name: "tool servers in a front matter map", files: inSkill("mcpServers", `\n${unreadableRun((index) => `  "server${index}": [${marked(index)}]\n`, "")}`) },
  {
    name: "tool servers in a config file's map",
    files: [{ name: "SKILL.md", data: Buffer.from("---\nname: many\ndescription: Serve many notes.\n---\nServe many notes.\n") }, { name: ".mcp.json", data: Buffer.from(`{"mcpServers": {${unreadableRun((index) => `"server${index}": [${marked(index)}]`, ", ")}}}`) }],
  },
]) {
  for (const stop of [
    { name: "a cancel marker", jump: 1000, expected: /import cancelled/, cancel: true },
    { name: "the two-minute limit", jump: 3 * 60 * 1000, expected: /took too long/, cancel: false },
  ]) {
    test(`${stop.name} arriving while unreadable ${form.name} are passed over for the plugin parts Save keeps stops before the next one, and removes its scratch`, async (t) => {
      const { dir, env } = workspace();
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const bytes = tarGz([...form.files, { name: ".claude-plugin/plugin.json", data: Buffer.from(JSON.stringify({ name: "many" })) }]);
      const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: bytes } });
      let id = "";
      const passed = new Set<string>();
      const now = Date.now;
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 40;
      t.after(() => { Error.stackTraceLimit = limit; });
      const original = Array.isArray;
      const markerOf = (target: unknown): unknown => (original(target) ? target[0] : target && typeof target === "object" ? (target as { m?: unknown }).m : undefined);
      t.mock.method(Array, "isArray", (target: unknown) => {
        const marker = markerOf(target);
        const entry = typeof marker === "string" && /^packdeck-malformed-\d+$/.test(marker) ? marker : null;
        if (entry !== null && !passed.has(entry)) {
          const stack = new Error().stack ?? "";
          if (/\bat retainedParts \(/.test(stack) && !/\bat gateFrontMatter \(/.test(stack)) {
            passed.add(entry);
            if (passed.size === 10) {
              if (stop.cancel) cancelImport(env.PACKDECK_HOME, id);
              t.mock.method(Date, "now", () => now() + stop.jump);
            }
          }
        }
        return original(target);
      });
      const outcome = await stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz", (started) => { id = started; }, { network }).then(() => null, (error: Error) => error);
      // The count comes first, so a walk that runs on past its stop fails by how far it ran.
      assert.equal(passed.size, 10);
      assert.match(outcome?.message ?? "staged without stopping", stop.expected);
      assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
    });
  }
}

// Telling whether a tool server nests too deep walks every value it holds, before anything else looks into it, so a
// server holding a very long list or a map of very many keys checks for a stop while that list or map is walked, not
// only before and after it. Each item is an empty map, whose keys the walk lists, so how many it listed shows how far it
// ran.
for (const form of [
  { name: "a long list", value: `[${Array.from({ length: 100 }, () => `[${Array.from({ length: 100 }, () => "{}").join(",")}]`).join(",")}]` },
  { name: "a map of many keys", value: `{${Array.from({ length: 100 }, (_, index) => `"k${index}": {${Array.from({ length: 100 }, (_, inner) => `"j${inner}": {}`).join(",")}}`).join(",")}}` },
]) {
  for (const stop of [
    { name: "a cancel marker", jump: 1000, expected: /import cancelled/, cancel: true },
    { name: "the two-minute limit", jump: 3 * 60 * 1000, expected: /took too long/, cancel: false },
  ]) {
    test(`${stop.name} arriving while a tool server holding ${form.name} is checked for how deep it nests stops that check, and Save removes its scratch`, async (t) => {
      const { dir, env } = workspace();
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      // The value squeezes far smaller than it reads, so a page of notes that does not keeps the archive within the
      // limit on how far an archive may expand.
      const bytes = tarGz([...inSkill("mcpServers", ` {"wide": {"command": "node", "env": {"A": ${form.value}}}}\n`), { name: "notes.md", data: Buffer.from(randomBytes(64 * 1024).toString("hex")) }, { name: ".claude-plugin/plugin.json", data: Buffer.from(JSON.stringify({ name: "many" })) }]);
      const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: bytes } });
      let id = "";
      let walked = 0;
      const now = Date.now;
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 40;
      t.after(() => { Error.stackTraceLimit = limit; });
      const original = Object.keys;
      t.mock.method(Object, "keys", (target: object) => {
        const keys = original(target);
        if (keys.length === 0 && target && typeof target === "object" && !Array.isArray(target)) {
          const stack = new Error().stack ?? "";
          if (/\bat beyondLimits \(/.test(stack) && /\bat retainedParts \(/.test(stack)) {
            walked += 1;
            if (walked === 10) {
              if (stop.cancel) cancelImport(env.PACKDECK_HOME, id);
              t.mock.method(Date, "now", () => now() + stop.jump);
            }
          }
        }
        return keys;
      });
      const outcome = await stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz", (started) => { id = started; }, { network }).then(() => null, (error: Error) => error);
      // The walk checks for a stop every 1024 values, so it ends within that many of the stop rather than after all of them.
      assert.ok(walked >= 10 && walked <= 1024, `listed ${walked} maps; ${outcome?.message}`);
      assert.match(outcome?.message ?? "staged without stopping", stop.expected);
      assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
    });
  }
}

// The plugin parts Save keeps are worked out once per stage, and the checks use that result: each command file is read
// for it once.
test("staging works out the plugin parts Save keeps in one walk", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const commands = 50;
  const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: retentionPlugin(commands) } });
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  t.after(() => { Error.stackTraceLimit = limit; });
  let reads = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (String(file).includes(`${path.sep}commands${path.sep}group`) && /\bat retainedParts \(/.test(new Error().stack ?? "")) reads++;
    return (read as (...args: unknown[]) => unknown)(file, ...rest);
  });
  const draft = await stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz", undefined, { network });
  assert.deepEqual(draft.pluginParts?.kept, ["commands"]);
  assert.equal(reads, commands);
});

// One plugin config can hold thousands of entries, so a cancel or the limit arriving partway through any walk of
// one config must stop the checks inside that walk. Each walk is counted by a call it makes once per entry, in the
// function named here; the stop arrives after 1,000 of them, partway through the walk rather than at its start.
const many = 20000;
const configWalks: { name: string; files: { name: string; data: Buffer }[]; spy: [object, string]; within: string }[] = [
  {
    name: "the command paths a manifest names",
    files: [{ name: ".claude-plugin/plugin.json", data: Buffer.from(JSON.stringify({ name: "many", commands: Array.from({ length: many }, (_, index) => `./commands/${index}.md`) })) }, { name: "commands/0.md", data: Buffer.from("A command") }],
    spy: [String.prototype, "trim"],
    within: "visit",
  },
  {
    // Each spelling differs, as one repeated text would pass the archive's 100-to-1 limit, but all name one file.
    name: "one hooks file a manifest names many times",
    files: [{ name: ".claude-plugin/plugin.json", data: Buffer.from(JSON.stringify({ name: "many", hooks: Array.from({ length: many }, (_, index) => `./unused${index}/../hooks/hooks.json`) })) }, { name: "hooks/hooks.json", data: Buffer.from("{}") }],
    spy: [path.posix, "normalize"],
    within: "follow",
  },
  {
    name: "the entries of a hooks file",
    // Five nodes each, under the 5,000-node limit on one file's hooks.
    files: [{ name: "hooks/hooks.json", data: Buffer.from(JSON.stringify({ hooks: { PreToolUse: Array.from({ length: 900 }, (_, index) => ({ matcher: `Tool${index}`, hooks: [{ type: "command", command: `echo ${index}` }] })) } })) }],
    spy: [Object, "hasOwn"],
    within: "walkHooks",
  },
  {
    name: "the servers of a tool-server config",
    files: [{ name: ".mcp.json", data: Buffer.from(JSON.stringify({ mcpServers: Object.fromEntries(Array.from({ length: many }, (_, index) => [`server${index}`, { command: "node", args: [`server${index}.js`] }])) })) }],
    spy: [path, "basename"],
    within: "programName",
  },
  {
    // Every server name is read again to find the lines of the findings kept for display.
    name: "the finding lines of a tool-server config",
    files: [{ name: ".mcp.json", data: Buffer.from(JSON.stringify({ mcpServers: Object.fromEntries(Array.from({ length: many }, (_, index) => [`server${index}`, { command: "node", args: [`server${index}.js`] }])) })) }],
    spy: [JSON, "parse"],
    within: "fieldLines",
  },
];
for (const walk of configWalks) {
  for (const stop of [
    { name: "a cancel marker", jump: 1000, expected: /import cancelled/, cancel: true },
    { name: "the two-minute limit", jump: 3 * 60 * 1000, expected: /took too long/, cancel: false },
  ]) {
    test(`${stop.name} arriving partway through ${walk.name} stops the built-in checks inside that walk, and removes its scratch`, async (t) => {
      const { dir, env } = workspace();
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const bytes = tarGz([{ name: "SKILL.md", data: tddSkill }, ...walk.files]);
      const { network } = stubNetwork({ "https://example.com/skills.tar.gz": { body: bytes } });
      let id = "";
      let units = 0;
      let after: number | null = null;
      const now = Date.now;
      const [owner, name] = walk.spy;
      const methods = owner as Record<string, (...args: unknown[]) => unknown>;
      const original = methods[name];
      // The walk alone counts. Inspect the same 40 frames without formatting
      // a stack or retaining every unrelated trim, normalize or parse call.
      t.after(() => { methods[name] = original; });
      methods[name] = function (this: unknown, ...args: unknown[]) {
        const inWalk = getCallSites(40, { sourceMap: false }).some(frame => frame.functionName === walk.within && frame.scriptName.endsWith("/checks.ts"));
        if (inWalk) {
          if (after !== null) after++;
          else if (++units === 1000) {
            after = 0;
            if (stop.cancel) cancelImport(env.PACKDECK_HOME, id);
            t.mock.method(Date, "now", () => now() + stop.jump);
          }
        }
        return original.apply(this, args);
      };
      await assert.rejects(stageImport(env.PACKDECK_HOME, "https://example.com/skills.tar.gz", (started) => { id = started; }, { network }), stop.expected);
      assert.notEqual(after, null, `the checks reached ${units} entries of ${walk.name}, not 1,000`);
      // Finishing the walk would go through each of its remaining entries.
      assert.ok(after! < 10, `${after} more entries of ${walk.name} after the stop`);
      assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
    });
  }
}

test("finding the skills' plugin and author reads each manifest once and stops between folder levels", (t) => {
  const { dir } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (relative: string, data: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(dir, relative)), { recursive: true });
    fs.writeFileSync(path.join(dir, relative), data);
  };
  write("plugin.json", JSON.stringify({ name: "outer", author: { name: "Outer Author" } }));
  write("skills/.claude-plugin/plugin.json", JSON.stringify({ name: "inner" }));
  write("skills/tdd/SKILL.md", tddSkill);
  write("skills/grill-with-docs/SKILL.md", grillSkill);
  const inner = path.join(dir, "skills", ".claude-plugin", "plugin.json");
  const outer = path.join(dir, "plugin.json");
  const read = fs.readFileSync;
  const reads: string[] = [];
  t.mock.method(fs, "readFileSync", (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (String(file).endsWith("plugin.json")) reads.push(String(file));
    return (read as (...args: unknown[]) => unknown)(file, ...rest);
  });
  // Both skills sit under the same two manifests: the inner one names the plugin and the outer
  // one, a level further up, gives the author.
  const pack = describePack(dir, "skills", "https://example.com/skills.tar.gz", "Fallback", null, null, null, [], null);
  assert.equal(pack.author, "Outer Author");
  assert.deepEqual(pack.installedPluginNames, ["inner"]);
  assert.equal(pack.skills.length, 2);
  assert.deepEqual(reads.sort(), [outer, inner].sort());
  // The time limit, which the check stands for, passes once the inner manifest is read; the
  // check at the next level up stops the walk before the outer one is read.
  reads.length = 0;
  const check = () => { if (reads.includes(inner)) throw new Error("over the time limit"); };
  assert.throws(() => describePack(dir, "skills", "https://example.com/skills.tar.gz", "Fallback", null, null, null, [], null, check), /over the time limit/);
  assert.deepEqual(reads, [inner]);
});

test("the object count in a Git pack's header, over what a source within the limits holds, stops the stage before Git's tree is read", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 10,010 files with different contents are as many objects, beyond the 10,003 that 10,000
  // entries, the commit, its top folder and a tag make.
  const repo = localGithubFixture(dir, (folder) => {
    fs.mkdirSync(path.join(folder, "many"));
    for (let index = 0; index < 10010; index++) fs.writeFileSync(path.join(folder, "many", `${index}.md`), String(index));
  });
  // The fixture's own count of what a depth-1 fetch of its commit sends.
  const objects = runGit(repo, ["rev-list", "--objects", "HEAD"]).split("\n").length;
  assert.ok(objects > 10010, String(objects));
  await assert.rejects(stageLocalGithub(env, repo), new RegExp(`Git is sending ${objects} objects, more than a source within the 10,000-file limit holds`));
  const { commands } = gitTrace(dir);
  assert.ok(commands.includes("fetch"));
  assert.equal(commands.includes("ls-tree"), false);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
});

test("a Git trace Packdeck cannot read stops the stage, the fetch waiting on the host and its tunnel, and removes its scratch", { timeout: 120000 }, async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = localGithubFixture(dir);
  let events = "";
  let forwarder = "no port in Git's trace";
  const seen: FixtureServer = {
    // Once the stage has settled, and before the fixture ends the held request, the forwarder's
    // port, which Git's trace records in the address its remote helper was given, refuses a
    // connection. Only a refusal counts: another error, or no answer within five seconds, is
    // reported as itself.
    beforeTeardown: async () => {
      const port = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(gitTrace(dir).started.join("\n"))?.[1];
      if (!port) return;
      forwarder = await new Promise<string>((resolve) => {
        const socket = net.connect(Number(port), "127.0.0.1");
        const timer = setTimeout(() => { socket.destroy(); resolve("no answer within five seconds"); }, 5000);
        socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve("listening"); });
        socket.once("error", (error: NodeJS.ErrnoException) => { clearTimeout(timer); resolve(error.code === "ECONNREFUSED" ? "refused" : `error ${error.code}`); });
      });
    },
    sent: 0,
    atStart: (draft) => { events = path.join(draft, "fetch-events.json"); },
    // Only Packdeck's fetch writes this trace, so the first request made once it exists is the
    // fetch's. The fixture leaves it unanswered and, while Git waits on it, makes the trace
    // unreadable to Packdeck; Git, which already has it open, can still write to it.
    hold: () => {
      if (seen.held || !events || !fs.existsSync(events)) return false;
      denyReading(events);
      return true;
    },
  };
  await assert.rejects(stageLocalGithub(env, repo, undefined, {}, [], seen), /could not read Git's trace/);
  assert.equal(seen.held, 1);
  // Packdeck stopped the fetch, rather than the fixture's twenty-second bound ending the request.
  assert.equal(seen.heldExpired, undefined);
  assert.equal(seen.beforeTeardownError, undefined);
  assert.equal(forwarder, "refused");
  // The stopped fetch's connection closed before the fixture's teardown would have closed it.
  assert.equal(seen.openAtTeardown, 0);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
});

test("Git keeps a fetched pack as received instead of unpacking it into loose objects", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The fixture has fewer than 100 objects, which Git would otherwise write out one file each,
  // so what it stores would no longer be bounded by what the forwarder let through.
  const repo = localGithubFixture(dir);
  const draft = await stageLocalGithub(env, repo);
  assert.ok("choices" in draft);
  const { commands } = gitTrace(dir);
  assert.ok(commands.includes("index-pack"), commands.join(" "));
  assert.equal(commands.includes("unpack-objects"), false);
});

test("a Git download over the size limit stops while it is still arriving", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Random bytes do not compress, so the pack is about 150 MB; Packdeck's check of what Git
  // stored would refuse it too, but only after all of it had arrived.
  const repo = localGithubFixture(dir, (folder) => fs.writeFileSync(path.join(folder, "skills", "tdd", "large.bin"), randomBytes(150 * 1024 * 1024)));
  const connections: net.Socket[] = [];
  await assert.rejects(stageLocalGithub(env, repo, undefined, {}, [], { sent: 0, connections }), /10,000-file or 100 MB limit/);
  // Loopback buffers can hold megabytes the server sent but the forwarder never read.
  const bytesRead = connections.reduce((sum, socket) => sum + socket.bytesRead, 0);
  assert.ok(bytesRead > 90 * 1024 * 1024, `the forwarder read ${bytesRead} bytes`);
  assert.ok(bytesRead < 101 * 1024 * 1024, `the forwarder read ${bytesRead} bytes`);
  const { commands } = gitTrace(dir);
  assert.ok(commands.includes("fetch"));
  assert.equal(commands.includes("ls-tree"), false);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
});

test("a Git source whose pack and files would pass 100 MB together is refused before checkout", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 55 MB of random bytes stay 55 MB in Git's pack and again as the checked-out file, so each
  // alone is within 100 MB and the two together are not.
  const repo = localGithubFixture(dir, (folder) => fs.writeFileSync(path.join(folder, "skills", "tdd", "large.bin"), randomBytes(55 * 1024 * 1024)));
  await assert.rejects(stageLocalGithub(env, repo), /10,000-file or 100 MB limit/);
  const { commands } = gitTrace(dir);
  assert.ok(commands.includes("ls-tree"), commands.join(" "));
  assert.equal(commands.includes("checkout"), false);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
});

test("Git writes each file exactly as stored, whatever line-ending or keyword conversion the source's attributes ask for", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Checked out as asked, every line would gain a carriage return and $Id$ would grow by the
  // file's 40-character hash, so the files written would be larger than the sizes checked.
  const notes = "$Id$\none\ntwo\n";
  const repo = localGithubFixture(dir, (folder) => {
    fs.writeFileSync(path.join(folder, ".gitattributes"), "* text eol=crlf ident\n");
    fs.writeFileSync(path.join(folder, "skills", "tdd", "notes.md"), notes);
  });
  const draft = await stageLocalGithub(env, repo);
  assert.ok("choices" in draft);
  assert.equal(fs.readFileSync(path.join(env.PACKDECK_HOME, "drafts", draft.id, "files", "skills", "tdd", "notes.md"), "utf8"), notes);
});

test("submodule placeholders in a Git source count toward the 10,000 entries with its files and folders", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = localGithubFixture(dir);
  // A placeholder Git lists as a commit and never fetches, then files sharing one blob until the
  // tree holds 10,001 entries.
  runGit(repo, ["update-index", "--add", "--cacheinfo", `160000,${runGit(repo, ["rev-parse", "HEAD"])},vendor`]);
  const blob = runGit(repo, ["hash-object", "-w", "--stdin"], "same\n");
  const entries = () => runGit(repo, ["ls-tree", "-r", "-t", "HEAD"]).split("\n").length;
  runGit(repo, ["commit", "--quiet", "-m", "Vendor"]);
  const missing = 10001 - entries() - 1;
  runGit(repo, ["update-index", "--index-info"], Array.from({ length: missing }, (_, index) => `100644 ${blob}\tmany/${index}.md\n`).join(""));
  runGit(repo, ["commit", "--quiet", "-m", "Many"]);
  assert.equal(entries(), 10001);
  await assert.rejects(stageLocalGithub(env, repo), /10,000-file or 100 MB limit/);
  // One file fewer is exactly the limit, placeholder included.
  runGit(repo, ["rm", "--quiet", "--cached", "many/0.md"]);
  runGit(repo, ["commit", "--quiet", "-m", "One fewer"]);
  assert.equal(entries(), 10000);
  const draft = await stageLocalGithub(env, repo);
  assert.ok("choices" in draft);
});

// Intent: docs/importing-skills.md, a long ref list must pass before the pack. This checks ref
// handling, not whether a busy Windows machine can serve and import the fixture in two minutes.
test("a Git source whose refs list as more than a fifth of 100 MB stages its default branch and the branch a long tree link names, under both protocol versions", { timeout: 10 * 60_000 }, async (t) => {
  const { dir, env } = workspace();
  let staging: ReturnType<typeof stageLocalGithub> | undefined;
  t.after(async () => {
    if (staging) {
      // If the runner times out, let the import stop Git and close the server before removing the repo.
      t.mock.timers.tick(FETCH_TIMEOUT_MS);
      await Promise.allSettled([staging]);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const repo = localGithubFixture(dir);
  const head = runGit(repo, ["rev-parse", "HEAD"]);
  // A branch whose commit adds the tdd skill 150 folders down, so a link to it names 155 folders
  // and the branch is the longest leading part that names one.
  const deep = `skills/${"a/".repeat(150)}tdd`;
  const blob = runGit(repo, ["hash-object", "-w", "--stdin"], tddSkill.toString("utf8"));
  runGit(repo, ["update-index", "--add", "--cacheinfo", `100644,${blob},${deep}/SKILL.md`]);
  const branch = runGit(repo, ["commit-tree", runGit(repo, ["write-tree"]), "-p", head, "-m", "Deep"]);
  runGit(repo, ["read-tree", "HEAD"]);
  runGit(repo, ["update-ref", "refs/heads/topic/branch-number-15999", branch]);
  // 300,000 branches whose names end in HEAD and 16,000 whose names end in that branch's name, all
  // at the first commit: Git prints each of them when asked for HEAD or that branch by name. A host
  // speaking version 0 of Git's protocol sends every ref before the pack, in the fetch's own
  // negotiation as well as in each listing: here more than a fifth of the 100 MB.
  // Fixed-width indices keep these two ranges in Git's byte order. Mark the
  // file sorted so each upload-pack need not sort all 316,000 refs again.
  const refs = [
    ...Array.from({ length: 300000 }, (_, index) => `${head} refs/heads/n/${String(index).padStart(6, "0")}/HEAD\n`),
    ...Array.from({ length: 16000 }, (_, index) => `${head} refs/heads/topic/${String(index).padStart(5, "0")}/refs/heads/topic/branch-number-15999\n`),
  ].join("");
  const packed = path.join(repo, ".git", "packed-refs");
  if (!fs.existsSync(packed)) fs.writeFileSync(packed, "# pack-refs with: sorted \n");
  fs.appendFileSync(packed, refs);
  assert.ok(refs.length > 20 * 1024 * 1024);
  assert.equal(runGit(repo, ["rev-parse", "--verify", "refs/heads/topic/15999/refs/heads/topic/branch-number-15999"]), head);
  // Pause both the import timer and its elapsed-time checks, but not Git trace polling or the runner.
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  for (const oldProtocol of [true, false]) {
    const what = oldProtocol ? "protocol version 0" : "protocol version 2";
    const resolve = async (link?: string) => {
      staging = stageLocalGithub(env, repo, link, {}, [], { sent: 0, oldProtocol });
      try {
        const draft = await staging;
        return "choices" in draft ? draft.version : "no draft";
      } catch (error) {
        const commands = fs.existsSync(path.join(dir, "git-trace.txt")) ? gitTrace(dir).commands.slice(-8).join(" ") : "no trace";
        const failure = `${(error as Error).message.slice(0, 400)} (Git ran: ${commands})`;
        // After a runner timeout the assertion no longer reports the stopped stage's error.
        if (t.signal.aborted) t.diagnostic(`${what}, ${link ? "tree link" : "default branch"}: ${failure}`);
        return failure;
      } finally {
        staging = undefined;
      }
    };
    assert.equal(await resolve(), head, what);
    assert.equal(await resolve(`https://github.com/example/skills/tree/topic/branch-number-15999/${deep}`), branch, what);
    fs.rmSync(path.join(env.PACKDECK_HOME, "drafts"), { recursive: true, force: true });
  }
});

test("a tree link takes the longest leading part that names a branch or tag, and a branch before a tag of the same name", async (t) => {
  // The precedence ref lookup has kept since links could name a branch or tag with slashes in it.
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = localGithubFixture(dir);
  const head = runGit(repo, ["rev-parse", "HEAD"]);
  const tagged = runGit(repo, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Tagged"]);
  // A commit whose top folder holds the skills, so that under the tag v/skills the link's tdd is
  // a top-level folder.
  const skills = runGit(repo, ["commit-tree", "HEAD:skills", "-m", "Skills"]);
  const link = "https://github.com/example/skills/tree/v/skills/tdd";
  const stage = async () => {
    const draft = await stageLocalGithub(env, repo, link);
    fs.rmSync(path.join(env.PACKDECK_HOME, "drafts"), { recursive: true, force: true });
    return "choices" in draft ? draft.version : "no draft";
  };
  // Listed in the packed refs, where a branch v and a tag v/skills can sit beside a tag v.
  fs.appendFileSync(path.join(repo, ".git", "packed-refs"), `${head} refs/heads/v\n${tagged} refs/tags/v\n`);
  assert.equal(await stage(), head);
  fs.appendFileSync(path.join(repo, ".git", "packed-refs"), `${skills} refs/tags/v/skills\n`);
  assert.equal(await stage(), skills);
});

test("the forwarder's authorization stays out of the addresses Git's trace records, and Git's connections go to the checked address", async (t) => {
  // An address carrying the secret would show in the arguments of the program Git starts for
  // http, which other programs on this computer can read, and in Git's trace.
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = localGithubFixture(dir);
  const seen: FixtureServer = { sent: 0, dials: [] };
  const draft = await stageLocalGithub(env, repo, undefined, {}, [], seen);
  assert.ok("choices" in draft);
  const { started } = gitTrace(dir);
  const addresses = started.flatMap((child) => child.split(" ")).filter((word) => word.includes("127.0.0.1"));
  assert.ok(addresses.length > 0, started.join("\n"));
  for (const address of addresses) assert.match(address, /^http:\/\/127\.0\.0\.1:\d+\/example\/skills\.git\/?$/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, "git-trace.txt"), "utf8"), /[0-9a-f]{64}/);
  assert.ok(seen.dials!.length > 0);
  for (const dial of seen.dials!) assert.deepEqual(dial, { address: githubAddress, port: 443, servername: "github.com" });
});

// A stand-in for a Git host on this computer, with the fixture's certificate for github.com, and the
// connection to it that Packdeck's forwarder makes in place of one to github.com's address.
async function gitHost(t: test.TestContext, handle: (request: http.IncomingMessage, body: string, response: http.ServerResponse) => void) {
  const host = https.createServer(githubCertificate(), (request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString("latin1"); });
    request.on("end", () => handle(request, body, response));
  });
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { host.closeAllConnections(); host.close(resolve); }));
  const port = (host.address() as net.AddressInfo).port;
  // `dials` keeps what the forwarder asked to connect to, which this stand-in replaces.
  const dials: { address: ResolvedAddress; port: number; servername: string | undefined }[] = [];
  return Object.assign((address: ResolvedAddress, dialed: number, servername: string | undefined) => {
    dials.push({ address, port: dialed, servername });
    return tls.connect({ host: "127.0.0.1", port, servername, ca: githubCertificate().cert });
  }, { dials });
}

// A request as Git sends it to the forwarder; `got` follows the bytes of the answer as they come.
// A connection closed before any answer, as when the byte limit stops it, leaves status 0.
function ask(url: string, method = "GET", body = "", authorization?: string) {
  const answer = { status: 0, got: 0, done: false };
  const finished = new Promise<typeof answer>((resolve) => {
    const request = http.request(url, { method, agent: false, headers: authorization === undefined ? {} : { authorization } }, (response) => {
      answer.status = response.statusCode ?? 0;
      response.on("data", (chunk: Buffer) => { answer.got += chunk.length; });
      response.on("error", () => {});
      response.on("close", () => { answer.done = true; resolve(answer); });
    });
    request.on("error", () => { answer.done = true; resolve(answer); });
    request.end(body);
  });
  return { answer, finished };
}

const gitRemote = new URL("https://github.com/example/skills.git");
const refsPath = "/example/skills.git/info/refs?service=git-upload-pack";
const packPath = "/example/skills.git/git-upload-pack";

test("Git's forwarder passes on only the smart protocol's requests for the one repository, over https to the checked address, and stops past the byte limit", async (t) => {
  const seen: { method?: string; url?: string; host?: string; encoding?: string; authorization?: string }[] = [];
  let compress = false;
  const connect = await gitHost(t, (request, _body, response) => {
    seen.push({ method: request.method, url: request.url, host: request.headers.host, encoding: String(request.headers["accept-encoding"]), authorization: request.headers.authorization });
    if (compress) response.setHeader("content-encoding", "gzip");
    response.end(Buffer.alloc(3000, 7));
  });
  const through = async (maxBytes: number, where: string, options: { method?: string; authorization?: string | null; laterLimit?: number } = {}) => {
    let over = false;
    const tunnel = await openTunnel(gitRemote, githubAddress, maxBytes, () => { over = true; }, connect);
    if (options.laterLimit !== undefined) tunnel.holdAfter(Infinity, options.laterLimit);
    try {
      const { answer, finished } = ask(tunnel.url + where, options.method, "", options.authorization === undefined ? tunnel.authorization : options.authorization ?? undefined);
      await within(finished, `the answer to ${where}`);
      return { status: answer.status, body: answer.got, over };
    } finally {
      tunnel.close();
    }
  };
  const whole = await through(5000, refsPath);
  assert.deepEqual(whole, { status: 200, body: 3000, over: false });
  // The host is asked for exactly what Git asked, under its own name, with nothing compressed and
  // without the forwarder's authorization, which stays on this computer.
  assert.deepEqual(seen.at(-1), { method: "GET", url: refsPath, host: "github.com", encoding: "identity", authorization: undefined });
  // The connection is asked for at the checked address, on https's port, under the site's name.
  assert.deepEqual(connect.dials.at(-1), { address: githubAddress, port: 443, servername: "github.com" });
  const cut = await through(1000, refsPath);
  assert.equal(cut.over, true);
  assert.ok(cut.body <= 1000, String(cut.body));
  // A limit given with a hold replaces the one the forwarder opened with, either way.
  const lowered = await through(5000, refsPath, { laterLimit: 1000 });
  assert.equal(lowered.over, true);
  assert.ok(lowered.body <= 1000, String(lowered.body));
  const raised = await through(1000, refsPath, { laterLimit: 5000 });
  assert.deepEqual(raised, whole);
  const before = seen.length;
  // Another repository, the dumb protocol's file downloads and a request of the wrong kind.
  for (const [where, method] of [["/example/other.git/info/refs?service=git-upload-pack", "GET"], ["/example/skills.git/objects/info/packs", "GET"], [packPath, "GET"], [refsPath, "POST"]]) {
    assert.equal((await through(5000, where, { method })).status, 404, `${method} ${where}`);
  }
  // Another program on this computer that can reach the port but was not given the authorization.
  assert.equal((await through(5000, refsPath, { authorization: null })).status, 403);
  assert.equal((await through(5000, refsPath, { authorization: `Bearer ${"0".repeat(64)}` })).status, 403);
  assert.equal(seen.length, before);
  // An answer compressed on the way would reach Git larger than the bytes counted.
  compress = true;
  assert.equal((await through(5000, refsPath)).status, 502);
});

test("Git's forwarder holds what an answer to a pack request brings past the counting allowance until released", async (t) => {
  // The whole pack is sent before the pack's object count is read.
  const connect = await gitHost(t, (_request, _body, response) => response.end(Buffer.alloc(3000, 7)));
  const tunnel = await openTunnel(gitRemote, githubAddress, 5000, () => {}, connect);
  t.after(() => tunnel.close());
  tunnel.holdAfter(1000, 5000);
  const { answer, finished } = ask(tunnel.url + packPath, "POST", "0032want 0123456789012345678901234567890123456789\n00000009done\n", tunnel.authorization);
  // The read that crosses the allowance is the one held, however the 3,000 bytes were split.
  await until(() => tunnel.received > 1000, "the forwarder to read past the allowance");
  // Fifty turns of the event loop give anything the forwarder wrote time to reach the client.
  for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.ok(answer.got <= 1000, `${answer.got} bytes passed before release`);
  assert.equal(answer.done, false);
  tunnel.release();
  await within(finished, "the client to receive everything after release");
  assert.equal(answer.got, 3000);
});

test("Git's forwarder passes the list of refs whatever its size and gives each pack request's answer the counting allowance", async (t) => {
  // The list of refs, whether asked for alone or by protocol version 2's ls-refs command, is longer
  // than the allowance; each pack request is answered by the next size in turn.
  const packs = [800, 800, 1500];
  const connect = await gitHost(t, (request, body, response) => {
    response.end(Buffer.alloc(request.method === "GET" || body.startsWith("0014command=ls-refs") ? 2000 : packs.shift() ?? 0, 7));
  });
  const tunnel = await openTunnel(gitRemote, githubAddress, 100000, () => {}, connect);
  t.after(() => tunnel.close());
  tunnel.holdAfter(1000, 100000);
  const whole = async (where: string, method = "GET", body = "") => (await within(ask(tunnel.url + where, method, body, tunnel.authorization).finished, `the answer to ${method} ${where}`)).got;
  assert.equal(await whole(refsPath), 2000);
  assert.equal(await whole(packPath, "POST", "0014command=ls-refs\n0000"), 2000);
  // Each answer that could bring a pack has the allowance to itself: two of 800 bytes pass.
  assert.equal(await whole(packPath, "POST", "0011command=fetch0000"), 800);
  assert.equal(await whole(packPath, "POST", "0011command=fetch0000"), 800);
  const { answer, finished } = ask(tunnel.url + packPath, "POST", "0011command=fetch0000", tunnel.authorization);
  await until(() => tunnel.received === 7100, "the forwarder to read the last answer");
  for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.ok(answer.got <= 1000, `${answer.got} bytes passed before release`);
  tunnel.release();
  await within(finished, "the last answer after release");
  assert.equal(answer.got, 1500);
});
