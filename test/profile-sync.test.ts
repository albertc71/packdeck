import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import tls from "node:tls";
import { saveApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { confirmImport, stageFolder, stageImport, validateImport } from "../src/import-draft.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, packDir, packFilesRoot, pluginSlug } from "../src/paths.ts";
import { namedFilesDigests, PackReader, packParts, SUPPORT_LIMITS } from "../src/plugin-parts.ts";
import {
  PORTABLE_PROFILE_FORMAT,
  PORTABLE_PROFILE_VERSION,
  applyPortableProfileImport,
  exportPortableProfiles,
  isLocalMachinePath,
  parsePortableProfileBundle,
  portablePartDigests,
  previewPortableProfileImport,
  sanitizeRemoteSource,
} from "../src/profile-sync.ts";
import { ensureHome, loadPack, loadProfiles, loadTags, savePack, saveProfiles, saveState, saveTags } from "../src/store.ts";
import type { PackRecord } from "../src/types.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { updateAndApply } from "./apply-update.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { answer, fixture, githubAddress, githubCertificate, gitArchive, plainRepository, refList, runGit, serveRepository, stubNetwork } from "./local-git.ts";
import { plainFolder } from "./scratch-folder.ts";

function makeTempEnv(prefix = "packdeck-sync-") {
  const root = plainFolder(prefix);
  const userHome = path.join(root, "home");
  const packdeckHome = path.join(root, "packdeck");
  const accountsHome = path.join(root, "accounts");
  fs.mkdirSync(userHome, { recursive: true });
  fs.mkdirSync(accountsHome, { recursive: true });
  ensureHome(packdeckHome);
  const homes = defaultHomes(userHome, packdeckHome);
  homes.userHome = userHome;
  const engine = openEngine({
    home: packdeckHome,
    homes,
    accountsHome,
    allowRoots: [userHome, packdeckHome],
  });
  return {
    root,
    userHome,
    packdeckHome,
    accountsHome,
    homes,
    engine,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function writeSkill(packFilesDir: string, skillName: string, body = "Test skill") {
  const dir = path.join(packFilesDir, skillName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${skillName}\ndescription: ${body}\n---\n# ${skillName}\n`);
  return dir;
}

function writeHookPack(
  packdeckHome: string,
  opts: {
    id: string;
    source: string;
    commit: string | null;
    branch?: string | null;
    skills: string[];
    hookCommand?: string;
    hookEvent?: string;
    extraServer?: boolean;
  },
): PackRecord {
  const filesDir = packFilesRoot(packdeckHome, opts.id);
  fs.mkdirSync(path.join(filesDir, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(
    path.join(filesDir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: opts.id.split("/").pop() ?? opts.id, author: { name: "acme" } }, null, 2) + "\n",
  );
  const skills = opts.skills.map((name) => {
    const directory = writeSkill(filesDir, name);
    return { packId: opts.id, name, author: "acme", directory, relativePath: name };
  });
  if (opts.hookCommand) {
    const hooksDir = path.join(filesDir, "hooks");
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(filesDir, "check.js"), `// ${opts.hookCommand}\nconsole.log("ok");\n`);
    fs.writeFileSync(
      path.join(hooksDir, "hooks.json"),
      JSON.stringify({
        hooks: {
          [opts.hookEvent ?? "PostToolUse"]: [
            {
              matcher: "Write",
              hooks: [{ type: "command", command: opts.hookCommand }],
            },
          ],
        },
      }, null, 2) + "\n",
    );
  }
  if (opts.extraServer) {
    fs.writeFileSync(
      path.join(filesDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          helper: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/check.js"] },
        },
      }, null, 2) + "\n",
    );
  }
  const pack: PackRecord = {
    id: opts.id,
    source: opts.source,
    author: "acme",
    commit: opts.commit,
    branch: opts.branch ?? (opts.commit ? "main" : null),
    defaultBranch: opts.commit ? "main" : null,
    skills,
    installedPluginNames: [opts.id.split("/").pop() ?? opts.id],
  };
  savePack(packdeckHome, pack);
  return pack;
}

function runCli(args: string[], env: { userHome: string; packdeckHome: string; accountsHome: string }, input?: string) {
  return spawnSync(process.execPath, ["--experimental-strip-types", path.resolve("src/cli.ts"), ...args], {
    encoding: "utf8",
    input,
    env: {
      ...stripAgentEnv(),
      HOME: env.userHome,
      USERPROFILE: env.userHome,
      PACKDECK_HOME: env.packdeckHome,
      PACKDECK_ACCOUNTS_HOME: env.accountsHome,
    },
  });
}

test("portable profile export excludes approvals, plugin history, state, .code-views, local paths, credentials, and accounts", () => {
  // Intent: goal negative leakage assertions for VISION.md multi-machine profile sync.
  const env = makeTempEnv();
  try {
    const canaries = {
      approvalHash: "aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff66660000111122223333",
      approvalCommand: "CANARY_APPROVAL_CMD_9f8e7d",
      historyToken: "CANARY_PLUGIN_HISTORY_3c2b1a",
      stateBackup: "/home/alice/CANARY_STATE_PATH_7766",
      codeViewSecret: "CANARY_CODE_VIEW_SOURCE_5544",
      accountAccess: "CANARY_ACCOUNT_ACCESS_TOKEN_8899",
      accountRefresh: "CANARY_ACCOUNT_REFRESH_TOKEN_1122",
      accountEmail: "alice-canary@example.invalid",
      urlPassword: "CANARY_URL_TOKEN_4455",
      queryToken: "CANARY_QUERY_TOKEN_6677",
      localPackPath: path.join(env.userHome, "CANARY_LOCAL_PACK_DIR"),
      installedSkillName: "CANARY_INSTALLED_SKILL",
      customRootSlug: "custom-canary-private-root",
      tagSecretPath: "/Users/alice/CANARY_TAG_PATH_9900",
    };

    writeHookPack(env.packdeckHome, {
      id: "acme/starter",
      source: `https://alice:${canaries.urlPassword}@github.com/acme/starter?token=${canaries.queryToken}`,
      commit: "0123456789abcdef0123456789abcdef01234567",
      skills: ["alpha", "beta"],
      hookCommand: "node ${CLAUDE_PLUGIN_ROOT}/check.js",
    });
    writeHookPack(env.packdeckHome, {
      id: "my-local-pack",
      source: canaries.localPackPath,
      commit: null,
      skills: ["local-helper"],
    });
    savePack(env.packdeckHome, {
      id: "installed:claude",
      source: path.join(env.userHome, ".claude", "skills"),
      author: "already on this computer",
      commit: null,
      branch: null,
      defaultBranch: null,
      origin: "installed",
      skills: [{
        packId: "installed:claude",
        name: canaries.installedSkillName,
        author: "already on this computer",
        directory: path.join(env.userHome, ".claude", "skills", canaries.installedSkillName),
        relativePath: canaries.installedSkillName,
      }],
      installedPluginNames: [],
    });
    savePack(env.packdeckHome, {
      id: `installed:${canaries.customRootSlug}`,
      source: path.join(env.userHome, "private-skills"),
      author: "already on this computer",
      commit: null,
      branch: null,
      defaultBranch: null,
      origin: "installed",
      skills: [],
      installedPluginNames: [],
    });

    // Seed every local-only store that must never leak.
    saveApprovals(env.packdeckHome, [{
      id: "acme/starter:.:hook:hooks/hooks.json:PostToolUse:0:0",
      packId: "acme/starter",
      kind: "hook",
      config: "hooks/hooks.json",
      key: "PostToolUse:0:0",
      hash: canaries.approvalHash,
      command: canaries.approvalCommand,
      at: "2026-01-01T00:00:00.000Z",
    }]);
    fs.writeFileSync(
      path.join(env.packdeckHome, "plugin-history.json"),
      JSON.stringify({ version: 1, keep: 20, sets: [{ id: canaries.historyToken, targets: [] }] }),
    );
    saveState(env.packdeckHome, {
      version: 1,
      files: {
        [canaries.stateBackup]: { path: canaries.stateBackup, backup: canaries.stateBackup, created: false, entries: [] },
      },
      takeovers: [],
    });
    fs.mkdirSync(path.join(env.packdeckHome, ".code-views", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(env.packdeckHome, ".code-views", "pkg", "index.js"), `export const s = "${canaries.codeViewSecret}";\n`);
    fs.writeFileSync(
      path.join(env.accountsHome, "accounts.json"),
      JSON.stringify({
        codex: {
          route: "codex",
          access: canaries.accountAccess,
          refresh: canaries.accountRefresh,
          label: canaries.accountEmail,
          expires: 9999999999999,
          connectedAt: 1,
        },
      }),
    );

    saveProfiles(env.packdeckHome, [
      {
        name: "Daily",
        on: true,
        members: [
          { packId: "acme/starter" },
          { packId: "my-local-pack", skillName: "local-helper" },
          { packId: "installed:claude", skillName: canaries.installedSkillName },
          { packId: `installed:${canaries.customRootSlug}`, skillName: "private-skill" },
        ],
      },
    ]);
    saveTags(env.packdeckHome, {
      "acme/starter:alpha": ["Writing", "core", "writing"],
      "installed:claude:secret": ["local"],
      [canaries.tagSecretPath]: ["secret-tag"],
      "acme/starter:beta": ["safe", canaries.tagSecretPath],
    });

    const exported = env.engine.exportProfiles();
    for (const [label, canary] of Object.entries(canaries)) {
      assert.equal(exported.json.includes(canary), false, `export leaked ${label}`);
    }
    assert.equal(exported.json.includes(env.userHome), false, "export leaked userHome");
    assert.equal(exported.json.includes(env.packdeckHome), false, "export leaked packdeckHome");
    assert.equal(exported.json.includes(env.accountsHome), false, "export leaked accountsHome");
    assert.equal(exported.json.includes("plugin-history.json"), false, "export leaked plugin-history filename");
    assert.equal(exported.json.includes("approvals.json"), false, "export leaked approvals filename");
    assert.equal(exported.json.includes("state.json"), false, "export leaked state filename");
    assert.equal(exported.json.includes(".code-views"), false, "export leaked .code-views path");
    assert.equal(exported.json.includes("accounts.json"), false, "export leaked accounts filename");
    assert.equal(exported.json.includes("command"), false, "export must not include raw executable command strings");

    assert.equal(exported.bundle.format, PORTABLE_PROFILE_FORMAT);
    assert.equal(exported.bundle.version, PORTABLE_PROFILE_VERSION);
    const starter = exported.bundle.packs.find((pack) => pack.id === "acme/starter");
    assert.ok(starter);
    assert.equal(starter.source, "https://github.com/acme/starter");
    assert.equal(starter.commit, "0123456789abcdef0123456789abcdef01234567");
    assert.equal(starter.parts.length, 1);
    assert.notEqual(starter.parts[0].hash, canaries.approvalHash);

    const localPack = exported.bundle.packs.find((pack) => pack.id === "my-local-pack");
    assert.ok(localPack);
    assert.equal(localPack.source, null);
    assert.equal(localPack.sourceKind, "local");

    assert.deepEqual(exported.bundle.tags, {
      "acme/starter:alpha": ["core", "Writing"],
      "acme/starter:beta": ["safe"],
    });
    assert.deepEqual(exported.bundle.omitted, {
      installedPackCount: 2,
      installedMembers: 2,
      localPackSources: ["my-local-pack"],
      localTagKeys: 2,
      localTagValues: 1,
    });
  } finally {
    env.cleanup();
  }
});

test("export is deterministic across insertion orders of profiles, members, and tags", () => {
  // Intent: goal deterministic portable JSON export.
  const first = makeTempEnv("packdeck-det-a-");
  const second = makeTempEnv("packdeck-det-b-");
  try {
    for (const env of [first, second]) {
      writeHookPack(env.packdeckHome, {
        id: "acme/alpha",
        source: "https://github.com/acme/alpha",
        commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        skills: ["one", "two"],
      });
      writeHookPack(env.packdeckHome, {
        id: "acme/beta",
        source: "https://github.com/acme/beta",
        commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        skills: ["three"],
      });
    }

    saveProfiles(first.packdeckHome, [
      { name: "Zebra", on: true, members: [{ packId: "acme/beta" }, { packId: "acme/alpha", skillName: "two" }] },
      { name: "Alpha", on: false, members: [{ packId: "acme/alpha", skillName: "one" }] },
    ]);
    fs.writeFileSync(
      path.join(first.packdeckHome, "tags.json"),
      JSON.stringify({
        "acme/beta:three": ["zeta", "alpha"],
        "acme/alpha:one": ["Beta", "alpha", "core", "Core"],
      }, null, 2) + "\n",
    );

    saveProfiles(second.packdeckHome, [
      { name: "Alpha", on: true, members: [{ packId: "acme/alpha", skillName: "one" }, { packId: "acme/alpha", skillName: "one" }] },
      { name: "Zebra", on: false, members: [{ packId: "acme/alpha", skillName: "two" }, { packId: "acme/beta" }] },
    ]);
    fs.writeFileSync(
      path.join(second.packdeckHome, "tags.json"),
      JSON.stringify({
        "acme/alpha:one": ["alpha", "Core", "core", "Beta"],
        "acme/beta:three": ["alpha", "zeta"],
      }, null, 2) + "\n",
    );

    const a = first.engine.exportProfiles();
    const b = second.engine.exportProfiles();
    assert.equal(a.json, b.json);
    assert.equal(a.digest, b.digest);
  } finally {
    first.cleanup();
    second.cleanup();
  }
});

test("sanitizeRemoteSource and isLocalMachinePath block local paths and strip credentials", () => {
  // Intent: VISION.md nothing leaves the computer / no local paths or credentials leaked.
  assert.equal(isLocalMachinePath("/home/alice/skills"), true);
  assert.equal(isLocalMachinePath("/Users/alice/skills"), true);
  assert.equal(isLocalMachinePath("C:\\Users\\alice\\skills"), true);
  assert.equal(isLocalMachinePath("\\\\server\\share\\skills"), true);
  assert.equal(isLocalMachinePath("file:///home/alice/skills"), true);
  assert.equal(isLocalMachinePath("~/skills"), true);
  assert.equal(isLocalMachinePath("https://github.com/acme/repo"), false);
  assert.equal(isLocalMachinePath("acme/repo"), false);

  assert.equal(sanitizeRemoteSource("file:///tmp/repo"), null);
  assert.equal(sanitizeRemoteSource("/tmp/repo"), null);
  assert.equal(sanitizeRemoteSource("C:\\repo"), null);
  assert.deepEqual(
    sanitizeRemoteSource("https://user:secret@github.com/acme/repo?token=xyz#frag"),
    { source: "https://github.com/acme/repo", sourceKind: "github" },
  );
  assert.deepEqual(
    sanitizeRemoteSource("git@gitlab.com:acme/tools.git"),
    { source: "git@gitlab.com:acme/tools.git", sourceKind: "git" },
  );
  assert.deepEqual(
    sanitizeRemoteSource("acme/tools"),
    { source: "acme/tools", sourceKind: "github" },
  );
});

test("sanitizeRemoteSource keeps owner/repo@skill, pinned refs, archive pins, well-known filters, and marketplace entries while stripping non-pin fragments and rejecting unsafe suffixes", () => {
  // Intent: goal — exported profile keeps where each pack came from when added as owner/repo@skill or with a pinned version, without leaking secrets or local paths.
  const digest = "0123456789abcdef".repeat(4);
  const upperDigest = digest.toUpperCase();
  const commitSha = "0123456789abcdef0123456789abcdef01234567";

  for (const [input, expected] of [
    ["acme/skills@tdd", { source: "https://github.com/acme/skills@tdd", sourceKind: "github" }],
    ["acme/skills@v1.2.3", { source: "https://github.com/acme/skills@v1.2.3", sourceKind: "github" }],
    ["acme/skills@release/v1.2", { source: "https://github.com/acme/skills@release%2Fv1.2", sourceKind: "github" }],
    ["acme/skills@refs/tags/v1.2", { source: "https://github.com/acme/skills@refs%2Ftags%2Fv1.2", sourceKind: "github" }],
    [`acme/skills@${commitSha}`, { source: `https://github.com/acme/skills@${commitSha}`, sourceKind: "github" }],
    ["acme/skills.git@v1.2", { source: "https://github.com/acme/skills.git@v1.2", sourceKind: "github" }],
    ["acme/skills@skill:v1", { source: "https://github.com/acme/skills@skill%3Av1", sourceKind: "github" }],
    ["acme/skills@release.zip", { source: "https://github.com/acme/skills@release%2Ezip", sourceKind: "github" }],
    ["github.com/acme/skills/tree/v1.2", { source: "https://github.com/acme/skills/tree/v1.2", sourceKind: "github" }],
    ["acme/skills#v1.2", { source: "acme/skills", sourceKind: "github" }],
    ["acme/skills/", { source: "acme/skills", sourceKind: "github" }],
    ["https://github.com/acme/skills@tdd", { source: "https://github.com/acme/skills@tdd", sourceKind: "github" }],
    ["https://gitlab.com/group/skills@v1.2", { source: "https://gitlab.com/group/skills@v1.2", sourceKind: "git" }],
    [`https://example.com/skills.zip#sha256=${upperDigest}`, { source: `https://example.com/skills.zip#sha256=${digest}`, sourceKind: "git" }],
    [`https://example.com/skills.tar.gz#sha256:${digest}`, { source: `https://example.com/skills.tar.gz#sha256=${digest}`, sourceKind: "git" }],
    ["https://example.com/skills.tgz#@tdd", { source: "https://example.com/skills.tgz#@tdd", sourceKind: "git" }],
    [`https://example.com/skills.zip#@tdd&sha256=${upperDigest}`, { source: `https://example.com/skills.zip#sha256=${digest}&@tdd`, sourceKind: "git" }],
    [`https://github.com/acme/repo/archive/refs/tags/v1.0.tar.gz#sha256=${digest}`, { source: `https://github.com/acme/repo/archive/refs/tags/v1.0.tar.gz#sha256=${digest}`, sourceKind: "github" }],
    [`https://user:secret@example.com/skills.zip?token=xyz#sha256=${digest}&@tdd`, { source: `https://example.com/skills.zip#sha256=${digest}&@tdd`, sourceKind: "git" }],
    ["https://example.com#@tdd", { source: "https://example.com#@tdd", sourceKind: "git" }],
    ["https://example.com/#@tdd", { source: "https://example.com#@tdd", sourceKind: "git" }],
    ["https://example.com/.well-known/agent-skills/index.json#@tdd", { source: "https://example.com/.well-known/agent-skills/index.json#@tdd", sourceKind: "git" }],
    ["https://example.com/.well-known/skills/index.json#@tdd", { source: "https://example.com/.well-known/skills/index.json#@tdd", sourceKind: "git" }],
    ["https://example.com/team/.well-known/agent-skills/index.json#@tdd", { source: "https://example.com/team/.well-known/agent-skills/index.json#@tdd", sourceKind: "git" }],
    ["https://github.com/acme/catalog/blob/v1.0/.claude-plugin/marketplace.json#tools-a", { source: "https://github.com/acme/catalog/blob/v1.0/.claude-plugin/marketplace.json#tools-a", sourceKind: "github" }],
    ["https://user:secret@catalog.example.org/marketplace.json?token=xyz#tools-a", { source: "https://catalog.example.org/marketplace.json#tools-a", sourceKind: "git" }],
    // Non-pin fragments on plain repo URLs, non-https URLs, or malformed/secret fragments must still be stripped.
    ["https://github.com/acme/repo#v1", { source: "https://github.com/acme/repo", sourceKind: "github" }],
    ["https://github.com/acme/repo#access_token=secret", { source: "https://github.com/acme/repo", sourceKind: "github" }],
    [`http://example.com/skills.zip#sha256=${digest}`, { source: "http://example.com/skills.zip", sourceKind: "git" }],
    ["https://example.com/skills.zip#token=secret", { source: "https://example.com/skills.zip", sourceKind: "git" }],
    [`https://example.com/skills.zip#sha256=${digest}&token=secret`, { source: "https://example.com/skills.zip", sourceKind: "git" }],
    [`https://example.com/skills.zip#sha256=${digest}&sha256=${"f".repeat(64)}`, { source: "https://example.com/skills.zip", sourceKind: "git" }],
    ["https://example.com/skills.zip#@a&@b", { source: "https://example.com/skills.zip", sourceKind: "git" }],
    ["https://example.com#token=secret", { source: "https://example.com", sourceKind: "git" }],
    ["https://github.com#@tdd", { source: "https://github.com", sourceKind: "github" }],
    ["https://skills.sh#@tdd", { source: "https://skills.sh", sourceKind: "git" }],
    ["https://catalog.example.org/marketplace.json#token=secret", { source: "https://catalog.example.org/marketplace.json", sourceKind: "git" }],
    ["https://catalog.example.org/marketplace.json#../etc/passwd", { source: "https://catalog.example.org/marketplace.json", sourceKind: "git" }],
  ] as const) {
    assert.deepEqual(sanitizeRemoteSource(input), expected, input);
  }

  for (const rejected of [
    "acme/skills@",
    "acme/skills@a@b",
    "acme/skills@-v1",
    "acme/skills@/home/alice/secret",
    "acme/skills@v1/",
    "acme/skills@a//b",
    "acme/skills@../secret",
    "acme/skills@./v1",
    "acme/skills@C:/Users/alice",
    "acme/skills@file:foo",
    "acme/skills@approvals.json",
    "../..",
    "./repo",
    "acme/..",
  ]) {
    assert.equal(sanitizeRemoteSource(rejected), null, rejected);
  }
});

test("exported profile keeps owner/repo@skill, owner/repo@ref, pinned archives, well-known filters, and marketplace entries so another computer fetches the same pack", async () => {
  // Intent: goal — end-to-end two-computer export/preview/refetch for every remote source form with a skill selector or pin.
  const workRoot = plainFolder("packdeck-sync-remote-e2e-");
  const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const stageAndConfirm = async (packdeckHome: string, source: string, network: Parameters<typeof stageImport>[3]["network"], entry?: string) => {
    const draft = await stageImport(packdeckHome, source, undefined, { network, ...(entry ? { entry } : {}) });
    assert.equal(draft.kind, "import");
    validateImport(packdeckHome, draft.id, { selection: draft.choices.map((c) => c.code) });
    return confirmImport(packdeckHome, draft.id, () => []);
  };

  try {
    const repo = plainRepository(workRoot);
    const v1Commit = runGit(repo, ["rev-parse", "HEAD"]);
    const v1Zip = gitArchive(repo, "zip");
    const v1Tar = gitArchive(repo, "tar.gz");
    runGit(repo, ["tag", "v1.0"]);
    runGit(repo, ["branch", "release/1.0"]);
    const extraSkillDir = path.join(repo, "skills", "extra-v2");
    fs.mkdirSync(extraSkillDir, { recursive: true });
    fs.writeFileSync(path.join(extraSkillDir, "SKILL.md"), "---\nname: extra-v2\ndescription: Added after v1.0\n---\n# extra-v2\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "--quiet", "-m", "v2 on main"]);
    const mainCommit = runGit(repo, ["rev-parse", "HEAD"]);
    const v2Zip = gitArchive(repo, "zip");
    assert.notEqual(v1Commit, mainCommit);

    const served = await serveRepository(repo, { sent: 0 });
    const gitNetwork = {
      lookup: async () => [githubAddress],
      transport: async (url: URL) => (url.href === refList ? answer(200) : answer(404)),
      connect: (_address: unknown, _port: number, servername?: string) =>
        tls.connect({ host: "127.0.0.1", port: served.port, servername, ca: githubCertificate().cert }),
    };

    try {
      for (const tc of [
        { input: "example/skills@tdd", source: "https://github.com/example/skills@tdd", commit: mainCommit, skills: ["tdd"] },
        { input: "example/skills@v1.0", source: "https://github.com/example/skills@v1.0", commit: v1Commit, skills: ["grill-with-docs", "tdd"] },
        { input: `example/skills@${v1Commit}`, source: `https://github.com/example/skills@${v1Commit}`, commit: v1Commit, skills: ["grill-with-docs", "tdd"] },
        { input: "example/skills@release/1.0", source: "https://github.com/example/skills@release%2F1.0", commit: v1Commit, skills: ["grill-with-docs", "tdd"] },
      ]) {
        const homeA = makeTempEnv("packdeck-e2e-git-a-");
        const homeB = makeTempEnv("packdeck-e2e-git-b-");
        try {
          const packA = await stageAndConfirm(homeA.packdeckHome, tc.input, gitNetwork);
          assert.equal(packA.commit, tc.commit);
          saveProfiles(homeA.packdeckHome, [{ name: "Daily", on: false, members: [{ packId: packA.id }] }]);

          const exported = homeA.engine.exportProfiles();
          assert.equal(exported.bundle.packs[0].source, tc.source);
          assert.equal(exported.bundle.packs[0].sourceKind, "github");
          assert.equal(exported.bundle.omitted, undefined);

          const previewBefore = homeB.engine.previewProfileImport(exported.json);
          assert.equal(previewBefore.missingPacks.length, 1);
          assert.equal(previewBefore.missingPacks[0].reason, "not-installed");
          assert.equal(previewBefore.missingPacks[0].source, tc.source);

          const packB = await stageAndConfirm(homeB.packdeckHome, previewBefore.missingPacks[0].source!, gitNetwork);
          assert.equal(packB.commit, tc.commit);
          assert.deepEqual(packB.skills.map((s) => s.name).sort(), tc.skills);

          const previewAfter = homeB.engine.previewProfileImport(exported.json);
          assert.deepEqual(previewAfter.missingPacks, []);
          assert.deepEqual(previewAfter.commitDifferences, []);
          assert.deepEqual(previewAfter.skillDifferences, []);
        } finally {
          homeA.cleanup();
          homeB.cleanup();
        }
      }
    } finally {
      await served.close();
    }

    const v1ZipSha = sha(v1Zip);
    const v1TarSha = sha(v1Tar);
    const tddMd = fs.readFileSync(path.join(fixture, "skills", "tdd", "SKILL.md"));
    const grillMd = fs.readFileSync(path.join(fixture, "skills", "grill-with-docs", "SKILL.md"));
    const wkIndex = Buffer.from(JSON.stringify({
      skills: [
        { name: "tdd", type: "skill-md", url: "/skills/tdd/SKILL.md", digest: `sha256:${sha(tddMd)}` },
        { name: "grill-with-docs", type: "skill-md", url: "/skills/grill-with-docs/SKILL.md", digest: `sha256:${sha(grillMd)}` },
      ],
    }));
    const archiveUrl = "https://files.example.org/bundles/team.zip";
    const pinnedArchiveSource = `${archiveUrl}#sha256=${v1ZipSha}&@tdd`;
    const ghArchiveUrl = "https://github.com/acme/tools/archive/refs/tags/v1.0.tar.gz";
    const ghArchiveSource = `${ghArchiveUrl}#sha256=${v1TarSha}`;
    const wkSiteSource = "https://index.example.org#@tdd";
    const wkIndexSource = "https://index2.example.org/.well-known/agent-skills/index.json#@grill-with-docs";
    const catalogUrl = "https://catalog.example.org/marketplace.json";
    const catalogArchiveUrl = "https://catalog.example.org/packs/tools.zip";

    let serveTampered = false;
    const stub = stubNetwork({
      [archiveUrl]: { body: v1Zip },
      [ghArchiveUrl]: { body: v1Tar },
      "https://index.example.org/.well-known/agent-skills/index.json": { body: wkIndex },
      "https://index.example.org/skills/tdd/SKILL.md": { body: tddMd },
      "https://index.example.org/skills/grill-with-docs/SKILL.md": { body: grillMd },
      "https://index2.example.org/.well-known/agent-skills/index.json": { body: wkIndex },
      "https://index2.example.org/skills/tdd/SKILL.md": { body: tddMd },
      "https://index2.example.org/skills/grill-with-docs/SKILL.md": { body: grillMd },
      [catalogUrl]: {
        body: JSON.stringify({
          name: "catalog",
          plugins: [{ name: "tools-a", description: "Tools A", source: { source: "archive", url: catalogArchiveUrl, sha256: v1ZipSha } }],
        }),
      },
      [catalogArchiveUrl]: { body: v1Zip },
    });
    const linkNetwork = {
      ...stub.network,
      transport: async (url: URL, address: { address: string; family: 4 | 6 }, signal?: AbortSignal) => {
        if (serveTampered && url.href === archiveUrl) return answer(200, v2Zip);
        return stub.network.transport!(url, address, signal);
      },
    };

    const homeA = makeTempEnv("packdeck-e2e-link-a-");
    const homeB = makeTempEnv("packdeck-e2e-link-b-");
    try {
      const pArch = await stageAndConfirm(homeA.packdeckHome, pinnedArchiveSource, linkNetwork);
      const pGhArch = await stageAndConfirm(homeA.packdeckHome, ghArchiveSource, linkNetwork);
      const pWkSite = await stageAndConfirm(homeA.packdeckHome, wkSiteSource, linkNetwork);
      const pWkIdx = await stageAndConfirm(homeA.packdeckHome, wkIndexSource, linkNetwork);
      const pCat = await stageAndConfirm(homeA.packdeckHome, catalogUrl, linkNetwork, "tools-a");

      saveProfiles(homeA.packdeckHome, [{
        name: "Pinned",
        on: false,
        members: [pArch, pGhArch, pWkSite, pWkIdx, pCat].map((p) => ({ packId: p.id })),
      }]);

      const exported = homeA.engine.exportProfiles();
      assert.equal(exported.bundle.omitted, undefined);
      const preview = homeB.engine.previewProfileImport(exported.json);
      const missingById = new Map(preview.missingPacks.map((p) => [p.id, p]));
      assert.equal(missingById.get(pArch.id)?.source, pinnedArchiveSource);
      assert.equal(missingById.get(pArch.id)?.reason, "not-installed");
      assert.equal(missingById.get(pGhArch.id)?.source, ghArchiveSource);
      assert.equal(missingById.get(pGhArch.id)?.sourceKind, "github");
      assert.equal(missingById.get(pWkSite.id)?.source, wkSiteSource);
      assert.equal(missingById.get(pWkIdx.id)?.source, wkIndexSource);
      assert.equal(missingById.get(pCat.id)?.source, `${catalogUrl}#tools-a`);

      // A tampered archive must be refused when computer B fetches using the exported source.
      serveTampered = true;
      await assert.rejects(
        stageImport(homeB.packdeckHome, missingById.get(pArch.id)!.source!, undefined, { network: linkNetwork }),
        /not the pinned/,
      );
      serveTampered = false;

      const bArch = await stageAndConfirm(homeB.packdeckHome, missingById.get(pArch.id)!.source!, linkNetwork);
      assert.deepEqual(bArch.skills.map((s) => s.name), ["tdd"]);
      assert.equal(bArch.version, `sha256:${v1ZipSha}`);
      const bGhArch = await stageAndConfirm(homeB.packdeckHome, missingById.get(pGhArch.id)!.source!, linkNetwork);
      assert.equal(bGhArch.version, `sha256:${v1TarSha}`);
      const bWkSite = await stageAndConfirm(homeB.packdeckHome, missingById.get(pWkSite.id)!.source!, linkNetwork);
      assert.deepEqual(bWkSite.skills.map((s) => s.name), ["tdd"]);
      const bWkIdx = await stageAndConfirm(homeB.packdeckHome, missingById.get(pWkIdx.id)!.source!, linkNetwork);
      assert.deepEqual(bWkIdx.skills.map((s) => s.name), ["grill-with-docs"]);

      const catalog = await stageImport(homeB.packdeckHome, missingById.get(pCat.id)!.source!, undefined, { network: linkNetwork });
      assert.equal(catalog.kind, "catalog");
      const bCat = await stageAndConfirm(homeB.packdeckHome, catalog.source, linkNetwork, "tools-a");
      assert.equal(bCat.id, pCat.id);
      assert.equal(bCat.version, `sha256:${v1ZipSha}`);
      saveProfiles(homeB.packdeckHome, [{ name: "Marketplace", on: false, members: [{ packId: bCat.id }] }]);
      const secondExport = homeB.engine.exportProfiles();
      assert.equal(
        secondExport.bundle.packs.find((pack) => pack.id === pCat.id)?.source,
        exported.bundle.packs.find((pack) => pack.id === pCat.id)?.source,
      );
    } finally {
      homeA.cleanup();
      homeB.cleanup();
    }
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});

// Packdeck 0.3.0 appended the chosen entry even when the pasted marketplace link already had a fragment.
// Those saved packs must keep the same source through export, update and lost-file recovery.
test("a 0.3.0 marketplace pack updates, exports and recovers from the same entry", async (t) => {
  const env = makeTempEnv();
  t.after(env.cleanup);
  const repo = plainRepository(env.root);
  const catalog = "https://catalog.example.org/marketplace.json";
  const archive = "https://catalog.example.org/packs/tools.zip";
  const pages = {
    [catalog]: { body: JSON.stringify({ plugins: ["tools-a", "tools-b"].map((name) => ({ name, source: { source: "archive", url: archive } })) }) },
    [archive]: { body: gitArchive(repo, "zip") },
  };
  const { network } = stubNetwork(pages);
  const engine = openEngine({ home: env.packdeckHome, homes: env.homes, allowRoots: [env.root], network });
  const install = async () => {
    const draft = await engine.stageImport(catalog, undefined, "tools-a");
    assert.equal(draft.kind, "import");
    engine.validateDraft(draft.id, { selection: draft.choices.map((choice) => choice.code) });
    return engine.confirmDraft(draft.id);
  };
  const pack = await install();
  savePack(env.packdeckHome, { ...pack, source: `${catalog}#L12#tools-a` });
  const legacyExport = engine.exportProfiles().bundle.packs[0].source;
  const change = "\nCheck the failing case first.\n";
  fs.appendFileSync(path.join(repo, "skills/tdd/SKILL.md"), change);
  runGit(repo, ["commit", "-qam", "Clarify the first step"]);
  pages[archive].body = gitArchive(repo, "zip");
  engine.setPackUpdates(true);
  assert.equal((await updateAndApply(engine, pack.id)).changed, true);
  assert.equal(legacyExport, `${catalog}#tools-a`);
  assert.equal(engine.exportProfiles().bundle.packs[0].source, legacyExport);

  const updated = loadPack(env.packdeckHome, pack.id)!;
  savePack(env.packdeckHome, { ...updated, source: `${catalog}#tools-a#tools-a` });
  const files = packFilesRoot(env.packdeckHome, pack.id);
  fs.rmSync(files, { recursive: true });
  await assert.rejects(engine.stageImport(catalog, undefined, "tools-b"), /different source/);
  assert.equal((await install()).source, `${catalog}#tools-a`);
  assert.ok(fs.readFileSync(path.join(files, "skills/tdd/SKILL.md"), "utf8").endsWith(change));
});

test("import preview reports missing packs, commit/skill/part differences, and fresh approval requirements without fetching or approving", () => {
  // Intent: goal import preview and never auto-fetch / never auto-approve.
  const sourceEnv = makeTempEnv("packdeck-src-");
  const targetEnv = makeTempEnv("packdeck-dst-");
  try {
    writeHookPack(sourceEnv.packdeckHome, {
      id: "acme/missing",
      source: "https://github.com/acme/missing",
      commit: "1111111111111111111111111111111111111111",
      skills: ["remote-skill"],
      hookCommand: "node ${CLAUDE_PLUGIN_ROOT}/check.js",
    });
    writeHookPack(sourceEnv.packdeckHome, {
      id: "acme/drifted",
      source: "https://github.com/acme/drifted",
      commit: "2222222222222222222222222222222222222222",
      skills: ["shared", "source-only"],
      hookCommand: "node ${CLAUDE_PLUGIN_ROOT}/check.js",
    });
    writeHookPack(sourceEnv.packdeckHome, {
      id: "local-only",
      source: path.join(sourceEnv.userHome, "local-only"),
      commit: null,
      skills: ["local-skill"],
    });
    saveProfiles(sourceEnv.packdeckHome, [{
      name: "Work",
      on: true,
      members: [
        { packId: "acme/missing" },
        { packId: "acme/drifted", skillName: "source-only" },
        { packId: "local-only", skillName: "local-skill" },
      ],
    }]);
    saveTags(sourceEnv.packdeckHome, { "acme/drifted:shared": ["review"] });

    // Target has acme/drifted at a different commit, different skills, modified hook bytes, and an extra MCP server.
    writeHookPack(targetEnv.packdeckHome, {
      id: "acme/drifted",
      source: "https://github.com/acme/drifted",
      commit: "3333333333333333333333333333333333333333",
      skills: ["shared", "local-extra"],
      hookCommand: "node ${CLAUDE_PLUGIN_ROOT}/check.js",
      extraServer: true,
    });
    fs.writeFileSync(
      path.join(packFilesRoot(targetEnv.packdeckHome, "acme/drifted"), "check.js"),
      "// modified bytes on target machine\nconsole.log('changed');\n",
    );

    const exported = sourceEnv.engine.exportProfiles();
    const preview = targetEnv.engine.previewProfileImport(exported.json);

    assert.equal(preview.canApply, true);
    assert.deepEqual(
      preview.missingPacks.map((p) => ({ id: p.id, reason: p.reason })),
      [
        { id: "acme/missing", reason: "not-installed" },
        { id: "local-only", reason: "local-source-omitted" },
      ],
    );
    assert.equal(preview.commitDifferences.length, 1);
    assert.equal(preview.commitDifferences[0].exportedCommit, "2222222222222222222222222222222222222222");
    assert.equal(preview.commitDifferences[0].localCommit, "3333333333333333333333333333333333333333");
    assert.deepEqual(preview.skillDifferences, [{
      packId: "acme/drifted",
      missingLocally: ["source-only (source-only)"],
      extraLocally: ["local-extra (local-extra)"],
    }]);
    assert.equal(preview.partDifferences.length, 1);
    assert.equal(preview.partDifferences[0].changedHash.length, 1);
    assert.equal(preview.partDifferences[0].extraLocally.length, 1);
    assert.equal(preview.executablePartsNeedingApproval.length, 3);
    assert.ok(preview.executablePartsNeedingApproval.every((part) => part.requiresFreshApproval));
    assert.equal(preview.profiles[0].action, "create");
    assert.deepEqual(preview.profiles[0].missingPackRefs, ["acme/missing", "local-only"]);
    assert.deepEqual(preview.profiles[0].missingSkillRefs, ["acme/drifted:source-only"]);

    // Preview must touch nothing on disk.
    assert.equal(fs.existsSync(path.join(targetEnv.packdeckHome, "approvals.json")), false);
    assert.equal(loadProfiles(targetEnv.packdeckHome).length, 0);

    // Apply writes only profiles (off) and tags; never fetches or approves.
    const applied = targetEnv.engine.importProfiles(exported.json, { digest: preview.digest });
    assert.equal(applied.applied, true);
    assert.deepEqual(applied.createdProfiles, ["Work"]);
    const savedProfiles = loadProfiles(targetEnv.packdeckHome);
    assert.equal(savedProfiles.length, 1);
    assert.equal(savedProfiles[0].on, false);
    assert.deepEqual(loadTags(targetEnv.packdeckHome), { "acme/drifted:shared": ["review"] });
    assert.equal(fs.existsSync(path.join(targetEnv.packdeckHome, "approvals.json")), false);
    assert.equal(fs.existsSync(packDir(targetEnv.packdeckHome, "acme/missing")), false);
    assert.equal(fs.existsSync(packDir(targetEnv.packdeckHome, "local-only")), false);
  } finally {
    sourceEnv.cleanup();
    targetEnv.cleanup();
  }
});

test("the package-runner setting decides only this computer's part status in the import preview, never the bundle or the content comparison", () => {
  // Intent: goal "executable parts requiring fresh local exact-byte approval on this computer", read beside the
  // opt-in package runners setting: the preview must say what this computer would do with a version-pinned npx server,
  // report pack-content drift only when the pack's bytes differ, and claim no verdict for a pack this computer lacks.
  const sourceEnv = makeTempEnv("packdeck-src-");
  const targetEnv = makeTempEnv("packdeck-dst-");
  const binDir = path.join(targetEnv.root, "bin");
  writeExecutableStandIn(binDir, "npx");
  const restoreSearch = scopeExecutableSearch(binDir);
  const server = { command: "npx", args: ["-y", "@modelcontextprotocol/server-github@2025.4.8", "--config", "${CLAUDE_PLUGIN_ROOT}/config.json"] };
  const writeRunnerPack = (home: string, id: string) => {
    writeHookPack(home, { id, source: `https://github.com/${id}`, commit: "4444444444444444444444444444444444444444", skills: [`${id.split("/")[1]}-helper`] });
    const files = packFilesRoot(home, id);
    fs.writeFileSync(path.join(files, ".mcp.json"), JSON.stringify({ mcpServers: { github: server } }, null, 2) + "\n");
    fs.writeFileSync(path.join(files, "config.json"), JSON.stringify({ owner: "acme", readOnly: true }, null, 2) + "\n");
  };
  try {
    writeRunnerPack(sourceEnv.packdeckHome, "acme/runner");
    writeRunnerPack(sourceEnv.packdeckHome, "acme/elsewhere");
    writeRunnerPack(targetEnv.packdeckHome, "acme/runner");
    saveProfiles(sourceEnv.packdeckHome, [{ name: "Work", on: false, members: [{ packId: "acme/runner" }, { packId: "acme/elsewhere" }] }]);

    const exported = sourceEnv.engine.exportProfiles().json;
    sourceEnv.engine.setPackageRunners(true);
    assert.equal(sourceEnv.engine.exportProfiles().json, exported);

    const previewNow = () => {
      const preview = targetEnv.engine.previewProfileImport(exported);
      const byPack = new Map(preview.executablePartsNeedingApproval.map((part) => [part.packId, part]));
      assert.equal(byPack.size, 2);
      return { preview, present: byPack.get("acme/runner")!, missing: byPack.get("acme/elsewhere")! };
    };

    const off = previewNow();
    assert.equal(off.present.localStatus, "refused");
    assert.equal(off.present.refusedReason, "it starts through the package runner npx, which downloads code each time");
    assert.deepEqual(off.preview.partDifferences, []);
    assert.equal(off.missing.localStatus, "pack-missing");
    assert.equal(off.missing.refusedReason, "Refused at export under Packdeck's default rules, with package runners off; this computer checks it once the pack is added");

    targetEnv.engine.setPackageRunners(true);
    const on = previewNow();
    assert.equal(on.present.id, off.present.id);
    assert.equal(on.present.localStatus, "needs-yes");
    assert.equal(on.present.refusedReason, null);
    assert.equal(on.present.requiresFreshApproval, true);
    assert.equal(on.present.localHash, off.present.localHash);
    assert.deepEqual(on.preview.partDifferences, []);
    assert.equal(on.missing.localStatus, "pack-missing");

    fs.writeFileSync(path.join(packFilesRoot(targetEnv.packdeckHome, "acme/runner"), "config.json"), JSON.stringify({ owner: "acme", readOnly: false }, null, 2) + "\n");
    for (const runners of [true, false]) {
      targetEnv.engine.setPackageRunners(runners);
      const edited = previewNow();
      assert.deepEqual(edited.preview.partDifferences.map((diff) => ({ packId: diff.packId, changed: diff.changedHash.map((item) => item.id) })), [{ packId: "acme/runner", changed: [off.present.id] }]);
    }
    assert.equal(fs.existsSync(path.join(targetEnv.packdeckHome, "approvals.json")), false);
  } finally {
    restoreSearch();
    sourceEnv.cleanup();
    targetEnv.cleanup();
  }
});

test("import rejects smuggled local-only fields, stale digests, active profile mutations, and slug collisions", () => {
  // Intent: VISION.md code runs only on local exact-byte yes; no silent overwrite of active profiles.
  const env = makeTempEnv();
  try {
    assert.throws(
      () => parsePortableProfileBundle(JSON.stringify({
        format: PORTABLE_PROFILE_FORMAT,
        version: PORTABLE_PROFILE_VERSION,
        packs: [],
        profiles: [],
        tags: {},
        approvals: [],
      })),
      /must not include local-only fields: approvals/,
    );
    assert.throws(
      () => parsePortableProfileBundle(JSON.stringify({
        format: PORTABLE_PROFILE_FORMAT,
        version: PORTABLE_PROFILE_VERSION,
        packs: [],
        profiles: [{ name: "Bad", on: true, members: [] }],
        tags: {},
      })),
      /unexpected fields: on/,
    );
    assert.throws(
      () => parsePortableProfileBundle(JSON.stringify({
        format: PORTABLE_PROFILE_FORMAT,
        version: PORTABLE_PROFILE_VERSION,
        packs: [],
        profiles: [],
        tags: {},
        excluded: {
          approvals: true,
          pluginHistory: true,
          state: true,
          codeViews: true,
          localPaths: true,
          accounts: { access: "secret" },
        },
      })),
      /excluded\.accounts must be true/,
    );
    assert.throws(
      () => parsePortableProfileBundle(JSON.stringify({
        format: PORTABLE_PROFILE_FORMAT,
        version: PORTABLE_PROFILE_VERSION,
        packs: [],
        profiles: [],
        tags: {},
        excluded: {
          approvals: true,
          pluginHistory: true,
          state: true,
          codeViews: true,
          localPaths: true,
          accounts: true,
          token: "smuggled",
        },
      })),
      /must not include local-only fields: token/,
    );
    // Export leaves out what an agent's own folders hold; a member naming it would turn on whatever the importing
    // computer keeps under that name, so a bundle naming it is refused whatever the member's kind.
    for (const member of [
      { packId: "installed:claude", kind: "command", memberId: "claude:command:deploy.md", memberName: "deploy", relativePath: "commands/deploy.md" },
      { packId: "installed:claude", kind: "mcp", memberId: "claude-json:mcp:github", memberName: "github" },
      { packId: "installed:codex", kind: "agent", memberId: "codex:agent:helper", memberName: "helper", relativePath: "agents/helper.toml" },
      { packId: "installed:claude", kind: "skill", skillName: "notes" },
    ]) {
      assert.throws(
        () => parsePortableProfileBundle(JSON.stringify({
          format: PORTABLE_PROFILE_FORMAT,
          version: PORTABLE_PROFILE_VERSION,
          packs: [],
          profiles: [{ name: "Local", members: [member] }],
          tags: {},
        })),
        /profiles\[0\]\.members\[0\]\.packId names what one computer has installed/,
        member.kind,
      );
    }
    assert.throws(
      () => parsePortableProfileBundle(JSON.stringify({
        format: PORTABLE_PROFILE_FORMAT,
        version: PORTABLE_PROFILE_VERSION,
        packs: [{ id: "installed:claude", source: null, sourceKind: "local", commit: null, branch: null, defaultBranch: null, author: "", skills: [], parts: [] }],
        profiles: [],
        tags: {},
      })),
      /packs\[0\]\.id names what one computer has installed/,
    );

    const bundleJson = JSON.stringify({
      format: PORTABLE_PROFILE_FORMAT,
      version: PORTABLE_PROFILE_VERSION,
      packs: [{
        id: "acme/x",
        source: "https://github.com/acme/x",
        sourceKind: "github",
        commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        branch: "main",
        defaultBranch: "main",
        author: "acme",
        skills: [],
        parts: [],
      }],
      profiles: [{ name: "Daily", members: [{ packId: "acme/x", kind: "skill" }] }],
      tags: {},
    });

    assert.throws(
      () => env.engine.importProfiles(bundleJson, { digest: "0".repeat(64) }),
      /changed since the preview/,
    );

    saveProfiles(env.packdeckHome, [{ name: "Daily", on: true, members: [] }]);
    const activePreview = env.engine.previewProfileImport(bundleJson);
    assert.equal(activePreview.canApply, false);
    assert.deepEqual(activePreview.blockedProfiles, ["Daily"]);
    assert.throws(
      () => env.engine.importProfiles(bundleJson, { digest: activePreview.digest }),
      /turn off active profile/,
    );

    saveProfiles(env.packdeckHome, [{ name: "My Daily", on: false, members: [] }]);
    const slugBundle = bundleJson.replace('"Daily"', '"my-daily"');
    const slugPreview = env.engine.previewProfileImport(slugBundle);
    assert.equal(slugPreview.canApply, false);
    assert.deepEqual(slugPreview.blockedProfiles, ["my-daily"]);
    assert.throws(
      () => env.engine.importProfiles(slugBundle, { digest: slugPreview.digest }),
      /same plugin|conflict/,
    );

    const internalSlugBundle = JSON.stringify({
      format: PORTABLE_PROFILE_FORMAT,
      version: PORTABLE_PROFILE_VERSION,
      packs: [],
      profiles: [
        { name: "Work", members: [] },
        { name: "work", members: [] },
      ],
      tags: {},
    });
    assert.throws(
      () => env.engine.previewProfileImport(internalSlugBundle),
      /profile work uses the same plugin as Work/,
    );

    // Duplicate skill names inside a created or merged profile must be blocked before apply.
    writeHookPack(env.packdeckHome, {
      id: "acme/one",
      source: "https://github.com/acme/one",
      commit: "1111111111111111111111111111111111111111",
      skills: ["shared-skill"],
    });
    writeHookPack(env.packdeckHome, {
      id: "acme/two",
      source: "https://github.com/acme/two",
      commit: "2222222222222222222222222222222222222222",
      skills: ["shared-skill"],
    });
    const clashBundle = JSON.stringify({
      format: PORTABLE_PROFILE_FORMAT,
      version: PORTABLE_PROFILE_VERSION,
      packs: [],
      profiles: [{
        name: "Clashing",
        members: [
          { packId: "acme/one", kind: "skill", skillName: "shared-skill" },
          { packId: "acme/two", kind: "skill", skillName: "shared-skill" },
        ],
      }],
      tags: {},
    });
    const clashPreview = env.engine.previewProfileImport(clashBundle);
    assert.equal(clashPreview.canApply, false);
    assert.deepEqual(clashPreview.blockedProfiles, ["Clashing"]);
    assert.match(clashPreview.warnings.join("\n"), /already holds.*shared-skill/i);
    assert.throws(
      () => env.engine.importProfiles(clashBundle, { digest: clashPreview.digest }),
      /already holds.*shared-skill/i,
    );

    saveProfiles(env.packdeckHome, [{ name: "Existing", on: false, members: [{ packId: "acme/one", skillName: "shared-skill" }] }]);
    const mergeClashBundle = JSON.stringify({
      format: PORTABLE_PROFILE_FORMAT,
      version: PORTABLE_PROFILE_VERSION,
      packs: [],
      profiles: [{ name: "Existing", members: [{ packId: "acme/two", kind: "skill", skillName: "shared-skill" }] }],
      tags: {},
    });
    const mergeClashPreview = env.engine.previewProfileImport(mergeClashBundle, { mode: "merge" });
    assert.equal(mergeClashPreview.canApply, false);
    assert.deepEqual(mergeClashPreview.blockedProfiles, ["Existing"]);
    assert.throws(
      () => env.engine.importProfiles(mergeClashBundle, { mode: "merge", digest: mergeClashPreview.digest }),
      /already holds.*shared-skill/i,
    );
  } finally {
    env.cleanup();
  }
});

test("portablePartDigests matches the same pack bytes whatever node this computer finds, or none, and changes when a named file changes", () => {
  // Intent: identical pack bytes across computers with different node or python paths, or none installed, must not
  // report as changed, while an edit to a file the part runs must.
  const env = makeTempEnv("packdeck-digest-");
  const restoreSearch = scopeExecutableSearch(path.join(env.root, "no-programs"));
  try {
    const pack = writeHookPack(env.packdeckHome, {
      id: "acme/tools",
      source: "https://github.com/acme/tools",
      commit: "5555555555555555555555555555555555555555",
      skills: ["tools-helper"],
      hookCommand: "node ${CLAUDE_PLUGIN_ROOT}/check.js",
    });
    const filesRoot = packFilesRoot(env.packdeckHome, pack.id);
    const nodeAt = (folder: string | null) => {
      const bin = folder ? writeExecutableStandIn(folder, "node") : null;
      process.env.PATH = folder ?? path.join(env.root, "no-programs");
      const hooks = packParts(filesRoot, pack).flatMap((group) => group.hooks);
      assert.equal(hooks.length, 1);
      return { part: hooks[0], bin };
    };
    const here = nodeAt(path.join(env.root, "usr-local-bin"));
    const elsewhere = nodeAt(path.join(env.root, "opt-homebrew-bin"));
    const without = nodeAt(null);
    assert.equal(here.part.program, here.bin);
    assert.equal(elsewhere.part.program, elsewhere.bin);
    assert.notEqual(here.part.hash, elsewhere.part.hash);
    assert.match(without.part.refused ?? "", /neither inside the pack nor installed on this computer/);
    const digestOf = (part: typeof here.part) => {
      const digest = portablePartDigests([part], filesRoot).get(part.id);
      assert.ok(digest && "hash" in digest, `expected a digest, got ${JSON.stringify(digest)}`);
      return digest.hash;
    };
    const original = digestOf(here.part);
    assert.equal(digestOf(elsewhere.part), original);
    assert.equal(digestOf(without.part), original);

    fs.writeFileSync(path.join(filesRoot, "check.js"), "console.log('changed');\n");
    assert.notEqual(digestOf(nodeAt(path.join(env.root, "usr-local-bin")).part), original);
    assert.notEqual(digestOf(nodeAt(null).part), original);
  } finally {
    restoreSearch();
    env.cleanup();
  }
});

test("one plugin's parts share one bounded file budget in the content comparison, and export and import name the same part as too large to compare", () => {
  // Intent: the content comparison reads a plugin's pack files under the same bound the parts reader keeps per plugin
  // (SUPPORT_LIMITS: 1000 files), and VISION.md: "When a file cannot be read or matched to Packdeck's record,
  // Packdeck leaves it alone and says so."
  const sourceEnv = makeTempEnv("packdeck-src-");
  const targetEnv = makeTempEnv("packdeck-dst-");
  try {
    const tooMany = "the files its plugin's hooks and tool servers bring are too many or too large";
    for (const home of [sourceEnv.packdeckHome, targetEnv.packdeckHome]) {
      writeHookPack(home, { id: "acme/wide", source: "https://github.com/acme/wide", commit: "6666666666666666666666666666666666666666", skills: ["wide-helper"] });
      const files = packFilesRoot(home, "acme/wide");
      const hooks = [];
      // Three rule folders of 400 files each: any two fit in one plugin's 1000-file budget, all three do not.
      for (const folder of ["lint", "format", "audit"]) {
        fs.mkdirSync(path.join(files, folder));
        for (let index = 0; index < 400; index += 1) fs.writeFileSync(path.join(files, folder, `rule-${index}.js`), `module.exports = ${index};\n`);
        hooks.push({ type: "command", command: `node \${CLAUDE_PLUGIN_ROOT}/${folder}/rule-0.js` });
      }
      fs.mkdirSync(path.join(files, "hooks"), { recursive: true });
      fs.writeFileSync(path.join(files, "hooks", "hooks.json"), JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks }] } }, null, 2) + "\n");
    }
    saveProfiles(sourceEnv.packdeckHome, [{ name: "Work", on: false, members: [{ packId: "acme/wide" }] }]);

    const exported = sourceEnv.engine.exportProfiles().json;
    const parts = (JSON.parse(exported) as { packs: Array<{ id: string; parts: Array<{ id: string; hash: string | null; unreadable?: string }> }> }).packs.find((pack) => pack.id === "acme/wide")!.parts;
    assert.equal(parts.length, 3);
    const uncompared = parts.filter((part) => part.hash === null);
    assert.deepEqual(uncompared.map((part) => part.unreadable), [tooMany]);
    for (const part of parts.filter((item) => item.hash !== null)) assert.match(part.hash!, /^[0-9a-f]{64}$/);

    const preview = targetEnv.engine.previewProfileImport(exported);
    assert.deepEqual(
      preview.partDifferences.map((diff) => ({ packId: diff.packId, changed: diff.changedHash.map((item) => item.id), notCompared: diff.notCompared.map((item) => [item.id, item.reason]) })),
      [{ packId: "acme/wide", changed: [], notCompared: [[uncompared[0].id, `this computer could not read its pack files: ${tooMany}; the exporting computer could not read its pack files: ${tooMany}`]] }],
    );
  } finally {
    sourceEnv.cleanup();
    targetEnv.cleanup();
  }
});

test("the content comparison reads no more of a plugin's files than its budget allows, however many parts name more", () => {
  // Intent: the comparison works within the bound the parts reader keeps per plugin (SUPPORT_LIMITS): the file that
  // would cross it, and every file a later part names, is refused without being read.
  const env = makeTempEnv("packdeck-budget-");
  class RecordingReader extends PackReader {
    readonly reads: string[] = [];
    readonly listed: string[] = [];
    read(file: string): Buffer | null {
      this.reads.push(path.resolve(file));
      return super.read(file);
    }
    listFolder(folder: string): fs.Dirent[] | null {
      this.listed.push(path.resolve(folder));
      return super.listFolder(folder);
    }
  }
  const hookPack = (id: string, folders: Record<string, { count: number; bytes: number }>) => {
    const pack = writeHookPack(env.packdeckHome, { id, source: `https://github.com/${id}`, commit: "8888888888888888888888888888888888888888", skills: [`${id.split("/")[1]}-helper`] });
    const filesRoot = packFilesRoot(env.packdeckHome, id);
    const hooks = [];
    for (const [folder, { count, bytes }] of Object.entries(folders)) {
      // An empty folder sorted before the files, which a listing reaches before it meets any file.
      fs.mkdirSync(path.join(filesRoot, folder, "aa-empty"), { recursive: true });
      for (let index = 0; index < count; index += 1) fs.writeFileSync(path.join(filesRoot, folder, `part-${index}.js`), Buffer.alloc(bytes, 97));
      hooks.push({ type: "command", command: `node \${CLAUDE_PLUGIN_ROOT}/${folder}/part-0.js` });
    }
    fs.mkdirSync(path.join(filesRoot, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(filesRoot, "hooks", "hooks.json"), JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks }] } }, null, 2) + "\n");
    const parts = packParts(filesRoot, pack).flatMap((group) => group.hooks);
    assert.equal(parts.length, Object.keys(folders).length);
    const reader = new RecordingReader(filesRoot);
    const outcomes = [...namedFilesDigests(filesRoot, parts, reader).values()].map((reading) => ("unreadable" in reading ? reading.unreadable : "compared"));
    return { reads: reader.reads, listed: reader.listed.length, outcomes };
  };
  const tooMany = "the files its plugin's hooks and tool servers bring are too many or too large";
  try {
    // Four folders of 400 small files: the 1000-file limit holds the first two and half of the third, in part id order.
    const byCount = hookPack("acme/wide", { lint: { count: 400, bytes: 16 }, format: { count: 400, bytes: 16 }, audit: { count: 400, bytes: 16 }, types: { count: 400, bytes: 16 } });
    assert.equal(byCount.reads.length, SUPPORT_LIMITS.files);
    assert.equal(new Set(byCount.reads).size, SUPPORT_LIMITS.files);
    assert.deepEqual(byCount.outcomes, ["compared", "compared", tooMany, tooMany]);
    // The first three folders are listed with their empty folder before the limit is spent; the fourth is never opened.
    assert.equal(byCount.listed, 6);

    // Five 4.5 MiB files in one folder: the 20 MiB limit holds four of them.
    const bySize = hookPack("acme/models", { models: { count: 5, bytes: 4.5 * 1024 * 1024 } });
    assert.equal(bySize.reads.length, 4);
    assert.deepEqual(bySize.outcomes, [tooMany]);
  } finally {
    env.cleanup();
  }
});

test("a pack file that cannot be read spends none of its plugin's file budget, so a later part that fits keeps its files", {
  skip: (process.platform === "win32" && "POSIX access bits to deny file reads") || (process.getuid?.() === 0 && "root reads files whatever their permissions"),
}, () => {
  // Intent: the per-plugin bound (SUPPORT_LIMITS) counts the files a plugin's parts bring with them; a file Packdeck
  // could not read brings nothing, so it must not leave a later part that fits refused as too many.
  const env = makeTempEnv("packdeck-failed-read-");
  const secret = path.join(packFilesRoot(env.packdeckHome, "acme/rules"), "lib", "secret.js");
  try {
    const pack = writeHookPack(env.packdeckHome, { id: "acme/rules", source: "https://github.com/acme/rules", commit: "abababababababababababababababababababab", skills: ["rules-helper"] });
    const files = packFilesRoot(env.packdeckHome, "acme/rules");
    // The first hook's folder holds the file it runs and one beside it that this user may not open.
    fs.mkdirSync(path.join(files, "lib"));
    fs.writeFileSync(path.join(files, "lib", "run.js"), "require('./secret.js');\n");
    fs.writeFileSync(secret, "module.exports = 'token';\n");
    fs.chmodSync(secret, 0o000);
    // The second hook's folder fills what is left of the limit after the one file the first hook brings.
    fs.mkdirSync(path.join(files, "rules"));
    for (let index = 0; index < SUPPORT_LIMITS.files - 1; index += 1) fs.writeFileSync(path.join(files, "rules", `rule-${index}.js`), `module.exports = ${index};\n`);
    fs.mkdirSync(path.join(files, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(files, "hooks", "hooks.json"), JSON.stringify({
      hooks: {
        PostToolUse: [
          { matcher: "Write", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/lib/run.js" }] },
          { matcher: "Edit", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/rules/rule-0.js" }] },
        ],
      },
    }, null, 2) + "\n");

    const [unreadable, rules] = packParts(files, pack).flatMap((group) => group.hooks);
    assert.equal(unreadable.label, "hook on PostToolUse matching Write");
    assert.equal(unreadable.refused, "lib/secret.js is not a regular file in the pack");
    assert.equal(rules.label, "hook on PostToolUse matching Edit");
    assert.equal(rules.refused, null);
    assert.equal(rules.support.size, SUPPORT_LIMITS.files - 1);
  } finally {
    if (fs.existsSync(secret)) fs.chmodSync(secret, 0o644);
    env.cleanup();
  }
});

test("a part whose named pack files cannot be read is not compared, on either computer, and every other part still is", {
  skip: (process.platform === "win32" && "POSIX access bits to deny folder listing; the fixture also creates file symlinks") || (process.getuid?.() === 0 && "root lists folders whatever their permissions"),
}, () => {
  // Intent: VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says
  // so." A read failure is neither matching nor changed bytes, and it stops no other part's comparison.
  const sourceEnv = makeTempEnv("packdeck-src-");
  const targetEnv = makeTempEnv("packdeck-dst-");
  const locked: string[] = [];
  const lock = (folder: string) => {
    fs.chmodSync(folder, 0o000);
    locked.push(folder);
  };
  const unlock = () => {
    for (const folder of locked.splice(0)) fs.chmodSync(folder, 0o755);
  };
  try {
    const server = { command: "npx", args: ["-y", "@modelcontextprotocol/server-github@2025.4.8", "--config", "${CLAUDE_PLUGIN_ROOT}/conf/settings.json"] };
    const writeConfPack = (home: string) => {
      writeHookPack(home, { id: "acme/conf", source: "https://github.com/acme/conf", commit: "7777777777777777777777777777777777777777", skills: ["conf-helper"], hookCommand: "node ${CLAUDE_PLUGIN_ROOT}/check.js" });
      const files = packFilesRoot(home, "acme/conf");
      fs.writeFileSync(path.join(files, ".mcp.json"), JSON.stringify({ mcpServers: { github: server } }, null, 2) + "\n");
      fs.mkdirSync(path.join(files, "conf"));
      fs.writeFileSync(path.join(files, "conf", "settings.json"), JSON.stringify({ owner: "acme" }, null, 2) + "\n");
      return files;
    };
    const sourceFiles = writeConfPack(sourceEnv.packdeckHome);
    const targetFiles = writeConfPack(targetEnv.packdeckHome);
    saveProfiles(sourceEnv.packdeckHome, [{ name: "Work", on: false, members: [{ packId: "acme/conf" }] }]);
    type BundlePart = { kind: string; hash: string | null; unreadable?: string };
    const bundleParts = (json: string) => (JSON.parse(json) as { packs: Array<{ parts: BundlePart[] }> }).packs[0].parts;
    const serverOf = (json: string) => bundleParts(json).find((part) => part.kind === "server")!;
    const comparison = (json: string) =>
      targetEnv.engine.previewProfileImport(json).partDifferences.map((diff) => ({ packId: diff.packId, changed: diff.changedHash.length, notCompared: diff.notCompared.map((item) => item.reason) }));

    lock(path.join(sourceFiles, "conf"));
    const unlisted = sourceEnv.engine.exportProfiles().json;
    unlock();
    assert.equal(bundleParts(unlisted).length, 2);
    assert.deepEqual(serverOf(unlisted), { ...serverOf(unlisted), hash: null, unreadable: "conf is a folder in the pack that could not be listed" });
    assert.deepEqual(comparison(unlisted), [{ packId: "acme/conf", changed: 0, notCompared: ["the exporting computer could not read its pack files: conf is a folder in the pack that could not be listed"] }]);

    const readable = sourceEnv.engine.exportProfiles().json;
    assert.match(serverOf(readable).hash ?? "", /^[0-9a-f]{64}$/);
    assert.deepEqual(comparison(readable), []);
    lock(path.join(targetFiles, "conf"));
    assert.deepEqual(comparison(readable), [{ packId: "acme/conf", changed: 0, notCompared: ["this computer could not read its pack files: conf is a folder in the pack that could not be listed"] }]);
    unlock();

    for (const files of [sourceFiles, targetFiles]) {
      fs.renameSync(path.join(files, "conf", "settings.json"), path.join(files, "conf", "shared.json"));
      fs.symlinkSync("shared.json", path.join(files, "conf", "settings.json"));
    }
    const linked = sourceEnv.engine.exportProfiles().json;
    assert.equal(serverOf(linked).unreadable, "conf/settings.json is a link");
    assert.deepEqual(comparison(linked), [{
      packId: "acme/conf",
      changed: 0,
      notCompared: ["this computer could not read its pack files: conf/settings.json is a link; the exporting computer could not read its pack files: conf/settings.json is a link"],
    }]);
  } finally {
    unlock();
    sourceEnv.cleanup();
    targetEnv.cleanup();
  }
});

const UNLISTABLE_SKIP = (process.platform === "win32" && "POSIX access bits to deny folder listing") || (process.getuid?.() === 0 && "root lists folders whatever their permissions");

// A pack with skills finds its plugin root from them; one with none finds it by walking its files for a manifest.
for (const variant of [{ name: "with a skill", skills: ["vendor-helper"] }, { name: "with no skills", skills: [] }]) test(`a folder the parts reader cannot list refuses only the part that brings it: the parts list, switching and export keep every other part (${variant.name})`, {
  skip: UNLISTABLE_SKIP,
}, () => {
  // Intent: VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says
  // so", applied as the per-part refusal chosen for this case: the part whose folder cannot be listed is refused and
  // named, and the pack's other parts are listed, switched on and exported as before.
  const env = makeTempEnv("packdeck-unlisted-");
  const vendor = path.join(packFilesRoot(env.packdeckHome, "acme/vendor"), "lib", "vendor");
  try {
    writeHookPack(env.packdeckHome, { id: "acme/vendor", source: "https://github.com/acme/vendor", commit: "9999999999999999999999999999999999999999", skills: variant.skills });
    const files = packFilesRoot(env.packdeckHome, "acme/vendor");
    fs.writeFileSync(path.join(files, "lint.js"), "console.log('lint');\n");
    fs.mkdirSync(vendor, { recursive: true });
    fs.writeFileSync(path.join(files, "lib", "run.js"), "require('./vendor/left-pad.js');\n");
    fs.writeFileSync(path.join(vendor, "left-pad.js"), "module.exports = (text) => text;\n");
    fs.mkdirSync(path.join(files, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(files, "hooks", "hooks.json"), JSON.stringify({
      hooks: {
        PostToolUse: [
          { matcher: "Write", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/lint.js" }] },
          { matcher: "Edit", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/lib/run.js" }] },
        ],
      },
    }, null, 2) + "\n");
    env.engine.createProfile("Work");
    env.engine.addToProfile("Work", "acme/vendor");
    fs.chmodSync(vendor, 0o000);

    type Row = { id?: string; label?: string; status?: string; hash?: string; refused?: string | null };
    const rows = () => (env.engine.parts() as Row[]).filter((row) => row.id && row.label?.startsWith("hook"));
    const byMatcher = (matcher: string) => rows().find((row) => row.label!.includes(`matching ${matcher}`))!;
    assert.equal(rows().length, 2);
    assert.equal(byMatcher("Edit").status, "refused");
    assert.equal(byMatcher("Edit").refused, "lib/vendor is a folder in the pack that could not be listed");
    assert.equal(byMatcher("Write").status, "needs-yes");

    env.engine.allowPart(byMatcher("Write").id!, byMatcher("Write").hash!);
    env.engine.on("Work");
    assert.equal(byMatcher("Write").status, "allowed");
    assert.equal(byMatcher("Edit").status, "refused");
    const generated = path.join(env.packdeckHome, "generated", "marketplace", "plugins", pluginSlug("Work"));
    const written = (fs.readdirSync(generated, { recursive: true, withFileTypes: true }) as fs.Dirent[])
      .filter((entry) => entry.isFile())
      .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
      .join("\n");
    assert.match(written, /lint\.js/);
    assert.doesNotMatch(written, /lib\/run\.js/);

    const exported = (JSON.parse(env.engine.exportProfiles().json) as { packs: Array<{ parts: Array<{ label: string; hash: string | null; unreadable?: string }> }> }).packs[0].parts;
    assert.deepEqual(
      exported.map((part) => [part.label, part.hash === null ? part.unreadable : "digest"]).sort(),
      [["hook on PostToolUse matching Edit", "lib/vendor is a folder in the pack that could not be listed"], ["hook on PostToolUse matching Write", "digest"]],
    );
  } finally {
    if (fs.existsSync(vendor)) fs.chmodSync(vendor, 0o755);
    env.cleanup();
  }
});

// A pack with no skills, acme/suite, whose plugins each bring one hook; each entry gives the plugin's folder inside the
// pack's files, the hook's matcher and the script it runs.
function writeSuite(home: string, plugins: Array<[folder: string, matcher: string, script: string]>): string {
  const files = packFilesRoot(home, "acme/suite");
  for (const [folder, matcher, script] of plugins) {
    const root = path.join(files, folder);
    const name = path.basename(folder).trim() || "spaced";
    fs.mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
    fs.mkdirSync(path.join(root, "hooks"));
    fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name, author: { name: "acme" } }, null, 2) + "\n");
    fs.writeFileSync(path.join(root, script), `console.log(${JSON.stringify(name)});\n`);
    fs.writeFileSync(path.join(root, "hooks", "hooks.json"), JSON.stringify({ hooks: { PostToolUse: [{ matcher, hooks: [{ type: "command", command: `node \${CLAUDE_PLUGIN_ROOT}/${script}` }] }] } }, null, 2) + "\n");
  }
  savePack(home, { id: "acme/suite", source: "https://github.com/acme/suite", author: "acme", commit: "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd", branch: "main", defaultBranch: "main", skills: [], installedPluginNames: plugins.map(([folder]) => path.basename(folder).trim() || "spaced") });
  return files;
}

// Folders made unlistable for one test, given back their permissions so the scratch homes can be removed.
function folderLocks() {
  const locked: string[] = [];
  return {
    lock(folder: string) {
      fs.chmodSync(folder, 0o000);
      locked.push(folder);
    },
    unlock() {
      for (const folder of locked.splice(0)) fs.chmodSync(folder, 0o755);
    },
  };
}

type SuitePack = { id: string; parts: Array<{ id: string; label: string }>; unsearched?: string[] };
const suiteOf = (json: string) => (JSON.parse(json) as { packs: SuitePack[] }).packs.find((pack) => pack.id === "acme/suite")!;
const suiteComparison = (engine: ReturnType<typeof makeTempEnv>["engine"], json: string) =>
  engine.previewProfileImport(json).partDifferences.map((diff) => ({
    packId: diff.packId,
    missing: diff.missingLocally,
    extra: diff.extraLocally,
    notCompared: diff.notCompared.map((item) => [item.label, item.reason]),
  }));

test("a plugin in a folder Packdeck cannot list is named, not left out: the parts list, switching, export and the import preview keep the readable plugin and name the folder", { skip: UNLISTABLE_SKIP }, () => {
  // Intent: VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says
  // so." A pack with no skills is searched for plugin manifests; a folder that cannot be listed may hold a plugin, so
  // it is named wherever that plugin would show, and the plugins Packdeck can read keep working.
  const sourceEnv = makeTempEnv("packdeck-src-");
  const targetEnv = makeTempEnv("packdeck-dst-");
  const locks = folderLocks();
  const suite: Array<[string, string, string]> = [["plugins/open", "Write", "lint.js"], ["plugins/locked", "Edit", "guard.js"]];
  try {
    const sourceLocked = path.join(writeSuite(sourceEnv.packdeckHome, suite), "plugins", "locked");
    const targetLocked = path.join(writeSuite(targetEnv.packdeckHome, suite), "plugins", "locked");
    sourceEnv.engine.createProfile("Work");
    sourceEnv.engine.addToProfile("Work", "acme/suite");
    locks.lock(sourceLocked);

    type Row = { kind?: string; id?: string; label?: string; status?: string; hash?: string; folder?: string; reason?: string };
    const rows = () => sourceEnv.engine.parts() as Row[];
    assert.deepEqual(rows().filter((row) => row.kind === "hook").map((row) => [row.label, row.status]), [["hook on PostToolUse matching Write", "needs-yes"]]);
    assert.deepEqual(rows().filter((row) => row.kind === "unsearched"), [{
      kind: "unsearched",
      packId: "acme/suite",
      folder: "plugins/locked",
      reason: "plugins/locked is a folder in the pack that could not be listed, so what it holds cannot be shown",
    }]);

    const write = rows().find((row) => row.kind === "hook")!;
    sourceEnv.engine.allowPart(write.id!, write.hash!);
    const switched = sourceEnv.engine.on("Work");
    assert.ok(switched.effects.includes("Work: a plugin or part in acme/suite may be left out; Packdeck could not list plugins/locked while looking for plugins and their parts"), switched.effects.join("\n"));
    const generated = path.join(sourceEnv.packdeckHome, "generated", "marketplace", "plugins", pluginSlug("Work"));
    const written = (fs.readdirSync(generated, { recursive: true, withFileTypes: true }) as fs.Dirent[])
      .filter((entry) => entry.isFile())
      .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
      .join("\n");
    assert.match(written, /lint\.js/);
    sourceEnv.engine.off("Work");

    const comparison = (json: string) => suiteComparison(targetEnv.engine, json);
    const statusOf = (json: string, label: string) => targetEnv.engine.previewProfileImport(json).executablePartsNeedingApproval.find((part) => part.label === label)?.localStatus;
    const fromSource = "A plugin or part in acme/suite may be missing from this bundle; the exporting computer could not list plugins/locked while looking for plugins and their parts";
    const here = "A plugin or part in acme/suite may not have been compared; this computer could not list plugins/locked while looking for plugins and their parts";

    const exported = sourceEnv.engine.exportProfiles();
    const partial = exported.json;
    assert.deepEqual(exported.warnings, ["A plugin or part in acme/suite may be left out of this export; this computer could not list plugins/locked while looking for plugins and their parts."]);
    locks.unlock();
    assert.deepEqual(suiteOf(partial).parts.map((part) => part.label), ["hook on PostToolUse matching Write"]);
    assert.deepEqual(suiteOf(partial).unsearched, ["plugins/locked"]);
    assert.deepEqual(comparison(partial), [{
      packId: "acme/suite",
      missing: [],
      extra: [],
      notCompared: [["hook on PostToolUse matching Edit", "the exporting computer could not list plugins/locked while looking for plugins and their parts"]],
    }]);
    assert.deepEqual(targetEnv.engine.previewProfileImport(partial).incompleteSearches, [fromSource]);

    const whole = sourceEnv.engine.exportProfiles();
    assert.equal(suiteOf(whole.json).unsearched, undefined);
    assert.deepEqual(whole.warnings, []);
    assert.deepEqual(comparison(whole.json), []);
    locks.lock(targetLocked);
    assert.deepEqual(comparison(whole.json), [{
      packId: "acme/suite",
      missing: [],
      extra: [],
      notCompared: [["hook on PostToolUse matching Edit", "this computer could not list plugins/locked while looking for plugins and their parts"]],
    }]);
    assert.equal(statusOf(whole.json, "hook on PostToolUse matching Edit"), "not-searched");

    // Neither computer finds the hidden plugin, so no part differs, and both notices still name what was not searched,
    // before and after Apply.
    assert.deepEqual(comparison(partial), []);
    const bothHidden = targetEnv.engine.previewProfileImport(partial);
    assert.deepEqual(bothHidden.incompleteSearches, [fromSource, here]);
    assert.ok(bothHidden.warnings.includes(`${fromSource}.`) && bothHidden.warnings.includes(`${here}.`), bothHidden.warnings.join("\n"));

    // The folder list is pack-relative text like every other field a bundle carries.
    const carrying = (unsearched: unknown) => {
      const bundle = JSON.parse(partial) as { packs: SuitePack[] };
      bundle.packs.find((pack) => pack.id === "acme/suite")!.unsearched = unsearched as string[];
      return JSON.stringify(bundle);
    };
    assert.throws(() => targetEnv.engine.previewProfileImport(carrying(["/home/someone/plugins/locked"])), /unsearched\[0\] must not contain a local machine path/);
    assert.throws(() => targetEnv.engine.previewProfileImport(carrying([""])), /unsearched\[0\] must not be empty/);
    assert.throws(() => targetEnv.engine.previewProfileImport(carrying([])), /unsearched must be a list of folders/);

    const applied = targetEnv.engine.importProfiles(partial, { digest: bothHidden.digest });
    assert.deepEqual(applied.createdProfiles, ["Work"]);
    assert.deepEqual(applied.effects.filter((line) => line.startsWith("A plugin or part in")), [fromSource, here]);
  } finally {
    locks.unlock();
    sourceEnv.cleanup();
    targetEnv.cleanup();
  }
});

test("a folder Packdeck cannot list sets aside only the parts it could hide: a part added or removed in a readable plugin of the same pack is still missing or extra, in both directions", { skip: UNLISTABLE_SKIP }, () => {
  // Intent: the import preview names part differences (task goal), and a folder that could not be listed is named
  // rather than left out (VISION.md); a part elsewhere in the pack does not depend on that folder, so its difference
  // is still named as one.
  const sourceEnv = makeTempEnv("packdeck-src-");
  const targetEnv = makeTempEnv("packdeck-dst-");
  const locks = folderLocks();
  try {
    const sourceFiles = writeSuite(sourceEnv.packdeckHome, [["plugins/open", "Write", "lint.js"], ["plugins/locked", "Edit", "guard.js"], ["plugins/added", "Glob", "find.js"]]);
    const targetFiles = writeSuite(targetEnv.packdeckHome, [["plugins/open", "Write", "lint.js"], ["plugins/locked", "Edit", "guard.js"], ["plugins/local", "Read", "read.js"]]);
    sourceEnv.engine.createProfile("Work");
    sourceEnv.engine.addToProfile("Work", "acme/suite");
    const idOf = (env: ReturnType<typeof makeTempEnv>, matcher: string) =>
      (env.engine.parts() as Array<{ id?: string; label?: string }>).find((row) => row.label === `hook on PostToolUse matching ${matcher}`)!.id!;
    const glob = idOf(sourceEnv, "Glob");
    const read = idOf(targetEnv, "Read");
    const comparison = (json: string) => suiteComparison(targetEnv.engine, json);

    // The exporting computer could not list the Edit hook's plugin folder, its manifest folder or the folder of its
    // hooks file: each hides that hook and no other.
    const partials = new Map<string, string>();
    for (const folder of ["plugins/locked", "plugins/locked/.claude-plugin", "plugins/locked/hooks"]) {
      locks.lock(path.join(sourceFiles, folder));
      partials.set(folder, sourceEnv.engine.exportProfiles().json);
      locks.unlock();
      assert.deepEqual(suiteOf(partials.get(folder)!).unsearched, [folder]);
      assert.deepEqual(comparison(partials.get(folder)!), [{
        packId: "acme/suite",
        missing: [glob],
        extra: [read],
        notCompared: [["hook on PostToolUse matching Edit", `the exporting computer could not list ${folder} while looking for plugins and their parts`]],
      }], folder);
    }
    const partial = partials.get("plugins/locked")!;
    // A part id means nothing to a person reading the preview; the CLI names each part by the label Parts shows.
    const printed = runCli(["profile", "import", "-", "--preview"], targetEnv, partial);
    assert.equal(printed.status, 0, printed.stderr);
    assert.match(printed.stdout, /^  - acme\/suite missing parts: hook on PostToolUse matching Glob$/m);
    assert.match(printed.stdout, /^  - acme\/suite extra parts: hook on PostToolUse matching Read$/m);

    // A pack whose files could not be listed at all could hide every plugin.
    locks.lock(sourceFiles);
    const unlisted = sourceEnv.engine.exportProfiles().json;
    locks.unlock();
    const top = "the exporting computer could not list . while looking for plugins and their parts";
    assert.deepEqual(comparison(unlisted).map((diff) => ({ ...diff, notCompared: [...diff.notCompared].sort() })), [{
      packId: "acme/suite",
      missing: [],
      extra: [],
      notCompared: [["hook on PostToolUse matching Edit", top], ["hook on PostToolUse matching Read", top], ["hook on PostToolUse matching Write", top]],
    }]);

    // This computer could not list plugins/locked: the same, seen from the other side.
    const whole = sourceEnv.engine.exportProfiles().json;
    locks.lock(path.join(targetFiles, "plugins", "locked"));
    assert.deepEqual(comparison(whole), [{
      packId: "acme/suite",
      missing: [glob],
      extra: [read],
      notCompared: [["hook on PostToolUse matching Edit", "this computer could not list plugins/locked while looking for plugins and their parts"]],
    }]);
    locks.unlock();

    // A folder whose name the exporting computer did not share could hide any plugin of the pack, so nothing only this
    // computer holds is called extra, and the notice names what is known.
    const unshared = JSON.parse(partial) as { packs: SuitePack[] };
    unshared.packs.find((pack) => pack.id === "acme/suite")!.unsearched = ["a folder whose name is not shared"];
    const reason = "the exporting computer could not list a folder whose name is not shared while looking for plugins and their parts";
    const preview = targetEnv.engine.previewProfileImport(JSON.stringify(unshared));
    assert.deepEqual(suiteComparison(targetEnv.engine, JSON.stringify(unshared)), [{
      packId: "acme/suite",
      missing: [glob],
      extra: [],
      notCompared: [["hook on PostToolUse matching Read", reason], ["hook on PostToolUse matching Edit", reason]],
    }]);
    assert.deepEqual(preview.incompleteSearches, [`A plugin or part in acme/suite may be missing from this bundle; ${reason}`]);
  } finally {
    locks.unlock();
    sourceEnv.cleanup();
    targetEnv.cleanup();
  }
});

test("a part member a folder Packdeck cannot list may hold is not called missing: the import preview says it was not looked for", { skip: UNLISTABLE_SKIP }, () => {
  // Intent: the import preview names part differences (task goal), and a folder that cannot be listed is named rather
  // than taken for an absence (VISION.md). A slash command's id names the plugin that holds it; a subagent's does not,
  // so any folder this computer could not list may hold it.
  const sourceEnv = makeTempEnv("packdeck-src-");
  const targetEnv = makeTempEnv("packdeck-dst-");
  const locks = folderLocks();
  const suite: Array<[string, string, string]> = [["plugins/open", "Write", "lint.js"], ["plugins/locked", "Edit", "guard.js"]];
  // The target keeps its lint command in the other plugin, which turning the profile on does not bring, since a command
  // is picked by its id.
  const writeTexts = (files: string, withOpen: boolean) => {
    for (const [folder, name] of [[withOpen ? "plugins/open" : "plugins/locked", "lint"], ["plugins/locked", "guard"]]) {
      fs.mkdirSync(path.join(files, folder, "commands"), { recursive: true });
      fs.writeFileSync(path.join(files, folder, "commands", `${name}.md`), `---\ndescription: ${name}\n---\nRun the ${name} check.\n`);
    }
    if (!withOpen) return;
    fs.mkdirSync(path.join(files, "plugins", "open", "agents"), { recursive: true });
    fs.writeFileSync(path.join(files, "plugins", "open", "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews a change\n---\nReview the change.\n");
  };
  try {
    writeTexts(writeSuite(sourceEnv.packdeckHome, suite), true);
    const targetFiles = writeSuite(targetEnv.packdeckHome, suite);
    writeTexts(targetFiles, false);
    sourceEnv.engine.createProfile("Work");
    for (const command of sourceEnv.engine.commands().filter((item) => item.packId === "acme/suite")) {
      sourceEnv.engine.addToProfile("Work", "acme/suite", undefined, undefined, { kind: "command", memberId: command.id, memberName: command.name });
    }
    const agent = sourceEnv.engine.agents().find((item) => item.packId === "acme/suite")!;
    sourceEnv.engine.addToProfile("Work", "acme/suite", undefined, undefined, { kind: "agent", memberId: agent.id, memberName: agent.name });
    const json = sourceEnv.engine.exportProfiles().json;
    const partRefs = () => {
      const entry = targetEnv.engine.previewProfileImport(json).profiles.find((item) => item.name === "Work")!;
      return { missing: entry.missingPartRefs, unchecked: entry.uncheckedPartRefs };
    };

    assert.deepEqual(partRefs(), { missing: ["acme/suite slash command lint", "acme/suite subagent reviewer"], unchecked: [] });
    locks.lock(path.join(targetFiles, "plugins", "locked"));
    assert.deepEqual(partRefs(), { missing: ["acme/suite slash command lint"], unchecked: ["acme/suite slash command guard", "acme/suite subagent reviewer"] });
    const printed = runCli(["profile", "import", "-", "--preview"], targetEnv, json);
    assert.equal(printed.status, 0, printed.stderr);
    const lines = printed.stdout.split("\n");
    assert.ok(lines.includes("      missing parts: acme/suite slash command lint"), printed.stdout);
    assert.ok(lines.includes("      not looked for, a folder could not be listed: acme/suite slash command guard, acme/suite subagent reviewer"), printed.stdout);
  } finally {
    locks.unlock();
    sourceEnv.cleanup();
    targetEnv.cleanup();
  }
});

test("the CLI import preview tells apart two parts of one pack that share a label, and names a part whose label is its own by the label alone", () => {
  // Intent: the import preview names part differences (task goal). Editing only a hook's command keeps its event and
  // matcher, so the hook the bundle holds and the one this computer holds share a label and must not read as one part.
  const sourceEnv = makeTempEnv("packdeck-src-");
  const targetEnv = makeTempEnv("packdeck-dst-");
  try {
    writeSuite(sourceEnv.packdeckHome, [["plugins/open", "Write", "lint.js"], ["plugins/kept", "Read", "read.js"]]);
    writeSuite(targetEnv.packdeckHome, [["plugins/open", "Write", "fix.js"], ["plugins/kept", "Read", "read.js"]]);
    sourceEnv.engine.createProfile("Work");
    sourceEnv.engine.addToProfile("Work", "acme/suite");
    const writeHook = (env: ReturnType<typeof makeTempEnv>) =>
      (env.engine.parts() as Array<{ id?: string; label?: string }>).find((row) => row.label === "hook on PostToolUse matching Write")!.id!;
    const [bundled, local] = [writeHook(sourceEnv), writeHook(targetEnv)];
    assert.notEqual(bundled, local);

    const printed = runCli(["profile", "import", "-", "--preview"], targetEnv, sourceEnv.engine.exportProfiles().json);
    assert.equal(printed.status, 0, printed.stderr);
    const lines = printed.stdout.split("\n").filter((line) => line.startsWith("  - acme/suite "));
    assert.deepEqual(lines.map((line) => line.replace(/ sha256:[0-9a-f]{64}$/, "")).sort(), [
      `  - acme/suite extra parts: hook on PostToolUse matching Write (${local})`,
      `  - acme/suite hook on PostToolUse matching Read [needs-yes]`,
      `  - acme/suite hook on PostToolUse matching Write (${bundled}) [pack-missing]`,
      `  - acme/suite hook on PostToolUse matching Write (${local}) [needs-yes]`,
      `  - acme/suite missing parts: hook on PostToolUse matching Write (${bundled})`,
    ].sort());
  } finally {
    sourceEnv.cleanup();
    targetEnv.cleanup();
  }
});

test("a pack folder Packdeck cannot list is written so that import reads it back: a name of only spaces as it is, a name a bundle may not carry as not shared", {
  skip: (process.platform === "win32" && "POSIX access bits and a spaces-only folder name") || UNLISTABLE_SKIP,
}, () => {
  // Intent: export and import are deterministic portable JSON (task goal), so a bundle Packdeck writes is one it reads
  // back; a folder name made only of spaces is a name a pack can hold.
  const sourceEnv = makeTempEnv("packdeck-src-");
  const targetEnv = makeTempEnv("packdeck-dst-");
  const locks = folderLocks();
  const suite: Array<[string, string, string]> = [["plugins/open", "Write", "lint.js"], ["  ", "Edit", "guard.js"]];
  try {
    const sourceFiles = writeSuite(sourceEnv.packdeckHome, suite);
    writeSuite(targetEnv.packdeckHome, suite);
    sourceEnv.engine.createProfile("Work");
    sourceEnv.engine.addToProfile("Work", "acme/suite");
    locks.lock(path.join(sourceFiles, "  "));
    const exported = sourceEnv.engine.exportProfiles();
    locks.unlock();
    assert.deepEqual(suiteOf(exported.json).unsearched, ["  "]);
    const preview = targetEnv.engine.previewProfileImport(exported.json);
    assert.equal(preview.digest, exported.digest);
    assert.deepEqual(suiteComparison(targetEnv.engine, exported.json), [{
      packId: "acme/suite",
      missing: [],
      extra: [],
      notCompared: [["hook on PostToolUse matching Edit", "the exporting computer could not list    while looking for plugins and their parts"]],
    }]);
    assert.deepEqual(targetEnv.engine.importProfiles(exported.json, { digest: preview.digest }).createdProfiles, ["Work"]);

    // A folder whose name a bundle may not carry, such as one named like Packdeck's state file, is written as a
    // folder whose name is not shared, and that bundle is read back too.
    fs.mkdirSync(path.join(sourceFiles, "plugins", "state.json"));
    locks.lock(path.join(sourceFiles, "plugins", "state.json"));
    const unshared = sourceEnv.engine.exportProfiles();
    locks.unlock();
    assert.deepEqual(suiteOf(unshared.json).unsearched, ["a folder whose name is not shared"]);
    assert.equal(targetEnv.engine.previewProfileImport(unshared.json).digest, unshared.digest);
  } finally {
    locks.unlock();
    sourceEnv.cleanup();
    targetEnv.cleanup();
  }
});

test("CLI profile export and import plus panel requests enforce preview-first and exact digest", () => {
  // Intent: goal CLI (packdeck profile export and import) and panel IPC share one engine.
  const src = makeTempEnv("packdeck-cli-src-");
  const dst = makeTempEnv("packdeck-cli-dst-");
  try {
    writeHookPack(src.packdeckHome, {
      id: "acme/cli-pack",
      source: "https://github.com/acme/cli-pack",
      commit: "abcdef0123456789abcdef0123456789abcdef01",
      skills: ["ship"],
      hookCommand: "node ${CLAUDE_PLUGIN_ROOT}/check.js",
    });
    saveProfiles(src.packdeckHome, [{ name: "Shipping", on: false, members: [{ packId: "acme/cli-pack" }] }]);
    saveTags(src.packdeckHome, { "acme/cli-pack:ship": ["release"] });

    const outPath = path.join(src.root, "bundle.json");
    const stdoutExport = runCli(["profile", "export"], src);
    assert.equal(stdoutExport.status, 0, stdoutExport.stderr);
    const fileExport = runCli(["profile", "export", "--out", outPath, "--json"], src);
    assert.equal(fileExport.status, 0, fileExport.stderr);
    assert.equal(fs.readFileSync(outPath, "utf8"), stdoutExport.stdout);

    // Default import mode is preview (never mutates target).
    const previewRun = runCli(["profile", "import", outPath, "--json"], dst);
    assert.equal(previewRun.status, 0, previewRun.stderr);
    const preview = JSON.parse(previewRun.stdout);
    assert.equal(preview.missingPacks.length, 1);
    assert.equal(preview.executablePartsNeedingApproval.length, 1);
    assert.equal(loadProfiles(dst.packdeckHome).length, 0);

    const bothFlags = runCli(["profile", "import", outPath, "--preview", "--apply"], dst);
    assert.notEqual(bothFlags.status, 0);

    const applyRun = runCli(["profile", "import", "-", "--apply", "--digest", preview.digest, "--json"], dst, stdoutExport.stdout);
    assert.equal(applyRun.status, 0, applyRun.stderr);
    const applied = JSON.parse(applyRun.stdout);
    assert.deepEqual(applied.createdProfiles, ["Shipping"]);
    assert.equal(loadProfiles(dst.packdeckHome)[0].on, false);
    assert.equal(fs.existsSync(path.join(dst.packdeckHome, "approvals.json")), false);

    // Panel IPC requires a 64-char digest for apply.
    const panel = createPanelRequests(dst.engine);
    const panelExport = panel["packdeck.profile.export"]({});
    assert.equal(panelExport.bundle.profiles.length, 1);
    assert.throws(
      () => panel["packdeck.profile.import.apply"]({ json: panelExport.json }),
      /exact 64-character digest/,
    );
    const panelPreview = panel["packdeck.profile.import.preview"]({ json: stdoutExport.stdout, mode: "merge" });
    assert.equal(panelPreview.profiles[0].action, "unchanged");

    // Cleanly apply merge vs replace modes via direct helper check.
    saveProfiles(dst.packdeckHome, [{ name: "Shipping", on: false, members: [{ packId: "acme/cli-pack" }, { packId: "acme/extra", skillName: "keep" }] }]);
    const merged = applyPortableProfileImport(dst.packdeckHome, stdoutExport.stdout, { mode: "merge" });
    assert.deepEqual(merged.unchangedProfiles, ["Shipping"]);
    assert.equal(loadProfiles(dst.packdeckHome)[0].members.length, 2);

    const replaced = applyPortableProfileImport(dst.packdeckHome, stdoutExport.stdout, { mode: "replace" });
    assert.deepEqual(replaced.updatedProfiles, ["Shipping"]);
    assert.equal(loadProfiles(dst.packdeckHome)[0].members.length, 1);

    // Human-readable CLI preview marks plugin-id and duplicate-skill clashes as [BLOCKED], not [create].
    writeHookPack(dst.packdeckHome, {
      id: "acme/cli-a",
      source: "https://github.com/acme/cli-a",
      commit: "1111111111111111111111111111111111111111",
      skills: ["dup"],
    });
    writeHookPack(dst.packdeckHome, {
      id: "acme/cli-b",
      source: "https://github.com/acme/cli-b",
      commit: "2222222222222222222222222222222222222222",
      skills: ["dup"],
    });
    const blockedBundle = JSON.stringify({
      format: PORTABLE_PROFILE_FORMAT,
      version: PORTABLE_PROFILE_VERSION,
      packs: [],
      profiles: [
        { name: "shipping", members: [] },
        {
          name: "Clash Profile",
          members: [
            { packId: "acme/cli-a", kind: "skill", skillName: "dup" },
            { packId: "acme/cli-b", kind: "skill", skillName: "dup" },
          ],
        },
      ],
      tags: {},
    });
    const blockedPreview = runCli(["profile", "import", "-", "--preview"], dst, blockedBundle);
    assert.equal(blockedPreview.status, 0, blockedPreview.stderr);
    assert.match(blockedPreview.stdout, /\[BLOCKED\] shipping\b/);
    assert.match(blockedPreview.stdout, /\[BLOCKED\] Clash Profile\b/);
  } finally {
    src.cleanup();
    dst.cleanup();
  }
});

test("exportPortableProfiles works cleanly with empty home", () => {
  // Intent: edge case zero packs/profiles/tags.
  const env = makeTempEnv("packdeck-empty-");
  try {
    const exported = exportPortableProfiles(env.packdeckHome, { homes: env.homes, accountsHome: env.accountsHome });
    assert.deepEqual(exported.bundle.packs, []);
    assert.deepEqual(exported.bundle.profiles, []);
    assert.deepEqual(exported.bundle.tags, {});
    assert.equal(exported.bundle.omitted, undefined);
  } finally {
    env.cleanup();
  }
});

test("after importing a profile with missing packs or skills, other profiles still switch and turning it on names the missing pack", () => {
  // Intent: an off profile naming a pack or skill this computer lacks must not block other profiles' switches, while turning it on names what is missing.
  const env = makeTempEnv("packdeck-switch-");
  try {
    fs.mkdirSync(env.homes.claude, { recursive: true });
    writeHookPack(env.packdeckHome, {
      id: "acme/local",
      source: "https://github.com/acme/local",
      commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      skills: ["present", "extra"],
    });
    saveProfiles(env.packdeckHome, [{ name: "Existing", on: false, members: [{ packId: "acme/local", skillName: "present" }] }]);

    const bundle = JSON.stringify({
      format: PORTABLE_PROFILE_FORMAT,
      version: PORTABLE_PROFILE_VERSION,
      packs: [{
        id: "acme/missing",
        source: "https://github.com/acme/missing",
        sourceKind: "github",
        commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        branch: "main",
        defaultBranch: "main",
        author: "acme",
        skills: [{ name: "remote-skill" }],
        parts: [],
      }],
      profiles: [{
        name: "Synced",
        members: [
          { packId: "acme/missing", kind: "skill" },
          { packId: "acme/local", kind: "skill", skillName: "absent-skill" },
        ],
      }],
      tags: {},
      excluded: { approvals: true, pluginHistory: true, state: true, codeViews: true, localPaths: true, accounts: true },
    });

    const preview = env.engine.previewProfileImport(bundle);
    assert.equal(preview.canApply, true);
    env.engine.importProfiles(bundle, { digest: preview.digest });

    // Other profiles still switch on, accept edits while on, switch off, and Turn all off works.
    env.engine.on("Existing");
    env.engine.addToProfile("Existing", "acme/local", "extra");
    env.engine.off("Existing");
    env.engine.on("Existing");
    env.engine.allProfilesOff();

    // Turning the imported profile on still fails naming the missing skill, and then the missing pack.
    assert.throws(() => env.engine.on("Synced"), /no skill absent-skill in acme\/local/);

    writeHookPack(env.packdeckHome, {
      id: "acme/local",
      source: "https://github.com/acme/local",
      commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      skills: ["present", "extra", "absent-skill"],
    });
    assert.throws(() => env.engine.on("Synced"), /unknown pack acme\/missing/);

    // Once the missing pack is added locally, turning the imported profile on succeeds.
    writeHookPack(env.packdeckHome, {
      id: "acme/missing",
      source: "https://github.com/acme/missing",
      commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      skills: ["remote-skill"],
    });
    env.engine.on("Synced");
    assert.equal(loadProfiles(env.packdeckHome).find((p) => p.name === "Synced")?.on, true);
    env.engine.off("Synced");

    // Hook and agent members from a missing pack must also fail when turning the profile on.
    saveProfiles(env.packdeckHome, [
      ...loadProfiles(env.packdeckHome),
      {
        name: "HookSynced",
        on: false,
        members: [{ packId: "acme/hook-missing", kind: "hook", memberId: "hook-1", memberName: "hook-1" }],
      },
      {
        name: "AgentSynced",
        on: false,
        members: [{ packId: "acme/agent-missing", kind: "agent", memberId: "agent-1", memberName: "agent-1" }],
      },
    ]);
    env.engine.on("Existing");
    env.engine.off("Existing");
    assert.throws(() => env.engine.on("HookSynced"), /unknown pack acme\/hook-missing/);
    assert.throws(() => env.engine.on("AgentSynced"), /unknown pack acme\/agent-missing/);

    // So must MCP server and slash command members, which profiles can hold too.
    saveProfiles(env.packdeckHome, [
      ...loadProfiles(env.packdeckHome),
      { name: "McpSynced", on: false, members: [{ packId: "acme/mcp-missing", kind: "mcp", memberId: "server-1", memberName: "helper" }] },
      {
        name: "CommandSynced",
        on: false,
        members: [{ packId: "acme/command-missing", kind: "command", memberId: "library:acme/command-missing:.:commands/review.md", memberName: "review" }],
      },
    ]);
    env.engine.on("Existing");
    env.engine.off("Existing");
    assert.throws(() => env.engine.on("McpSynced"), /unknown pack acme\/mcp-missing/);
    assert.throws(() => env.engine.on("CommandSynced"), /unknown pack acme\/command-missing/);
  } finally {
    env.cleanup();
  }
});

test("a profile's MCP server and slash command travel with it, without a false skill clash, while installed servers', commands', hooks' and subagents' tags stay on this computer", () => {
  // Intent: export carries every profile membership; profiles can hold a library pack's MCP servers and slash
  // commands, and installed items, like installed skills, hooks and agents, belong to this computer alone.
  const source = makeTempEnv("packdeck-mcp-src-");
  const target = makeTempEnv("packdeck-mcp-dst-");
  const writePacks = (home: string) => {
    writeHookPack(home, { id: "acme/base", source: "https://github.com/acme/base", commit: "1".repeat(40), skills: ["notes"] });
    writeHookPack(home, { id: "acme/tools", source: "https://github.com/acme/tools", commit: "2".repeat(40), skills: ["notes"] });
    const files = packFilesRoot(home, "acme/tools");
    fs.writeFileSync(path.join(files, ".mcp.json"), JSON.stringify({ mcpServers: { issues: { command: "node", args: ["server.js"] } } }, null, 2) + "\n");
    fs.mkdirSync(path.join(files, "commands"), { recursive: true });
    fs.writeFileSync(path.join(files, "commands", "triage.md"), "---\ndescription: Triage open issues\n---\nList the open issues and sort them.\n");
  };
  try {
    writePacks(source.packdeckHome);
    fs.mkdirSync(path.join(source.homes.claude, "commands"), { recursive: true });
    fs.writeFileSync(path.join(source.homes.claude, "commands", "deploy-local.md"), "---\ndescription: Deploy from this computer\n---\nDeploy.\n");
    fs.writeFileSync(path.join(source.userHome, ".claude.json"), JSON.stringify({ mcpServers: { "local-db": { command: "node", args: ["db.js"] } } }, null, 2) + "\n");
    fs.writeFileSync(path.join(source.homes.claude, "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "npm test" }] }] } }));
    fs.mkdirSync(path.join(source.homes.claude, "agents"), { recursive: true });
    fs.writeFileSync(path.join(source.homes.claude, "agents", "release-local.md"), "---\nname: release-local\ndescription: Releases from this computer\n---\nRelease.\n");
    fs.mkdirSync(path.join(packFilesRoot(source.packdeckHome, "acme/tools"), "agents"), { recursive: true });
    fs.writeFileSync(path.join(packFilesRoot(source.packdeckHome, "acme/tools"), "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews a change\n---\nReview the change.\n");

    const server = source.engine.mcpServers().find((item) => item.sourceKind === "library" && item.name === "issues")!;
    const command = source.engine.commands().find((item) => item.sourceKind === "library" && item.name === "triage")!;
    const localServer = source.engine.mcpServers().find((item) => item.sourceKind === "installed" && item.name === "local-db")!;
    const localCommand = source.engine.commands().find((item) => item.sourceKind === "installed" && item.name === "deploy-local")!;
    const localHook = source.engine.hooks().find((item) => item.command === "npm test")!;
    const agent = source.engine.agents().find((item) => item.sourceKind === "library" && item.name === "reviewer")!;
    const localAgent = source.engine.agents().find((item) => item.sourceKind === "installed" && item.name === "release-local")!;
    source.engine.createProfile("Work");
    source.engine.addToProfile("Work", "acme/base");
    source.engine.addToProfile("Work", "acme/tools", undefined, undefined, { kind: "mcp", memberId: server.id, memberName: server.name });
    source.engine.addToProfile("Work", "acme/tools", undefined, undefined, { kind: "command", memberId: command.id, memberName: command.name });
    source.engine.addToProfile("Work", "", undefined, undefined, { kind: "command", memberId: localCommand.id, memberName: localCommand.name });
    saveTags(source.packdeckHome, {
      [`mcp:${server.id}`]: ["issues"],
      [`command:${command.id}`]: ["triage"],
      [`mcp:${localServer.id}`]: ["local-only"],
      [`command:${localCommand.id}`]: ["local-only"],
      [`agent:${agent.id}`]: ["review"],
      [`agent:${localAgent.id}`]: ["local-only"],
      [localHook.tagKey!]: ["local-only"],
      // An older version saved a settings hook's tag under its id.
      [`hook:${localHook.id}`]: ["local-only"],
    });

    const exported = source.engine.exportProfiles();
    const bundle = JSON.parse(exported.json) as { profiles: Array<{ name: string; members: unknown[] }>; tags: Record<string, string[]>; omitted?: Record<string, number> };
    assert.deepEqual(bundle.profiles.find((profile) => profile.name === "Work")?.members, [
      { packId: "acme/base", kind: "skill" },
      { packId: "acme/tools", kind: "command", memberId: "library:acme/tools:.:commands/triage.md", memberName: "triage" },
      { packId: "acme/tools", kind: "mcp", memberId: server.id, memberName: "issues" },
    ]);
    assert.deepEqual(bundle.tags, { [`agent:${agent.id}`]: ["review"], [`command:${command.id}`]: ["triage"], [`mcp:${server.id}`]: ["issues"] });
    assert.equal(bundle.omitted?.installedMembers, 1);
    assert.equal(bundle.omitted?.localTagKeys, 5);
    assert.doesNotMatch(exported.json, /local-db|deploy-local|release-local|local-only/);

    writePacks(target.packdeckHome);
    const preview = target.engine.previewProfileImport(exported.json);
    const work = preview.profiles.find((entry) => entry.name === "Work");
    assert.equal(work?.blockReason, undefined);
    assert.equal(preview.canApply, true);
    target.engine.importProfiles(exported.json, { digest: preview.digest });
    assert.deepEqual(loadProfiles(target.packdeckHome).find((profile) => profile.name === "Work")?.members, [
      { packId: "acme/base" },
      { packId: "acme/tools", kind: "command", memberId: "library:acme/tools:.:commands/triage.md", memberName: "triage" },
      { packId: "acme/tools", kind: "mcp", memberId: server.id, memberName: "issues" },
    ]);
    assert.deepEqual(loadTags(target.packdeckHome), { [`agent:${agent.id}`]: ["review"], [`command:${command.id}`]: ["triage"], [`mcp:${server.id}`]: ["issues"] });
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

test("a selected profile's export keeps the tags of its packs' hooks, MCP servers and slash commands, and leaves out other packs' and installed ones'", () => {
  // Intent: export carries a profile's tags with its memberships (task goal). A library hook's or MCP server's tag key
  // is its part id, which names no pack, and what an agent's own folders hold belongs to this computer alone.
  const env = makeTempEnv("packdeck-tags-");
  try {
    writeHookPack(env.packdeckHome, { id: "acme/tools", source: "https://github.com/acme/tools", commit: "2".repeat(40), skills: ["notes"], hookCommand: "node check.js" });
    writeHookPack(env.packdeckHome, { id: "acme/other", source: "https://github.com/acme/other", commit: "3".repeat(40), skills: ["memo"], hookCommand: "node other.js", extraServer: true });
    fs.writeFileSync(
      path.join(packFilesRoot(env.packdeckHome, "acme/tools"), ".mcp.json"),
      JSON.stringify({ mcpServers: { issues: { command: "node", args: ["issues.js"] }, spare: { command: "node", args: ["spare.js"] } } }, null, 2) + "\n",
    );
    for (const [packId, name] of [["acme/tools", "triage"], ["acme/other", "chore"]]) {
      const folder = path.join(packFilesRoot(env.packdeckHome, packId), "commands");
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, `${name}.md`), `---\ndescription: ${name}\n---\nDo the ${name}.\n`);
    }
    fs.mkdirSync(path.join(env.homes.claude, "commands"), { recursive: true });
    fs.writeFileSync(path.join(env.homes.claude, "commands", "deploy-local.md"), "---\ndescription: Deploy from this computer\n---\nDeploy.\n");
    fs.writeFileSync(path.join(env.userHome, ".claude.json"), JSON.stringify({ mcpServers: { "local-db": { command: "node", args: ["db.js"] } } }, null, 2) + "\n");

    const server = (packId: string, name: string) => env.engine.mcpServers().find((item) => item.packId === packId && item.name === name)!;
    const command = (packId: string) => env.engine.commands().find((item) => item.packId === packId)!;
    const hook = (packId: string) => env.engine.hooks().find((item) => item.packId === packId)!;
    const issues = server("acme/tools", "issues");
    saveProfiles(env.packdeckHome, [
      {
        name: "Work",
        on: false,
        members: [
          { packId: "acme/tools", kind: "hook", memberId: hook("acme/tools").id, memberName: hook("acme/tools").name },
          { packId: "acme/tools", kind: "mcp", memberId: issues.id, memberName: issues.name },
          { packId: "acme/tools", kind: "command", memberId: command("acme/tools").id, memberName: command("acme/tools").name },
          // A server of a pack this computer no longer has, kept as an imported profile keeps it.
          { packId: "acme/gone", kind: "mcp", memberId: "server-0123456789ab", memberName: "gone" },
        ],
      },
      { name: "Other", on: false, members: [{ packId: "acme/other" }] },
    ]);
    const work = {
      [`hook:${hook("acme/tools").id}`]: ["lint"],
      [`mcp:${issues.id}`]: ["issues"],
      [`mcp:${server("acme/tools", "spare").id}`]: ["spare"],
      [`command:${command("acme/tools").id}`]: ["triage"],
      "mcp:server-0123456789ab": ["gone"],
    };
    const other = {
      [`hook:${hook("acme/other").id}`]: ["other"],
      [`mcp:${server("acme/other", "helper").id}`]: ["other"],
      [`command:${command("acme/other").id}`]: ["other"],
    };
    saveTags(env.packdeckHome, {
      ...work,
      ...other,
      [`mcp:${server("installed:claude", "local-db").id}`]: ["local-only"],
      [`command:${command("installed:claude").id}`]: ["local-only"],
    });

    assert.deepEqual(env.engine.exportProfiles({ profiles: ["Work"] }).bundle.tags, work);
    assert.deepEqual(env.engine.exportProfiles({ profiles: ["Other"] }).bundle.tags, other);
  } finally {
    env.cleanup();
  }
});

test("the import preview names a hook, subagent, MCP server or slash command a profile picks that this computer's copy of its pack does not hold, and import keeps the pick", () => {
  // Intent: the import preview names skill or part differences (task goal). A member this computer's copy of its pack
  // does not hold brings nothing when the profile is turned on, and import keeps it as the bundle chose it, as it keeps a
  // missing pack's members.
  const source = makeTempEnv("packdeck-parts-src-");
  const target = makeTempEnv("packdeck-parts-dst-");
  const writeTools = (home: string, servers: string[], texts: boolean) => {
    writeHookPack(home, { id: "acme/tools", source: "https://github.com/acme/tools", commit: "2".repeat(40), skills: ["notes"], hookCommand: "node check.js", hookEvent: texts ? "PostToolUse" : "PreToolUse" });
    const files = packFilesRoot(home, "acme/tools");
    fs.writeFileSync(
      path.join(files, ".mcp.json"),
      JSON.stringify({ mcpServers: Object.fromEntries(servers.map((name) => [name, { command: "node", args: [`${name}.js`] }])) }, null, 2) + "\n",
    );
    if (!texts) return;
    fs.mkdirSync(path.join(files, "commands"), { recursive: true });
    fs.writeFileSync(path.join(files, "commands", "triage.md"), "---\ndescription: Triage open issues\n---\nList the open issues and sort them.\n");
    fs.mkdirSync(path.join(files, "agents"), { recursive: true });
    fs.writeFileSync(path.join(files, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews a change\n---\nReview the change.\n");
  };
  try {
    writeTools(source.packdeckHome, ["issues", "stale"], true);
    source.engine.createProfile("Work");
    const hook = source.engine.hooks().find((item) => item.packId === "acme/tools")!;
    source.engine.addToProfile("Work", "acme/tools", undefined, undefined, { kind: "hook", memberId: hook.id, memberName: hook.name });
    for (const server of source.engine.mcpServers().filter((item) => item.packId === "acme/tools")) {
      source.engine.addToProfile("Work", "acme/tools", undefined, undefined, { kind: "mcp", memberId: server.id, memberName: server.name });
    }
    const command = source.engine.commands().find((item) => item.packId === "acme/tools")!;
    source.engine.addToProfile("Work", "acme/tools", undefined, undefined, { kind: "command", memberId: command.id, memberName: command.name });
    const agent = source.engine.agents().find((item) => item.packId === "acme/tools")!;
    source.engine.addToProfile("Work", "acme/tools", undefined, undefined, { kind: "agent", memberId: agent.id, memberName: agent.name });
    // The stale server leaves the pack after the profile picked it, so neither computer holds it.
    writeTools(source.packdeckHome, ["issues"], true);
    const json = source.engine.exportProfiles().json;
    const partRefs = (env: ReturnType<typeof makeTempEnv>) => {
      const entry = env.engine.previewProfileImport(json).profiles.find((item) => item.name === "Work")!;
      return { missing: entry.missingPartRefs, unchecked: entry.uncheckedPartRefs };
    };

    assert.deepEqual(partRefs(source), { missing: ["acme/tools MCP server stale"], unchecked: [] });

    writeTools(target.packdeckHome, ["issues"], false);
    const missing = ["acme/tools MCP server stale", "acme/tools hook on PostToolUse matching Write", "acme/tools slash command triage", "acme/tools subagent reviewer"];
    assert.deepEqual(partRefs(target), { missing, unchecked: [] });
    const printed = runCli(["profile", "import", "-", "--preview"], target, json);
    assert.equal(printed.status, 0, printed.stderr);
    assert.ok(printed.stdout.split("\n").includes(`      missing parts: ${missing.join(", ")}`), printed.stdout);

    const preview = target.engine.previewProfileImport(json);
    target.engine.importProfiles(json, { digest: preview.digest });
    const members = (env: ReturnType<typeof makeTempEnv>) => loadProfiles(env.packdeckHome).find((profile) => profile.name === "Work")!.members.map((member) => JSON.stringify(member)).sort();
    assert.deepEqual(members(target), members(source));
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

// A pack with one skill and the slash commands, subagents and MCP servers given, each file naming the pack it came from.
function writeNamedPartsPack(home: string, id: string, parts: { commands?: string[]; agents?: string[]; servers?: string[] }): void {
  const short = id.split("/").pop()!;
  writeHookPack(home, { id, source: `https://github.com/${id}`, commit: "4".repeat(40), skills: [`${short}-notes`] });
  const files = packFilesRoot(home, id);
  for (const [folder, names] of [["commands", parts.commands ?? []], ["agents", parts.agents ?? []]] as const) {
    if (names.length === 0) continue;
    fs.mkdirSync(path.join(files, folder), { recursive: true });
    for (const name of names) fs.writeFileSync(path.join(files, folder, `${name}.md`), `---\nname: ${name}\ndescription: ${name} from ${id}\n---\nFrom ${id}.\n`);
  }
  if (parts.servers?.length) {
    fs.writeFileSync(path.join(files, ".mcp.json"), JSON.stringify({ mcpServers: Object.fromEntries(parts.servers.map((name) => [name, { command: "node", args: [`\${CLAUDE_PLUGIN_ROOT}/${short}-${name}.js`] }])) }, null, 2) + "\n");
    for (const name of parts.servers) fs.writeFileSync(path.join(files, `${short}-${name}.js`), `console.log(${JSON.stringify(`${id} ${name}`)});\n`);
  }
}

test("the import preview asks which pack goes first where packs of one profile bring a slash command, subagent or MCP server by the same name, and Apply needs a pick for each", () => {
  // Intent: a profile uses the part of the pack it reads first when two of its packs bring one by the same name, and an
  // export does not carry the order the profile's packs had; the person importing picks the pack in the preview.
  const source = makeTempEnv("packdeck-pick-src-");
  const target = makeTempEnv("packdeck-pick-dst-");
  const writePacks = (home: string) => {
    writeNamedPartsPack(home, "acme/code", { commands: ["review"], agents: ["helper"] });
    writeNamedPartsPack(home, "acme/writing", { commands: ["review"], agents: ["helper"] });
    writeNamedPartsPack(home, "acme/extra", { commands: ["review"] });
    writeNamedPartsPack(home, "acme/srv-one", { servers: ["issues"] });
    writeNamedPartsPack(home, "acme/srv-two", { servers: ["issues"] });
  };
  try {
    writePacks(source.packdeckHome);
    source.engine.createProfile("Work");
    source.engine.addToProfile("Work", "acme/writing");
    source.engine.addToProfile("Work", "acme/code");
    for (const server of source.engine.mcpServers().filter((item) => item.packId.startsWith("acme/srv-"))) {
      source.engine.addToProfile("Work", server.packId, undefined, undefined, { kind: "mcp", memberId: server.id, memberName: server.name });
    }
    // A single command picked beside two whole packs that bring one by its name never goes first, on any computer.
    const extra = source.engine.commands().find((item) => item.packId === "acme/extra")!;
    source.engine.addToProfile("Work", "acme/extra", undefined, undefined, { kind: "command", memberId: extra.id, memberName: extra.name });
    const json = source.engine.exportProfiles().json;

    writePacks(target.packdeckHome);
    const preview = target.engine.previewProfileImport(json);
    // Neither MCP server has a yes on this computer, so each waits for one; the pick still decides which goes first.
    assert.deepEqual(preview.packChoices.map(({ profile, packs, names, waiting }) => ({ profile, packs, names, waiting })), [
      { profile: "Work", packs: ["acme/srv-one", "acme/srv-two"], names: ["MCP server issues"], waiting: [
        { pack: "acme/srv-one", names: ["MCP server issues"], until: "yes" },
        { pack: "acme/srv-two", names: ["MCP server issues"], until: "yes" },
      ] },
      { profile: "Work", packs: ["acme/code", "acme/writing"], names: ["slash command review", "subagent helper"], waiting: [] },
    ]);
    assert.equal(preview.canApply, true);
    assert.ok(preview.warnings.some((line) => line.startsWith("Pick the pack that goes first for 2 set(s) of packs")), preview.warnings.join("\n"));
    const [serverChoice, codeOrWriting] = preview.packChoices.map((choice) => choice.id);

    const printed = runCli(["profile", "import", "-", "--preview"], target, json);
    assert.equal(printed.status, 0, printed.stderr);
    const lines = printed.stdout.split("\n");
    assert.ok(lines.includes(`  - ${codeOrWriting} Work: acme/code or acme/writing, for slash command review, subagent helper`), printed.stdout);
    assert.ok(lines.includes(`  - ${serverChoice} Work: acme/srv-one (MCP server issues needs a yes here first) or acme/srv-two (MCP server issues needs a yes here first), for MCP server issues`), printed.stdout);

    const importWith = (picks?: Record<string, string>) => target.engine.importProfiles(json, { digest: preview.digest, ...(picks ? { picks } : {}) });
    assert.throws(() => importWith(), /pick the pack that goes first before importing: Work \(MCP server issues: acme\/srv-one or acme\/srv-two\); Work \(slash command review, subagent helper: acme\/code or acme\/writing\)/);
    assert.throws(() => importWith({ [codeOrWriting]: "acme/writing" }), /pick the pack that goes first before importing: Work \(MCP server issues/);
    assert.throws(() => importWith({ [codeOrWriting]: "acme/writing", [serverChoice]: "acme/extra" }), /acme\/extra is not one of the packs to pick from/);
    assert.throws(() => importWith({ [codeOrWriting]: "acme/writing", [serverChoice]: "acme/srv-two", "000000000000": "acme/code" }), /this import has no pack choice 000000000000/);
    assert.equal(loadProfiles(target.packdeckHome).length, 0);

    const applied = runCli(["profile", "import", "-", "--apply", "--digest", preview.digest, "--use", `${codeOrWriting}=acme/writing`, "--use", `${serverChoice}=acme/srv-two`], target, json);
    assert.equal(applied.status, 0, applied.stderr);
    assert.ok(applied.stdout.split("\n").includes("Work uses acme/writing first for slash command review, subagent helper"), applied.stdout);
    assert.ok(applied.stdout.split("\n").includes("Work reads acme/srv-two first for MCP server issues: its MCP server issues loads once it has a yes on this computer, and until then no pack loads MCP server issues"), applied.stdout);
    const order = [...new Set(loadProfiles(target.packdeckHome).find((profile) => profile.name === "Work")!.members.map((member) => member.packId))];
    assert.deepEqual(order, ["acme/writing", "acme/code", "acme/extra", "acme/srv-two", "acme/srv-one"]);

    // Merging into a profile this computer already holds asks only where the bundle names one of the packs.
    writeNamedPartsPack(target.packdeckHome, "acme/old-one", { commands: ["tidy"] });
    writeNamedPartsPack(target.packdeckHome, "acme/old-two", { commands: ["tidy"] });
    saveProfiles(target.packdeckHome, [{ name: "Work", on: false, members: [{ packId: "acme/old-one" }, { packId: "acme/old-two" }, { packId: "acme/code" }] }]);
    const merging = target.engine.previewProfileImport(json);
    assert.deepEqual(merging.packChoices.map(({ packs, names }) => ({ packs, names })), [
      { packs: ["acme/srv-one", "acme/srv-two"], names: ["MCP server issues"] },
      { packs: ["acme/code", "acme/writing"], names: ["slash command review", "subagent helper"] },
    ]);
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

test("bounded check: after an import with a pick for each pack choice, turning the profile on loads each shared slash command from the pack picked for it, and Apply refuses picks no pack order can meet", () => {
  // Rule: after an import with a pick for every pack choice, turning the profile on loads each slash command several
  // of its packs share from the pack picked for it; Apply refuses a set of picks no order of the packs can meet.
  // Bound: three whole packs sharing three command names in overlapping pairs and all three, every one of the 12 sets
  // of picks.
  const source = makeTempEnv("packdeck-order-src-");
  const target = makeTempEnv("packdeck-order-dst-");
  const writePacks = (home: string) => {
    writeNamedPartsPack(home, "acme/a", { commands: ["x", "z"] });
    writeNamedPartsPack(home, "acme/b", { commands: ["x", "y", "z"] });
    writeNamedPartsPack(home, "acme/c", { commands: ["y", "z"] });
  };
  try {
    writePacks(source.packdeckHome);
    source.engine.createProfile("Work");
    for (const packId of ["acme/c", "acme/a", "acme/b"]) source.engine.addToProfile("Work", packId);
    const json = source.engine.exportProfiles().json;
    writePacks(target.packdeckHome);
    const preview = target.engine.previewProfileImport(json);
    const sets = { x: ["acme/a", "acme/b"], y: ["acme/b", "acme/c"], z: ["acme/a", "acme/b", "acme/c"] };
    const choiceFor = (packs: string[]) => preview.packChoices.find((choice) => JSON.stringify(choice.packs) === JSON.stringify(packs))!;
    assert.deepEqual(preview.packChoices.map((choice) => choice.names), [["slash command x"], ["slash command y"], ["slash command z"]]);

    const orders = [["acme/a", "acme/b", "acme/c"], ["acme/a", "acme/c", "acme/b"], ["acme/b", "acme/a", "acme/c"], ["acme/b", "acme/c", "acme/a"], ["acme/c", "acme/a", "acme/b"], ["acme/c", "acme/b", "acme/a"]];
    const generated = path.join(target.packdeckHome, "generated", "marketplace", "plugins", pluginSlug("Work"));
    const loaded = (name: string) => {
      const found = (fs.readdirSync(generated, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((entry) => entry.isFile() && entry.name === `${name}.md` && path.basename(entry.parentPath) === "commands");
      assert.equal(found.length, 1, `one command ${name}`);
      return /From (acme\/[a-c])\./.exec(fs.readFileSync(path.join(found[0].parentPath, found[0].name), "utf8"))![1];
    };
    let met = 0;
    for (const x of sets.x) for (const y of sets.y) for (const z of sets.z) {
      const picked = { x, y, z };
      const meetable = orders.some((order) => (Object.keys(sets) as Array<keyof typeof sets>).every((name) => sets[name].every((packId) => order.indexOf(picked[name]) <= order.indexOf(packId))));
      const picks = { [choiceFor(sets.x).id]: x, [choiceFor(sets.y).id]: y, [choiceFor(sets.z).id]: z };
      if (!meetable) {
        assert.throws(() => target.engine.importProfiles(json, { digest: preview.digest, picks }), /the packs picked for Work cannot all go first: a profile reads each pack once, and the picks put acme\/[a-c] before acme\/[a-c] before acme\/[a-c]/, JSON.stringify(picked));
        assert.equal(loadProfiles(target.packdeckHome).length, 0);
        continue;
      }
      met += 1;
      target.engine.importProfiles(json, { digest: preview.digest, picks });
      target.engine.on("Work");
      assert.deepEqual({ x: loaded("x"), y: loaded("y"), z: loaded("z") }, picked);
      target.engine.off("Work");
      saveProfiles(target.packdeckHome, []);
    }
    // Five of the 12 can be met: the pack picked for z goes before both others, so x and y go to it wherever it is one
    // of their packs.
    assert.equal(met, 5);
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

// The files turning a profile on generated for it, by their path inside its plugin.
function generatedFiles(home: string, profile: string): Map<string, string> {
  const root = path.join(home, "generated", "marketplace", "plugins", pluginSlug(profile));
  const files = new Map<string, string>();
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true }) as fs.Dirent[]) {
    if (entry.isFile()) files.set(path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"), fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"));
  }
  return files;
}

// The pack a generated slash command or subagent came from, as writeNamedPartsPack writes it.
const fromPack = (text: string | undefined) => /From (acme\/[\w-]+)\./.exec(text ?? "")?.[1];

// The pack the generated MCP server of this name came from, by the script writeNamedPartsPack names for it.
const serverFrom = (home: string, profile: string, name: string) => {
  const config = generatedFiles(home, profile).get(".mcp.json");
  const args = config === undefined ? undefined : (JSON.parse(config) as { mcpServers: Record<string, { args: string[] }> }).mcpServers[name]?.args;
  return args === undefined ? undefined : new RegExp(`([\\w-]+)-${name}\\.js$`).exec(args[0])?.[1];
};

// Approves each MCP server of this name in these packs on this computer, as a person does from the parts list.
function approveServers(env: ReturnType<typeof makeTempEnv>, packIds: string[], name: string): void {
  for (const packId of packIds) {
    const row = (env.engine.parts() as Array<{ id?: string; hash?: string; packId?: string; label?: string }>).find((item) => item.packId === packId && item.label === `tool server ${name}` && item.hash);
    assert.ok(row?.id && row.hash, `the MCP server ${name} of ${packId} is listed`);
    env.engine.allowPart(row.id, row.hash);
  }
}

// The two places a plugin's commands folder sits: in a pack with skills whose files are the plugin, and in a pack with no
// skills whose plugin Packdeck finds by its manifest, where finding manifests also lists the commands folder.
const lockedCommandShapes = [
  {
    shape: "a pack with skills",
    pack: "acme/notes",
    folder: "commands/locked",
    write(home: string) {
      writeNamedPartsPack(home, "acme/notes", { commands: ["ok"] });
      return path.join(packFilesRoot(home, "acme/notes"), "commands");
    },
  },
  {
    shape: "a pack with no skills",
    pack: "acme/suite",
    folder: "plugins/open/commands/locked",
    write(home: string) {
      const commands = path.join(writeSuite(home, [["plugins/open", "Write", "lint.js"]]), "plugins", "open", "commands");
      fs.mkdirSync(commands);
      fs.writeFileSync(path.join(commands, "ok.md"), "---\ndescription: ok\n---\nFrom acme/suite.\n");
      return commands;
    },
  },
];

for (const shape of lockedCommandShapes) {
  test(`a commands folder Packdeck cannot list inside a plugin it found, in ${shape.shape}, leaves out only what that folder holds: switching, export and the import preview keep the readable commands and name the folder once`, { skip: UNLISTABLE_SKIP }, () => {
    // Intent: the import preview names part differences (task goal) and a folder that cannot be listed is named rather
    // than taken for an absence (VISION.md), so the commands beside such a folder still load, export and compare.
    const source = makeTempEnv("packdeck-unlisted-src-");
    const target = makeTempEnv("packdeck-unlisted-dst-");
    const locks = folderLocks();
    const writePack = (home: string) => {
      const nested = path.join(shape.write(home), "locked");
      fs.mkdirSync(nested);
      fs.writeFileSync(path.join(nested, "deep.md"), `---\ndescription: deep\n---\nFrom ${shape.pack}.\n`);
      return nested;
    };
    try {
      writePack(source.packdeckHome);
      source.engine.createProfile("Work");
      const commands = source.engine.commands().filter((item) => item.packId === shape.pack);
      assert.deepEqual(commands.map((item) => item.name).sort(), ["locked/deep", "ok"]);
      for (const command of commands) source.engine.addToProfile("Work", shape.pack, undefined, undefined, { kind: "command", memberId: command.id, memberName: command.name });
      const json = source.engine.exportProfiles().json;
      locks.lock(writePack(target.packdeckHome));
      const unlisted = `could not list ${shape.folder} while looking for plugins and their parts`;

      const preview = target.engine.previewProfileImport(json);
      const entry = preview.profiles.find((item) => item.name === "Work")!;
      assert.deepEqual({ missing: entry.missingPartRefs, unchecked: entry.uncheckedPartRefs }, { missing: [], unchecked: [`${shape.pack} slash command locked/deep`] });
      assert.deepEqual(preview.incompleteSearches, [`A plugin or part in ${shape.pack} may not have been compared; this computer ${unlisted}`]);
      const printed = runCli(["profile", "import", "-", "--preview"], target, json);
      assert.equal(printed.status, 0, printed.stderr);
      assert.ok(printed.stdout.split("\n").includes(`      not looked for, a folder could not be listed: ${shape.pack} slash command locked/deep`), printed.stdout);

      target.engine.importProfiles(json, { digest: preview.digest });
      const switched = target.engine.on("Work");
      assert.deepEqual(switched.effects.filter((line) => line.includes("may be left out")), [`Work: a plugin or part in ${shape.pack} may be left out; Packdeck ${unlisted}`]);
      assert.deepEqual([...generatedFiles(target.packdeckHome, "Work").keys()].filter((file) => file.startsWith("commands/")), ["commands/ok.md"]);
      const rows = target.engine.parts() as Array<{ kind?: string; packId?: string; folder?: string; reason?: string }>;
      assert.deepEqual(rows.filter((row) => row.kind === "unsearched").map(({ packId, folder, reason }) => ({ packId, folder, reason })), [
        { packId: shape.pack, folder: shape.folder, reason: `${shape.folder} is a folder in the pack that could not be listed, so what it holds cannot be shown` },
      ]);
      target.engine.off("Work");

      const exported = target.engine.exportProfiles();
      assert.deepEqual(exported.warnings, [`A plugin or part in ${shape.pack} may be left out of this export; this computer ${unlisted}.`]);
      const pack = (JSON.parse(exported.json) as { packs: Array<{ id: string; unsearched?: string[] }> }).packs.find((item) => item.id === shape.pack)!;
      assert.deepEqual(pack.unsearched, [shape.folder]);
    } finally {
      locks.unlock();
      source.cleanup();
      target.cleanup();
    }
  });
}

test("a pack choice names the pack whose MCP server waits for a yes here, Apply names the pack that loads meanwhile, and a refused server is not offered", () => {
  // Intent: the person importing picks the pack that goes first, and an MCP server loads only with a yes on this
  // computer (task goal: never auto-approve), so a pick of a pack whose server has no yes is shown as waiting for one
  // rather than as loading it; a server Packdeck refuses can never get a yes for these bytes, so it is not a pick.
  const source = makeTempEnv("packdeck-waiting-src-");
  const target = makeTempEnv("packdeck-waiting-dst-");
  const writePacks = (home: string) => {
    for (const packId of ["acme/a", "acme/b", "acme/d"]) writeNamedPartsPack(home, packId, { servers: ["issues"] });
    // acme/d declares issues twice: first in its manifest, then in .mcp.json; only the second gets a yes below.
    const d = packFilesRoot(home, "acme/d");
    const manifest = JSON.parse(fs.readFileSync(path.join(d, ".claude-plugin", "plugin.json"), "utf8")) as Record<string, unknown>;
    manifest.mcpServers = { issues: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/first-issues.js"] } };
    fs.writeFileSync(path.join(d, ".claude-plugin", "plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
    fs.writeFileSync(path.join(d, "first-issues.js"), "console.log(1);\n");
    // acme/r's server names no file of its pack, so Packdeck refuses it.
    writeNamedPartsPack(home, "acme/r", {});
    fs.writeFileSync(path.join(packFilesRoot(home, "acme/r"), ".mcp.json"), JSON.stringify({ mcpServers: { issues: { command: "node", args: ["--version"] } } }, null, 2) + "\n");
  };
  try {
    writePacks(source.packdeckHome);
    source.engine.createProfile("Work");
    for (const packId of ["acme/a", "acme/b", "acme/d", "acme/r"]) source.engine.addToProfile("Work", packId);
    const json = source.engine.exportProfiles().json;

    writePacks(target.packdeckHome);
    approveServers(target, ["acme/a"], "issues");
    const rows = target.engine.parts() as Array<{ id?: string; hash?: string; packId?: string; label?: string; config?: string; refused?: string | null }>;
    const second = rows.find((row) => row.packId === "acme/d" && row.label === "tool server issues" && row.config === ".mcp.json")!;
    target.engine.allowPart(second.id!, second.hash!);
    assert.ok(rows.some((row) => row.packId === "acme/r" && row.label === "tool server issues" && row.refused), "acme/r's server is refused");

    const preview = target.engine.previewProfileImport(json);
    assert.deepEqual(preview.packChoices.map(({ packs, names, waiting }) => ({ packs, names, waiting })), [
      { packs: ["acme/a", "acme/b", "acme/d"], names: ["MCP server issues"], waiting: [{ pack: "acme/b", names: ["MCP server issues"], until: "yes" }] },
    ]);
    const [choice] = preview.packChoices;
    const printed = runCli(["profile", "import", "-", "--preview"], target, json);
    assert.equal(printed.status, 0, printed.stderr);
    assert.ok(printed.stdout.split("\n").includes(`  - ${choice.id} Work: acme/a or acme/b (MCP server issues needs a yes here first) or acme/d, for MCP server issues`), printed.stdout);

    const applied = target.engine.importProfiles(json, { digest: preview.digest, picks: { [choice.id]: "acme/b" } });
    assert.ok(applied.effects.includes("Work reads acme/b first for MCP server issues: its MCP server issues loads once it has a yes on this computer, and until then acme/a loads MCP server issues"), applied.effects.join("\n"));
    target.engine.on("Work");
    assert.equal(serverFrom(target.packdeckHome, "Work", "issues"), "a");
    target.engine.off("Work");

    // The pick holds: once acme/b's server has a yes, it is the one that loads.
    approveServers(target, ["acme/b"], "issues");
    target.engine.on("Work");
    assert.equal(serverFrom(target.packdeckHome, "Work", "issues"), "b");
    target.engine.off("Work");
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

test("Apply names the pack that loads an MCP server meanwhile whichever spelling of its name the picked pack uses", () => {
  // Intent: the person importing picks the pack that goes first, and an MCP server loads only with a yes on this
  // computer (task goal: never auto-approve), so the line for a pick whose server waits for a yes names the pack the
  // profile loads the server from meanwhile; switching treats names that differ only in case as one server.
  const source = makeTempEnv("packdeck-casing-src-");
  const target = makeTempEnv("packdeck-casing-dst-");
  const writePacks = (home: string) => {
    writeNamedPartsPack(home, "acme/a", { servers: ["Issues"] });
    writeNamedPartsPack(home, "acme/b", { servers: ["issues"] });
  };
  try {
    writePacks(source.packdeckHome);
    source.engine.createProfile("Work");
    for (const packId of ["acme/a", "acme/b"]) source.engine.addToProfile("Work", packId);
    const json = source.engine.exportProfiles().json;

    writePacks(target.packdeckHome);
    approveServers(target, ["acme/a"], "Issues");
    const preview = target.engine.previewProfileImport(json);
    assert.deepEqual(preview.packChoices.map(({ packs, names, waiting }) => ({ packs, names, waiting })), [
      { packs: ["acme/a", "acme/b"], names: ["MCP server Issues"], waiting: [{ pack: "acme/b", names: ["MCP server Issues"], until: "yes" }] },
    ]);
    const applied = target.engine.importProfiles(json, { digest: preview.digest, picks: { [preview.packChoices[0].id]: "acme/b" } });
    assert.ok(applied.effects.includes("Work reads acme/b first for MCP server Issues: its MCP server Issues loads once it has a yes on this computer, and until then acme/a loads MCP server Issues"), applied.effects.join("\n"));
    target.engine.on("Work");
    const generated = JSON.parse(generatedFiles(target.packdeckHome, "Work").get(".mcp.json")!) as { mcpServers: Record<string, unknown> };
    assert.deepEqual(Object.keys(generated.mcpServers), ["Issues"]);
    assert.equal(serverFrom(target.packdeckHome, "Work", "Issues"), "a");
    target.engine.off("Work");
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

test("the import preview asks only between packs whose part would load, and after the pick the profile loads the picked pack's subagent and approved MCP server", () => {
  // Intent: the person importing picks the pack that goes first where packs of one profile bring a part by the same
  // name, so the preview asks only where the order decides what loads: an MCP server needs a yes on this computer
  // before it loads, and a slash command or subagent whose front matter Packdeck does not read never loads.
  const source = makeTempEnv("packdeck-eligible-src-");
  const target = makeTempEnv("packdeck-eligible-dst-");
  const writePacks = (home: string) => {
    writeNamedPartsPack(home, "acme/one", { commands: ["review"], agents: ["helper"], servers: ["issues"] });
    writeNamedPartsPack(home, "acme/two", { agents: ["helper"] });
    fs.mkdirSync(path.join(packFilesRoot(home, "acme/two"), "commands"));
    fs.writeFileSync(path.join(packFilesRoot(home, "acme/two"), "commands", "review.md"), "\n---\ndescription: review\n---\nFrom acme/two.\n");
    writeNamedPartsPack(home, "acme/srv-p", { servers: ["issues"] });
    writeNamedPartsPack(home, "acme/srv-q", { servers: ["issues"] });
  };
  try {
    writePacks(source.packdeckHome);
    source.engine.createProfile("Work");
    source.engine.addToProfile("Work", "acme/one");
    source.engine.addToProfile("Work", "acme/two");
    for (const server of source.engine.mcpServers().filter((item) => item.packId.startsWith("acme/srv-"))) {
      source.engine.addToProfile("Work", server.packId, undefined, undefined, { kind: "mcp", memberId: server.id, memberName: server.name });
    }
    const json = source.engine.exportProfiles().json;

    writePacks(target.packdeckHome);
    approveServers(target, ["acme/srv-p", "acme/srv-q"], "issues");
    const preview = target.engine.previewProfileImport(json);
    // acme/one's MCP server has no yes here, so the picked servers decide which loads; acme/two's review does not load.
    assert.deepEqual(preview.packChoices.map(({ packs, names }) => ({ packs, names })), [
      { packs: ["acme/srv-p", "acme/srv-q"], names: ["MCP server issues"] },
      { packs: ["acme/one", "acme/two"], names: ["subagent helper"] },
    ]);
    const [server, helper] = preview.packChoices.map((choice) => choice.id);
    target.engine.importProfiles(json, { digest: preview.digest, picks: { [server]: "acme/srv-q", [helper]: "acme/two" } });
    target.engine.on("Work");
    const files = generatedFiles(target.packdeckHome, "Work");
    assert.deepEqual({ helper: fromPack(files.get("agents/helper.md")), review: fromPack(files.get("commands/review.md")), issues: serverFrom(target.packdeckHome, "Work", "issues") }, { helper: "acme/two", review: "acme/one", issues: "srv-q" });
    target.engine.off("Work");

    // With acme/one's MCP server approved too, only the whole packs compete for the name.
    saveProfiles(target.packdeckHome, []);
    writeNamedPartsPack(target.packdeckHome, "acme/two", { agents: ["helper"], servers: ["issues"] });
    approveServers(target, ["acme/one"], "issues");
    assert.deepEqual(target.engine.previewProfileImport(json).packChoices.map(({ packs, names }) => ({ packs, names })), [
      { packs: ["acme/one", "acme/two"], names: ["MCP server issues", "subagent helper"] },
    ]);
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

test("merging into a profile keeps which pack loads each part the import does not ask about, and refuses a pick that would change one", () => {
  // Intent: the person importing picks the pack that goes first where the bundle's packs bring a part by the same name,
  // and a merge adds to a profile this computer holds, so a part only the profile's own packs share keeps its pack.
  const source = makeTempEnv("packdeck-keep-src-");
  const target = makeTempEnv("packdeck-keep-dst-");
  const commandsOf = (env: ReturnType<typeof makeTempEnv>) => {
    env.engine.on("Work");
    const files = generatedFiles(env.packdeckHome, "Work");
    env.engine.off("Work");
    return { review: fromPack(files.get("commands/review.md")), tidy: fromPack(files.get("commands/tidy.md")) };
  };
  const orderOf = () => [...new Set(loadProfiles(target.packdeckHome).find((profile) => profile.name === "Work")!.members.map((member) => member.packId))];
  try {
    writeNamedPartsPack(source.packdeckHome, "acme/a", { commands: ["review"] });
    writeNamedPartsPack(source.packdeckHome, "acme/d", {});
    source.engine.createProfile("Work");
    source.engine.addToProfile("Work", "acme/a");
    source.engine.addToProfile("Work", "acme/d");
    const json = source.engine.exportProfiles().json;

    writeNamedPartsPack(target.packdeckHome, "acme/a", { commands: ["review"] });
    writeNamedPartsPack(target.packdeckHome, "acme/b", { commands: ["tidy"] });
    writeNamedPartsPack(target.packdeckHome, "acme/c", { commands: ["review", "tidy"] });
    writeNamedPartsPack(target.packdeckHome, "acme/d", {});
    saveProfiles(target.packdeckHome, [{ name: "Work", on: false, members: [{ packId: "acme/a" }, { packId: "acme/b" }, { packId: "acme/c" }] }]);
    assert.deepEqual(commandsOf(target), { review: "acme/a", tidy: "acme/b" });
    const preview = target.engine.previewProfileImport(json);
    assert.deepEqual(preview.packChoices.map(({ packs, names }) => ({ packs, names })), [{ packs: ["acme/a", "acme/c"], names: ["slash command review"] }]);
    const result = target.engine.importProfiles(json, { digest: preview.digest, picks: { [preview.packChoices[0].id]: "acme/c" } });
    assert.deepEqual(result.updatedProfiles, ["Work"]);
    assert.deepEqual(orderOf(), ["acme/b", "acme/c", "acme/a", "acme/d"]);
    assert.deepEqual(commandsOf(target), { review: "acme/c", tidy: "acme/b" });

    // When acme/b brings review too, acme/c cannot go before acme/a and acme/b while acme/b keeps tidy.
    writeNamedPartsPack(target.packdeckHome, "acme/b", { commands: ["review", "tidy"] });
    saveProfiles(target.packdeckHome, [{ name: "Work", on: false, members: [{ packId: "acme/a" }, { packId: "acme/b" }, { packId: "acme/c" }] }]);
    const refusing = target.engine.previewProfileImport(json);
    assert.deepEqual(refusing.packChoices.map(({ packs, names }) => ({ packs, names })), [{ packs: ["acme/a", "acme/b", "acme/c"], names: ["slash command review"] }]);
    assert.throws(
      () => target.engine.importProfiles(json, { digest: refusing.digest, picks: { [refusing.packChoices[0].id]: "acme/c" } }),
      /the packs picked for Work cannot all go first: a profile reads each pack once, and the picks, with the order Work already reads packs in for parts this import does not ask about, put acme\/c before acme\/b before acme\/c/,
    );
    assert.deepEqual(orderOf(), ["acme/a", "acme/b", "acme/c"]);
    target.engine.importProfiles(json, { digest: refusing.digest, picks: { [refusing.packChoices[0].id]: "acme/b" } });
    assert.deepEqual(orderOf(), ["acme/b", "acme/a", "acme/c", "acme/d"]);
    assert.deepEqual(commandsOf(target), { review: "acme/b", tidy: "acme/b" });
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

test("merging keeps the pack that loads each part the import does not ask about ahead of the other packs whose part would load, so a pick may move the rest", () => {
  // Intent: the person importing picks the pack that goes first where the bundle's packs bring a part by the same name,
  // and a merge never changes which pack loads a part only the profile's own packs share; the packs that do not load
  // that part are free to move for a pick.
  const source = makeTempEnv("packdeck-winner-src-");
  const targets = [makeTempEnv("packdeck-winner-dst-"), makeTempEnv("packdeck-winner-srv-"), makeTempEnv("packdeck-winner-ahead-")];
  const orderOf = (env: ReturnType<typeof makeTempEnv>) => [...new Set(loadProfiles(env.packdeckHome).find((profile) => profile.name === "Work")!.members.map((member) => member.packId))];
  const loaded = (env: ReturnType<typeof makeTempEnv>) => {
    env.engine.on("Work");
    const files = generatedFiles(env.packdeckHome, "Work");
    const found = { review: fromPack(files.get("commands/review.md")), tidy: fromPack(files.get("commands/tidy.md")), issues: serverFrom(env.packdeckHome, "Work", "issues") };
    env.engine.off("Work");
    return found;
  };
  const existing = [{ packId: "acme/a" }, { packId: "acme/b" }, { packId: "acme/c" }];
  try {
    writeNamedPartsPack(source.packdeckHome, "acme/d", { commands: ["review"] });
    source.engine.createProfile("Work");
    source.engine.addToProfile("Work", "acme/d");
    const json = source.engine.exportProfiles().json;

    // acme/a, acme/b and acme/c all bring tidy, and acme/a loads it; acme/c may go before acme/b for review.
    const [commands, servers, ahead] = targets;
    writeNamedPartsPack(commands.packdeckHome, "acme/a", { commands: ["tidy"] });
    writeNamedPartsPack(commands.packdeckHome, "acme/b", { commands: ["tidy", "review"] });
    writeNamedPartsPack(commands.packdeckHome, "acme/c", { commands: ["tidy", "review"] });
    writeNamedPartsPack(commands.packdeckHome, "acme/d", { commands: ["review"] });
    saveProfiles(commands.packdeckHome, [{ name: "Work", on: false, members: existing }]);
    const preview = commands.engine.previewProfileImport(json);
    assert.deepEqual(preview.packChoices.map(({ packs, names }) => ({ packs, names })), [{ packs: ["acme/b", "acme/c", "acme/d"], names: ["slash command review"] }]);
    commands.engine.importProfiles(json, { digest: preview.digest, picks: { [preview.packChoices[0].id]: "acme/c" } });
    assert.deepEqual(orderOf(commands), ["acme/a", "acme/c", "acme/b", "acme/d"]);
    assert.deepEqual(loaded(commands), { review: "acme/c", tidy: "acme/a", issues: undefined });

    // With an MCP server in place of tidy, acme/a's has no yes here, so acme/b loads it and keeps its place ahead of
    // acme/c: picking acme/c for review is refused, and picking acme/d moves only acme/d.
    writeNamedPartsPack(servers.packdeckHome, "acme/a", { servers: ["issues"] });
    writeNamedPartsPack(servers.packdeckHome, "acme/b", { commands: ["review"], servers: ["issues"] });
    writeNamedPartsPack(servers.packdeckHome, "acme/c", { commands: ["review"], servers: ["issues"] });
    writeNamedPartsPack(servers.packdeckHome, "acme/d", { commands: ["review"] });
    approveServers(servers, ["acme/b", "acme/c"], "issues");
    saveProfiles(servers.packdeckHome, [{ name: "Work", on: false, members: existing }]);
    assert.deepEqual(loaded(servers), { review: "acme/b", tidy: undefined, issues: "b" });
    const asked = servers.engine.previewProfileImport(json);
    assert.deepEqual(asked.packChoices.map(({ packs, names }) => ({ packs, names })), [{ packs: ["acme/b", "acme/c", "acme/d"], names: ["slash command review"] }]);
    assert.throws(
      () => servers.engine.importProfiles(json, { digest: asked.digest, picks: { [asked.packChoices[0].id]: "acme/c" } }),
      /the packs picked for Work cannot all go first: a profile reads each pack once, and the picks, with the order Work already reads packs in for parts this import does not ask about, put acme\/b before acme\/c before acme\/b/,
    );
    assert.deepEqual(orderOf(servers), ["acme/a", "acme/b", "acme/c"]);
    servers.engine.importProfiles(json, { digest: asked.digest, picks: { [asked.packChoices[0].id]: "acme/d" } });
    assert.deepEqual(orderOf(servers), ["acme/a", "acme/d", "acme/b", "acme/c"]);
    assert.deepEqual(loaded(servers), { review: "acme/d", tidy: undefined, issues: "b" });

    // Work reads acme/a then acme/b, both bringing review and issues, and only acme/b's server has a yes: acme/a cannot
    // load issues, so picking acme/b for review may put it first, and acme/b still loads issues.
    writeNamedPartsPack(ahead.packdeckHome, "acme/a", { commands: ["review"], servers: ["issues"] });
    writeNamedPartsPack(ahead.packdeckHome, "acme/b", { commands: ["review"], servers: ["issues"] });
    writeNamedPartsPack(ahead.packdeckHome, "acme/d", { commands: ["review"] });
    approveServers(ahead, ["acme/b"], "issues");
    saveProfiles(ahead.packdeckHome, [{ name: "Work", on: false, members: [{ packId: "acme/a" }, { packId: "acme/b" }] }]);
    assert.deepEqual(loaded(ahead), { review: "acme/a", tidy: undefined, issues: "b" });
    const first = ahead.engine.previewProfileImport(json);
    assert.deepEqual(first.packChoices.map(({ packs, names }) => ({ packs, names })), [{ packs: ["acme/a", "acme/b", "acme/d"], names: ["slash command review"] }]);
    ahead.engine.importProfiles(json, { digest: first.digest, picks: { [first.packChoices[0].id]: "acme/b" } });
    assert.deepEqual(orderOf(ahead), ["acme/b", "acme/a", "acme/d"]);
    assert.deepEqual(loaded(ahead), { review: "acme/b", tidy: undefined, issues: "b" });
  } finally {
    source.cleanup();
    for (const target of targets) target.cleanup();
  }
});

test("Apply refuses a pick made before this computer's packs came to share another part by that name, and writes nothing", () => {
  // Intent: the person importing picks the pack that goes first for the parts the preview names, so a pick is never
  // taken for a part the preview did not name, even when only this computer's packs changed after the preview.
  const source = makeTempEnv("packdeck-stale-src-");
  const target = makeTempEnv("packdeck-stale-dst-");
  try {
    for (const home of [source.packdeckHome, target.packdeckHome]) {
      writeNamedPartsPack(home, "acme/code", { commands: ["review"] });
      writeNamedPartsPack(home, "acme/writing", { commands: ["review"] });
    }
    source.engine.createProfile("Work");
    source.engine.addToProfile("Work", "acme/writing");
    source.engine.addToProfile("Work", "acme/code");
    const json = source.engine.exportProfiles().json;

    const preview = target.engine.previewProfileImport(json);
    assert.deepEqual(preview.packChoices.map((choice) => choice.names), [["slash command review"]]);
    for (const packId of ["acme/code", "acme/writing"]) {
      fs.writeFileSync(path.join(packFilesRoot(target.packdeckHome, packId), "commands", "tidy.md"), `---\ndescription: tidy\n---\nFrom ${packId}.\n`);
    }
    const stale = { [preview.packChoices[0].id]: "acme/code" };
    assert.throws(() => target.engine.importProfiles(json, { digest: preview.digest, picks: stale }), new RegExp(`this import has no pack choice ${preview.packChoices[0].id}`));
    const applied = runCli(["profile", "import", "-", "--apply", "--digest", preview.digest, "--use", `${preview.packChoices[0].id}=acme/code`], target, json);
    assert.notEqual(applied.status, 0, applied.stdout);
    assert.equal(loadProfiles(target.packdeckHome).length, 0);

    const again = target.engine.previewProfileImport(json);
    assert.deepEqual(again.packChoices.map((choice) => choice.names), [["slash command review", "slash command tidy"]]);
    assert.equal(again.digest, preview.digest);
    target.engine.importProfiles(json, { digest: again.digest, picks: { [again.packChoices[0].id]: "acme/code" } });
    assert.deepEqual([...new Set(loadProfiles(target.packdeckHome)[0].members.map((member) => member.packId))], ["acme/code", "acme/writing"]);
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

test("the import does not say a profile waits for an installed skill that is gone, since it can be turned on without it", () => {
  // Intent, from the review of the report that a profile holding a skill that is gone blocks every other switch: the
  // result must not name a skill the profile can be turned on without.
  const source = makeTempEnv("packdeck-gone-src-");
  const target = makeTempEnv("packdeck-gone-dst-");
  try {
    for (const home of [source.packdeckHome, target.packdeckHome]) {
      writeNamedPartsPack(home, "acme/code", { servers: ["issues"] });
      writeNamedPartsPack(home, "acme/writing", { servers: ["issues"] });
    }
    source.engine.createProfile("Work");
    source.engine.addToProfile("Work", "acme/code");
    source.engine.addToProfile("Work", "acme/writing");
    const json = source.engine.exportProfiles().json;

    const notes = path.join(target.userHome, ".claude", "skills", "release-notes");
    fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(notes, "SKILL.md"), "---\nname: release-notes\ndescription: Drafts the release notes\n---\n\nRead the merged changes first.\n");
    target.engine.scan();
    target.engine.createProfile("Work");
    target.engine.addToProfile("Work", "installed:claude", "release-notes", "release-notes");
    fs.rmSync(notes, { recursive: true });
    target.engine.scan();

    const preview = target.engine.previewProfileImport(json);
    const { effects } = target.engine.importProfiles(json, { digest: preview.digest, picks: { [preview.packChoices[0].id]: "acme/writing" } });
    assert.deepEqual(effects.filter((line) => line.startsWith("Work ")), [
      "Work reads acme/writing first for MCP server issues: its MCP server issues loads once it has a yes on this computer, and until then no pack loads MCP server issues",
    ]);
    target.engine.on("Work");
    assert.equal(loadProfiles(target.packdeckHome).find((profile) => profile.name === "Work")!.on, true);
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

test("the import preview asks which pack goes first where a pack this computer lacks brings a part by a name the bundle shows, and asks again once that pack is here", () => {
  // Intent: the import preview names missing packs and never fetches them (task goal), and the person importing picks
  // the pack that goes first where packs of one profile bring a part by the same name, so a name the bundle shows a
  // missing pack bringing is asked about, and a name only the pack itself shows is asked about once it is added.
  const source = makeTempEnv("packdeck-absent-src-");
  const target = makeTempEnv("packdeck-absent-dst-");
  try {
    writeNamedPartsPack(source.packdeckHome, "acme/here", { servers: ["issues"] });
    writeNamedPartsPack(source.packdeckHome, "acme/away", { servers: ["issues"] });
    writeNamedPartsPack(source.packdeckHome, "acme/near", { commands: ["triage"] });
    writeNamedPartsPack(source.packdeckHome, "acme/far", { commands: ["triage"] });
    source.engine.createProfile("Work");
    source.engine.addToProfile("Work", "acme/here");
    source.engine.addToProfile("Work", "acme/away");
    for (const command of source.engine.commands().filter((item) => item.name === "triage")) {
      source.engine.addToProfile("Work", command.packId, undefined, undefined, { kind: "command", memberId: command.id, memberName: command.name });
    }
    const json = source.engine.exportProfiles().json;

    writeNamedPartsPack(target.packdeckHome, "acme/here", { servers: ["issues"] });
    writeNamedPartsPack(target.packdeckHome, "acme/near", { commands: ["triage"] });
    const preview = target.engine.previewProfileImport(json);
    assert.deepEqual(preview.profiles.find((item) => item.name === "Work")!.missingPackRefs, ["acme/away", "acme/far"]);
    assert.deepEqual(preview.packChoices.map(({ packs, names }) => ({ packs, names })), [
      { packs: ["acme/away", "acme/here"], names: ["MCP server issues"] },
      { packs: ["acme/far", "acme/near"], names: ["slash command triage"] },
    ]);
    const [issues, triage] = preview.packChoices.map((choice) => choice.id);
    target.engine.importProfiles(json, { digest: preview.digest, picks: { [issues]: "acme/away", [triage]: "acme/far" } });
    const orderOf = () => [...new Set(loadProfiles(target.packdeckHome).find((profile) => profile.name === "Work")!.members.map((member) => member.packId))];
    assert.deepEqual(orderOf(), ["acme/away", "acme/far", "acme/here", "acme/near"]);
    // Importing again leaves Work's members as they are, while its pack choices still decide the order; picking the
    // packs already first writes nothing, and the result says so.
    const printed = runCli(["profile", "import", "-", "--preview"], target, json);
    assert.equal(printed.status, 0, printed.stderr);
    const lines = printed.stdout.split("\n");
    assert.equal(lines[lines.indexOf("  [unchanged] Work (+0)") + 1], "      members unchanged; the pack you pick can change which part loads", printed.stdout);
    const again = target.engine.importProfiles(json, { digest: preview.digest, picks: { [issues]: "acme/away", [triage]: "acme/far" } });
    assert.deepEqual(again.unchangedProfiles, ["Work"]);
    // A profile naming a pack this computer lacks cannot be turned on, so no other pack loads the part meanwhile.
    assert.deepEqual(again.effects.filter((line) => line.startsWith("Work ")), [
      "Work already reads acme/away first for MCP server issues: Work cannot be turned on until acme/away, acme/far are on this computer, and then acme/away's MCP server issues loads once it has a yes on this computer",
      "Work already reads acme/far first for slash command triage: Work cannot be turned on until acme/away, acme/far are on this computer",
    ]);
    assert.throws(() => target.engine.on("Work"), /unknown pack acme\/(away|far)/);

    writeNamedPartsPack(target.packdeckHome, "acme/away", { commands: ["review"], servers: ["issues"] });
    writeNamedPartsPack(target.packdeckHome, "acme/here", { commands: ["review"], servers: ["issues"] });
    const later = target.engine.previewProfileImport(json);
    assert.deepEqual(later.packChoices.map(({ packs, names }) => ({ packs, names })), [
      { packs: ["acme/away", "acme/here"], names: ["MCP server issues", "slash command review"] },
      { packs: ["acme/far", "acme/near"], names: ["slash command triage"] },
    ]);
    assert.notEqual(later.packChoices[0].id, issues);
    const result = target.engine.importProfiles(json, { digest: later.digest, picks: { [later.packChoices[0].id]: "acme/here", [triage]: "acme/far" } });
    assert.deepEqual(result.updatedProfiles, ["Work"]);
    assert.ok(result.effects.includes("Work reads acme/here first for MCP server issues, slash command review: Work cannot be turned on until acme/far is on this computer, and then acme/here's MCP server issues loads once it has a yes on this computer"), result.effects.join("\n"));
    assert.deepEqual(orderOf(), ["acme/here", "acme/away", "acme/far", "acme/near"]);

    // Once acme/far is here with the same triage, the choice names the same packs and part, but neither pack waits any
    // more: a pick made while acme/far was not here is refused until the person previews again, and nothing is written.
    writeNamedPartsPack(target.packdeckHome, "acme/far", { commands: ["triage"] });
    const saved = fs.readFileSync(path.join(target.packdeckHome, "profiles.json"), "utf8");
    assert.throws(
      () => target.engine.importProfiles(json, { digest: later.digest, picks: { [later.packChoices[0].id]: "acme/here", [triage]: "acme/far" } }),
      new RegExp(`this import has no pack choice ${triage}; preview it again`),
    );
    assert.equal(fs.readFileSync(path.join(target.packdeckHome, "profiles.json"), "utf8"), saved);
    const fresh = target.engine.previewProfileImport(json);
    assert.deepEqual(fresh.packChoices.map(({ id, packs, names, waiting }) => ({ same: id === triage, packs, names, waiting })).filter((choice) => choice.names.includes("slash command triage")), [
      { same: false, packs: ["acme/far", "acme/near"], names: ["slash command triage"], waiting: [] },
    ]);
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

test("the import preview tells an absent pack's MCP server in a config file of its own, whatever its name, from one in a slash command's front matter", () => {
  // Intent: the import preview names missing packs (task goal) and asks which pack goes first where packs of one profile
  // bring an MCP server by the same name; a server declared in a command's front matter never takes that name, so only
  // the one in a config file of its own is asked about, read from what the export records rather than the file's name.
  const source = makeTempEnv("packdeck-embedded-src-");
  const target = makeTempEnv("packdeck-embedded-dst-");
  try {
    writeNamedPartsPack(source.packdeckHome, "acme/here", { servers: ["issues"] });
    writeNamedPartsPack(source.packdeckHome, "acme/away-json", {});
    const json = packFilesRoot(source.packdeckHome, "acme/away-json");
    const manifest = JSON.parse(fs.readFileSync(path.join(json, ".claude-plugin", "plugin.json"), "utf8")) as Record<string, unknown>;
    manifest.mcpServers = "./servers.md";
    fs.writeFileSync(path.join(json, ".claude-plugin", "plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
    fs.writeFileSync(path.join(json, "servers.md"), JSON.stringify({ mcpServers: { issues: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/issues.js"] } } }, null, 2) + "\n");
    fs.writeFileSync(path.join(json, "issues.js"), "console.log(1);\n");
    writeNamedPartsPack(source.packdeckHome, "acme/away-embedded", {});
    const embedded = path.join(packFilesRoot(source.packdeckHome, "acme/away-embedded"), "commands");
    fs.mkdirSync(embedded);
    fs.writeFileSync(path.join(embedded, "review.md"), "---\ndescription: review\nmcpServers:\n  issues:\n    command: node\n    args: [\"${CLAUDE_PLUGIN_ROOT}/issues.js\"]\n---\nReview.\n");
    fs.writeFileSync(path.join(embedded, "..", "issues.js"), "console.log(2);\n");
    source.engine.createProfile("Work");
    for (const packId of ["acme/here", "acme/away-json", "acme/away-embedded"]) source.engine.addToProfile("Work", packId);
    const exported = source.engine.exportProfiles().json;
    const servers = (JSON.parse(exported) as { packs: Array<{ id: string; parts: Array<{ kind: string; key: string; config: string; embedded?: true }> }> }).packs
      .flatMap((pack) => pack.parts.filter((part) => part.kind === "server").map((part) => ({ pack: pack.id, key: part.key, config: part.config, embedded: part.embedded })));
    assert.deepEqual(servers, [
      { pack: "acme/away-embedded", key: "issues", config: "commands/review.md", embedded: true },
      { pack: "acme/away-json", key: "issues", config: "servers.md", embedded: undefined },
      { pack: "acme/here", key: "issues", config: ".mcp.json", embedded: undefined },
    ]);

    writeNamedPartsPack(target.packdeckHome, "acme/here", { servers: ["issues"] });
    const preview = target.engine.previewProfileImport(exported);
    assert.deepEqual(preview.profiles.find((item) => item.name === "Work")!.missingPackRefs, ["acme/away-embedded", "acme/away-json"]);
    assert.deepEqual(preview.packChoices.map(({ packs, names, waiting }) => ({ packs, names, waiting })), [
      { packs: ["acme/away-json", "acme/here"], names: ["MCP server issues"], waiting: [
        { pack: "acme/away-json", names: ["MCP server issues"], until: "pack" },
        { pack: "acme/here", names: ["MCP server issues"], until: "yes" },
      ] },
    ]);
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

test("an export whose pack declares a hook in a skill's front matter and an MCP server in a slash command's front matter reads back in the import preview and Apply", () => {
  // Intent: export carries a profile's packs with their executable parts and import previews and applies that JSON
  // (task goal), so every part Packdeck lists, wherever the pack declares it, must read back on the other computer.
  const source = makeTempEnv("packdeck-front-matter-src-");
  const target = makeTempEnv("packdeck-front-matter-dst-");
  const writePack = (home: string) => {
    writeNamedPartsPack(home, "acme/fm", {});
    const files = packFilesRoot(home, "acme/fm");
    fs.writeFileSync(path.join(files, "fm-notes", "SKILL.md"), "---\nname: fm-notes\ndescription: Notes.\nhooks:\n  PostToolUse:\n    - matcher: Edit\n      hooks:\n        - type: command\n          command: node ${CLAUDE_PLUGIN_ROOT}/check.js\n---\n# fm-notes\n");
    fs.writeFileSync(path.join(files, "check.js"), "console.log(1);\n");
    fs.mkdirSync(path.join(files, "commands"));
    fs.writeFileSync(path.join(files, "commands", "review.md"), "---\ndescription: review\nmcpServers:\n  issues:\n    command: node\n    args: [\"${CLAUDE_PLUGIN_ROOT}/check.js\"]\n---\nReview.\n");
  };
  try {
    writePack(source.packdeckHome);
    source.engine.createProfile("Work");
    source.engine.addToProfile("Work", "acme/fm");
    const json = source.engine.exportProfiles().json;
    const parts = (JSON.parse(json) as { packs: Array<{ parts: Array<{ kind: string; config: string; embedded?: true }> }> }).packs[0].parts;
    assert.deepEqual(parts.map(({ kind, config, embedded }) => ({ kind, config, embedded })), [
      { kind: "hook", config: "fm-notes/SKILL.md", embedded: true },
      { kind: "server", config: "commands/review.md", embedded: true },
    ]);

    writePack(target.packdeckHome);
    const preview = target.engine.previewProfileImport(json);
    assert.equal(preview.canApply, true);
    assert.deepEqual(preview.partDifferences, []);
    const printed = runCli(["profile", "import", "-", "--preview"], target, json);
    assert.equal(printed.status, 0, printed.stderr);
    const applied = target.engine.importProfiles(json, { digest: preview.digest });
    assert.deepEqual(applied.createdProfiles, ["Work"]);
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

test("bounded check: after merging a bundle into a profile this computer holds, turning it on loads each shared subagent and approved MCP server from the pack picked for it, keeps the pack of each part the import does not ask about, and Apply refuses picks no pack order can meet", () => {
  // Rule: after an import that merges into a profile with a pick for every pack choice, turning the profile on loads
  // each subagent and approved MCP server several of its packs share from the pack picked for it, and each part only
  // the profile's own packs share from the pack that loaded it before; Apply refuses picks no order can meet, writing
  // nothing.
  // Bound: an existing profile of three whole packs, a subagent shared by the first two, an approved MCP server by the
  // first and third and a slash command by the last two, merged with a bundle that names the first and a fourth pack:
  // every one of the 4 sets of picks.
  const source = makeTempEnv("packdeck-merge-src-");
  const target = makeTempEnv("packdeck-merge-dst-");
  try {
    writeNamedPartsPack(source.packdeckHome, "acme/a", { agents: ["helper"], servers: ["issues"] });
    writeNamedPartsPack(source.packdeckHome, "acme/d", {});
    source.engine.createProfile("Work");
    source.engine.addToProfile("Work", "acme/a");
    source.engine.addToProfile("Work", "acme/d");
    const json = source.engine.exportProfiles().json;

    writeNamedPartsPack(target.packdeckHome, "acme/a", { agents: ["helper"], servers: ["issues"] });
    writeNamedPartsPack(target.packdeckHome, "acme/b", { commands: ["tidy"], agents: ["helper"] });
    writeNamedPartsPack(target.packdeckHome, "acme/c", { commands: ["tidy"], servers: ["issues"] });
    writeNamedPartsPack(target.packdeckHome, "acme/d", {});
    approveServers(target, ["acme/a", "acme/c"], "issues");
    const existing = [{ packId: "acme/a" }, { packId: "acme/b" }, { packId: "acme/c" }];
    saveProfiles(target.packdeckHome, [{ name: "Work", on: false, members: existing }]);
    const preview = target.engine.previewProfileImport(json);
    const choiceFor = (name: string) => preview.packChoices.find((choice) => choice.names.includes(name))!;
    assert.deepEqual(preview.packChoices.map(({ packs, names }) => ({ packs, names })), [
      { packs: ["acme/a", "acme/c"], names: ["MCP server issues"] },
      { packs: ["acme/a", "acme/b"], names: ["subagent helper"] },
    ]);

    const orders = [["acme/a", "acme/b", "acme/c"], ["acme/a", "acme/c", "acme/b"], ["acme/b", "acme/a", "acme/c"], ["acme/b", "acme/c", "acme/a"], ["acme/c", "acme/a", "acme/b"], ["acme/c", "acme/b", "acme/a"]];
    const sets = { helper: ["acme/a", "acme/b"], issues: ["acme/a", "acme/c"] };
    let met = 0;
    for (const helper of sets.helper) for (const issues of sets.issues) {
      const picked = { helper, issues };
      // The order the profile read the packs in before decides tidy: acme/b stays before acme/c.
      const meetable = orders.some((order) => order.indexOf("acme/b") < order.indexOf("acme/c") && (Object.keys(sets) as Array<keyof typeof sets>).every((name) => sets[name].every((packId) => order.indexOf(picked[name]) <= order.indexOf(packId))));
      const picks = { [choiceFor("subagent helper").id]: helper, [choiceFor("MCP server issues").id]: issues };
      if (!meetable) {
        assert.throws(() => target.engine.importProfiles(json, { digest: preview.digest, picks }), /the packs picked for Work cannot all go first: a profile reads each pack once, and the picks, with the order Work already reads packs in for parts this import does not ask about, put acme\/[a-c] before acme\/[a-c] before acme\/[a-c] before acme\/[a-c]/, JSON.stringify(picked));
        assert.deepEqual(loadProfiles(target.packdeckHome)[0].members, existing);
        continue;
      }
      met += 1;
      target.engine.importProfiles(json, { digest: preview.digest, picks });
      target.engine.on("Work");
      const files = generatedFiles(target.packdeckHome, "Work");
      assert.deepEqual(
        { helper: fromPack(files.get("agents/helper.md")), issues: `acme/${serverFrom(target.packdeckHome, "Work", "issues")}`, tidy: fromPack(files.get("commands/tidy.md")) },
        { ...picked, tidy: "acme/b" },
        JSON.stringify(picked),
      );
      target.engine.off("Work");
      saveProfiles(target.packdeckHome, [{ name: "Work", on: false, members: existing }]);
    }
    // Three of the four can be met: acme/a first for helper and acme/c first for issues would need acme/a before
    // acme/b, acme/c before acme/a and acme/b before acme/c.
    assert.equal(met, 3);
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

test("updating an existing pack skips unresolvable members of off imported profiles, and adding a missing pack refuses skill name clashes", async () => {
  // Intent: an imported off profile referencing missing packs must not block updating other packs, and adding the missing pack later must not create a duplicate-skill clash.
  const env = makeTempEnv("packdeck-add-update-");
  try {
    const updateDir = path.join(env.root, "update-pack");
    fs.mkdirSync(path.join(updateDir, "shared"), { recursive: true });
    fs.writeFileSync(path.join(updateDir, "shared", "SKILL.md"), "---\nname: shared\ndescription: v1\n---\n# shared\n");
    env.engine.add(updateDir);
    saveProfiles(env.packdeckHome, [{
      name: "Imported",
      on: false,
      members: [
        { packId: "update-pack", skillName: "shared" },
        { packId: "acme/not-yet-added" },
      ],
    }]);

    // Update update-pack while the off imported profile still references acme/not-yet-added.
    env.engine.setPackUpdates(true);
    fs.writeFileSync(path.join(updateDir, "shared", "SKILL.md"), "---\nname: shared\ndescription: v2\n---\n# shared\n");
    fs.mkdirSync(path.join(updateDir, "brought-by-update"), { recursive: true });
    fs.writeFileSync(path.join(updateDir, "brought-by-update", "SKILL.md"), "---\nname: brought-by-update\ndescription: new\n---\n# new\n");
    const updated = await updateAndApply(env.engine, "update-pack");
    assert.equal(updated.changed, true);

    // Pre-create a pack whose id matches the imported profile's missing pack reference and verify addPack refuses the clash.
    const repoDir = path.join(env.root, "clash-pack");
    fs.mkdirSync(path.join(repoDir, "shared"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "shared", "SKILL.md"), "---\nname: shared\ndescription: clashes\n---\n# shared\n");
    saveProfiles(env.packdeckHome, [{
      name: "ImportedClash",
      on: false,
      members: [
        { packId: "update-pack", skillName: "shared" },
        { packId: "clash-pack" },
      ],
    }]);
    assert.throws(() => env.engine.add(repoDir), /ImportedClash already holds a skill named shared/);
    assert.equal(fs.existsSync(packDir(env.packdeckHome, "clash-pack")), false);
  } finally {
    env.cleanup();
  }
});

test("preview preserves separate plugin-id and clash block reasons without text matching", () => {
  // Intent: a profile whose plugin id collides must still show its reason when another profile has a skill clash.
  const env = makeTempEnv("packdeck-reasons-");
  try {
    writeHookPack(env.packdeckHome, {
      id: "acme/a",
      source: "https://github.com/acme/a",
      commit: "1111111111111111111111111111111111111111",
      skills: ["dup"],
    });
    writeHookPack(env.packdeckHome, {
      id: "acme/b",
      source: "https://github.com/acme/b",
      commit: "2222222222222222222222222222222222222222",
      skills: ["dup"],
    });
    saveProfiles(env.packdeckHome, [{ name: "My Work", on: false, members: [] }]);
    const bundle = JSON.stringify({
      format: PORTABLE_PROFILE_FORMAT,
      version: PORTABLE_PROFILE_VERSION,
      packs: [],
      profiles: [
        { name: "my-work", members: [] },
        {
          name: "my-work two",
          members: [
            { packId: "acme/a", kind: "skill", skillName: "dup" },
            { packId: "acme/b", kind: "skill", skillName: "dup" },
          ],
        },
      ],
      tags: {},
    });
    const preview = env.engine.previewProfileImport(bundle);
    assert.equal(preview.canApply, false);
    const slugEntry = preview.profiles.find((p) => p.name === "my-work");
    const clashEntry = preview.profiles.find((p) => p.name === "my-work two");
    assert.equal(slugEntry?.blockReason, "plugin-id");
    assert.match(slugEntry?.blockDetail ?? "", /same plugin as My Work/);
    assert.equal(clashEntry?.blockReason, "clash");
    assert.match(clashEntry?.blockDetail ?? "", /already holds a skill named dup/);
    assert.match(preview.warnings.join("\n"), /plugin id: my-work\b/i);
    assert.match(preview.warnings.join("\n"), /my-work two already holds a skill named dup/);
  } finally {
    env.cleanup();
  }
});

test("confirmImport refuses a staged pack that causes a duplicate skill clash in an imported profile", () => {
  // Intent: staged imports must enforce the same duplicate-skill rule as pack add and update.
  const env = makeTempEnv("packdeck-confirm-clash-");
  try {
    writeHookPack(env.packdeckHome, {
      id: "existing-pack",
      source: "https://github.com/acme/existing-pack",
      commit: "1111111111111111111111111111111111111111",
      skills: ["shared"],
    });
    const stagedDir = path.join(env.root, "staged-clash-pack");
    fs.mkdirSync(path.join(stagedDir, "shared"), { recursive: true });
    fs.writeFileSync(
      path.join(stagedDir, "shared", "SKILL.md"),
      "---\nname: shared\ndescription: clashes with existing-pack\n---\n# shared\n",
    );
    saveProfiles(env.packdeckHome, [{
      name: "ImportedStagedClash",
      on: false,
      members: [
        { packId: "existing-pack", skillName: "shared" },
        { packId: "staged-clash-pack" },
      ],
    }]);

    const draft = stageFolder(env.packdeckHome, stagedDir);
    assert.ok(draft.choices.length > 0);
    validateImport(env.packdeckHome, draft.id, { selection: draft.choices.map((c) => c.code) });
    assert.throws(
      () => confirmImport(env.packdeckHome, draft.id, () => []),
      /ImportedStagedClash already holds a skill named shared/,
    );
    assert.equal(fs.existsSync(packDir(env.packdeckHome, "staged-clash-pack")), false);
  } finally {
    env.cleanup();
  }
});

test("CLI profile import preview prints not-compared rows, not-read status and unread picked-part notice when hooks/hooks.json cannot be read on either computer", { skip: readsEverything }, () => {
  // Intent: PACK-890 goal on the real packdeck CLI: naming an unreadable settings file in import preview instead of
  // calling its hooks missing or extra.
  const src = makeTempEnv("packdeck-cli-unread-src-");
  const dst = makeTempEnv("packdeck-cli-unread-dst-");
  const spec = {
    id: "acme/cli-unread",
    source: "https://github.com/acme/cli-unread",
    commit: "abcdef0123456789abcdef0123456789abcdef01",
    skills: ["ship"],
    hookCommand: "node ${CLAUDE_PLUGIN_ROOT}/check.js",
  };
  let reopen: (() => void) | null = null;
  try {
    writeHookPack(src.packdeckHome, spec);
    writeHookPack(dst.packdeckHome, spec);
    const hook = src.engine.hooks().find((item) => item.packId === spec.id)!;
    saveProfiles(src.packdeckHome, [{
      name: "Shipping",
      on: false,
      members: [{ packId: spec.id, kind: "hook", memberId: hook.id, memberName: hook.name }],
    }]);

    const clean = src.engine.exportProfiles().json;
    reopen = denyRead(path.join(packFilesRoot(dst.packdeckHome, spec.id), "hooks", "hooks.json"));
    const localPreview = runCli(["profile", "import", "-", "--preview"], dst, clean);
    reopen();
    reopen = null;
    assert.equal(localPreview.status, 0, localPreview.stderr);
    assert.match(localPreview.stdout, /^      not checked, a file or folder could not be read: acme\/cli-unread hook on PostToolUse matching Write$/m);
    assert.doesNotMatch(localPreview.stdout, /missing parts:/);
    assert.match(localPreview.stdout, /^  - acme\/cli-unread not compared hook on PostToolUse matching Write: this computer could not read hooks\/hooks\.json \((?:EACCES|EPERM)\)$/m);
    assert.match(localPreview.stdout, /hook on PostToolUse matching Write \[not-read\]/);
    assert.match(localPreview.stderr, /warning: Any hooks declared in hooks\/hooks\.json from acme\/cli-unread could not be compared; this computer could not read hooks\/hooks\.json \((?:EACCES|EPERM)\)\./);

    reopen = denyRead(path.join(packFilesRoot(src.packdeckHome, spec.id), "hooks", "hooks.json"));
    const partial = runCli(["profile", "export"], src);
    reopen();
    reopen = null;
    assert.equal(partial.status, 0, partial.stderr);
    assert.match(partial.stderr, /^warning: Packdeck 0\.3\.0 and older cannot import this export\./m);
    const remotePreview = runCli(["profile", "import", "-", "--preview"], dst, partial.stdout);
    assert.equal(remotePreview.status, 0, remotePreview.stderr);
    assert.doesNotMatch(remotePreview.stdout, /extra parts:/);
    assert.match(remotePreview.stdout, /^  - acme\/cli-unread not compared hook on PostToolUse matching Write: the exporting computer could not read hooks\/hooks\.json \((?:EACCES|EPERM)\)$/m);
    assert.match(remotePreview.stderr, /warning: Any hooks declared in hooks\/hooks\.json from acme\/cli-unread could not be compared; the exporting computer could not read hooks\/hooks\.json \((?:EACCES|EPERM)\)\./);
  } finally {
    reopen?.();
    src.cleanup();
    dst.cleanup();
  }
});
