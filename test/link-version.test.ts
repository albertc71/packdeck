// Intent: adding owner/repo#v1.2 or a GitHub link ending in #v1.2 fetches that version, or says that the part after #
// was ignored. A copied link can end in #readme, and a pack saved before this rule holds the default branch's files
// under a source that still ends in its part.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import tls from "node:tls";
import { openEngine } from "../src/engine.ts";
import { ignoredLinkPartNotice } from "../src/ignored-link-part.ts";
import type { NetworkOptions } from "../src/net-guard.ts";
import { defaultHomes, packDir } from "../src/paths.ts";
import { existingGitRemote } from "../src/pack-recovery.ts";
import { sanitizeRemoteSource } from "../src/profile-sync.ts";
import { addPack, parseSource } from "../src/store.ts";
import type { PackRecord } from "../src/types.ts";
import { updateAndApply } from "./apply-update.ts";
import { answer, fixtureGitEnv, githubAddress, githubCertificate, plainRepository, refList, runGit, serveRepository } from "./local-git.ts";
import { localGitTransport } from "./local-git-transport.ts";
import { scratchFolder } from "./scratch-folder.ts";

const packId = "example/skills";
const repoLink = `https://github.com/${packId}`;

// A stand-in for github.com/example/skills whose default branch moved on after v1.2, for both ways of adding a pack.
async function repository(t: TestContext) {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-link-version-"));
  const repo = plainRepository(root);
  runGit(repo, ["branch", "-M", "main"]);
  // GitHub serves any commit a branch or tag reaches; Git's own server does so only when told to.
  runGit(repo, ["config", "uploadpack.allowReachableSHA1InWant", "true"]);
  const advance = (line: string) => {
    fs.appendFileSync(path.join(repo, "skills/tdd/SKILL.md"), `\n${line}\n`);
    runGit(repo, ["commit", "-qam", line]);
    return runGit(repo, ["rev-parse", "HEAD"]);
  };
  const tagged = runGit(repo, ["rev-parse", "HEAD"]);
  for (const tag of ["v1.2", "v1.2.zip", "v1.2.git", "both"]) runGit(repo, ["tag", "-a", tag, "-m", tag]);
  const branched = advance("Write the failing test first.");
  for (const branch of ["feature/fix-#12", "both"]) runGit(repo, ["branch", branch]);
  const head = advance("Keep each step small.");
  runGit(repo, ["tag", "main", tagged]);
  const transport = localGitTransport(repo);
  const env = { GIT_ALLOW_PROTOCOL: transport.protocol, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${transport.url}.insteadOf`, GIT_CONFIG_VALUE_0: `${repoLink}.git`, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  const server = await serveRepository(repo, { sent: 0 });
  t.after(() => server.close());
  const network: NetworkOptions = {
    lookup: async () => [githubAddress],
    connect: (_address, _port, servername) => tls.connect({ host: "127.0.0.1", port: server.port, servername, ca: githubCertificate().cert }),
    transport: async (url) => answer(url.href === refList ? 200 : 404),
  };
  let homes = 0;
  const library = () => {
    const paths = defaultHomes(path.join(root, `home-${homes++}`));
    const engine = openEngine({ home: paths.packdeck, homes: paths, allowRoots: [root], network });
    const record = path.join(packDir(paths.packdeck, packId), "pack.json");
    const saved = (): PackRecord => JSON.parse(fs.readFileSync(record, "utf8"));
    const routes = {
      add: async (source: string) => engine.add(source).ignoredLinkPart,
      "Add link": async (source: string) => {
        const draft = await engine.stageImport(source);
        assert.ok(draft.kind === "import");
        engine.validateDraft(draft.id, { selection: draft.choices.map(({ code }) => code) });
        await engine.confirmDraft(draft.id);
        return draft.ignoredLinkPart;
      },
    };
    return { engine, routes, saved, record, home: paths.packdeck, files: path.join(path.dirname(record), "files") };
  };
  return { root, repo, advance, commits: { tagged, branched, head }, env, library };
}

const routeNames = ["add", "Add link"] as const;

test("a # part on a GitHub link fetches the version it names, and anything else is named as ignored", async (t) => {
  const { commits: { tagged, branched, head }, library } = await repository(t);
  const cases: { link: string; commit: string; source: string; ignored?: string }[] = [
    { link: `${packId}#v1.2`, commit: tagged, source: `${repoLink}/tree/v1.2` },
    { link: `${repoLink}#v1.2`, commit: tagged, source: `${repoLink}/tree/v1.2` },
    { link: `${repoLink}.git#refs/tags/both`, commit: tagged, source: `${repoLink}/tree/refs/tags/both` },
    { link: `${packId}#both`, commit: branched, source: `${repoLink}/tree/both` },
    { link: `${packId}#feature/fix-#12`, commit: branched, source: `${repoLink}/tree/feature/fix-%2312` },
    { link: `${repoLink}#feature%2Ffix-%2312`, commit: branched, source: `${repoLink}/tree/feature/fix-%2312` },
    { link: `${packId}#${branched}`, commit: branched, source: `${repoLink}/tree/${branched}` },
    // Read back as typed, the first would be an archive link and the second would lose its ending.
    { link: `${packId}#v1.2.zip`, commit: tagged, source: `${repoLink}/tree/v1.2%2Ezip` },
    { link: `${packId}#v1.2.git`, commit: tagged, source: `${repoLink}/tree/v1.2%2Egit` },
    { link: `${repoLink}#readme`, commit: head, source: repoLink, ignored: "readme" },
    { link: `${packId}#v9`, commit: head, source: packId, ignored: "v9" },
    { link: `${packId}#${tagged.slice(0, 7)}`, commit: head, source: packId, ignored: tagged.slice(0, 7) },
    { link: `${repoLink}#v1.2/skills`, commit: head, source: repoLink, ignored: "v1.2/skills" },
    { link: `${repoLink}/tree/v1.2#usage`, commit: tagged, source: `${repoLink}/tree/v1.2`, ignored: "usage" },
    { link: `${repoLink}/tree/v1.2#main`, commit: tagged, source: `${repoLink}/tree/v1.2`, ignored: "main" },
  ];
  for (const { link, commit, source, ignored } of cases) for (const route of routeNames) {
    const { routes, saved, engine } = library();
    assert.equal(await routes[route](link), ignored, `${route} ${link}`);
    assert.equal(saved().commit, commit, `${route} ${link}`);
    assert.equal(saved().source, source, `${route} ${link}`);
    assert.equal("ignoredLinkPart" in saved(), false, "the notice belongs to the add, not to the pack");
    // Another computer and a later update read the saved source, so it must give the same version on its own.
    assert.equal(sanitizeRemoteSource(saved().source)?.source, source);
    engine.setPackUpdates(true);
    assert.equal((await engine.update(packId)).after, commit, `${route} ${link} after an update`);
  }
});

test("a pack saved with its # part keeps the branch it was fetched from through update, a second add and lost files", async (t) => {
  const { advance, commits, library } = await repository(t);
  const links = { add: `${packId}#v1.2`, "Add link": `${repoLink}#v1.2` };
  for (const route of routeNames) {
    const { engine, routes, saved, record, files } = library();
    await routes[route](links[route].split("#")[0]);
    fs.writeFileSync(record, JSON.stringify({ ...saved(), source: links[route] }));
    const latest = advance(`Follow up on ${route}.`);
    assert.notEqual(latest, commits.tagged);
    engine.setPackUpdates(true);
    assert.equal((await updateAndApply(engine, packId)).after, latest);
    assert.equal(saved().source, links[route]);
    if (route === "add") assert.equal(engine.add(links[route]).ignoredLinkPart, "v1.2");
    fs.rmSync(files, { recursive: true });
    assert.equal(await routes[route](links[route]), "v1.2");
    assert.equal(saved().commit, latest);
    assert.equal(saved().source, links[route]);
    assert.ok(fs.existsSync(path.join(files, "skills/tdd/SKILL.md")));
  }
});

test("asking for a version of a pack already saved from another one is refused, never answered with the saved copy", async (t) => {
  const { library } = await repository(t);
  // A branch and a tag of one name are two versions: "both" is a branch and a tag, and so is the default branch's name.
  const asks: [saved: string, asked: string, same: boolean][] = [
    [packId, `${packId}#v1.2`, false],
    [packId, `${packId}#refs/tags/main`, false],
    [`${packId}#refs/tags/main`, packId, false],
    [`${packId}#both`, `${packId}#refs/tags/both`, false],
    [`${packId}#both`, `${repoLink}/tree/refs/tags/both`, false],
    [`${packId}#refs/tags/both`, `${packId}#both`, false],
    [`${packId}#refs/tags/both`, `${packId}#refs/heads/both`, false],
    [packId, `${packId}#main`, true],
    [`${packId}#refs/tags/v1.2`, `${packId}#v1.2`, true],
    [`${packId}#both`, `${packId}#refs/heads/both`, true],
  ];
  for (const route of routeNames) for (const [first, second, same] of asks) {
    const { engine, routes, saved } = library();
    await routes[route](first);
    const before = saved();
    // Add link refuses any pack already saved, so a link to the same version is given to packdeck add.
    if (same) assert.equal(engine.add(second).commit, before.commit, `${second} after ${route} ${first}`);
    else await assert.rejects(routes[route](second), /already (added|exists)/, `${route} ${second} after ${first}`);
    assert.deepEqual(saved(), before);
  }
});

test("a pack pinned by its commit alone is not given back for another version", async (t) => {
  const { commits: { tagged, head }, library } = await repository(t);
  // As a marketplace entry with a sha is saved: the commit, with no branch name, under the marketplace's own link. Older
  // records do not say that it is a commit.
  for (const refKind of ["commit", undefined]) {
    const { engine, saved, record } = library();
    engine.add(packId);
    fs.writeFileSync(record, JSON.stringify({ ...saved(), source: "https://example.com/marketplace.json#skills", branch: null, refKind }));
    for (const link of [packId, repoLink, `${packId}#readme`, `${packId}#v1.2`, `${packId}#${tagged}`]) assert.throws(() => engine.add(link), /already added/, `${link} with ${refKind}`);
    assert.equal(engine.add(`${packId}#${head}`).commit, head);
  }
});

// Intent: packdeck add dir/my#folder adds that folder when it exists, as dir/plain and ./dir/my#folder already do.
test("packdeck add reads a relative folder as that folder when its name also reads as a GitHub link", async (t) => {
  const { root, library } = await repository(t);
  const before = process.cwd();
  process.chdir(root);
  // Restored here, not in t.after: Windows cannot remove the scratch folder while the process is in it.
  try {
    for (const typed of [`${packId}#v1.2`, `${packId}.git`]) {
      const skill = path.join(root, typed, "release-notes");
      fs.mkdirSync(skill, { recursive: true });
      fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: release-notes\ndescription: Write the notes for a tagged release.\n---\n\nList what changed for people first.\n");
      const pack = library().engine.add(typed);
      assert.equal(pack.source, path.join(root, typed));
      assert.equal(pack.commit, null);
      assert.deepEqual(pack.skills.map(({ name }) => name), ["release-notes"]);
    }
  } finally {
    process.chdir(before);
  }
});

test("packdeck add uses a local checkout beneath github.com and still accepts GitHub links", async (t) => {
  const { root, env, commits, library } = await repository(t);
  const bare = `github.com/${packId}`;
  const local = path.join(root, bare);
  const skill = path.join("release-notes", "SKILL.md");
  const text = "---\nname: release-notes\ndescription: Write release notes.\n---\n\nList local changes first.\n";
  fs.mkdirSync(path.join(local, path.dirname(skill)), { recursive: true });
  fs.writeFileSync(path.join(local, skill), text);
  if (process.platform !== "win32") {
    // On POSIX the filesystem can resolve https:// as a folder named https: followed by separators.
    fs.mkdirSync(path.join(root, "https:", bare), { recursive: true });
  }
  const remoteOnly = path.join(root, "remote-only");
  fs.mkdirSync(remoteOnly);

  const add = (source: string, cwd = root) => {
    const { home, saved } = library();
    const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../src/bin.js"), "add", source], {
      cwd, encoding: "utf8",
      env: { ...fixtureGitEnv, ...env, HOME: root, USERPROFILE: root, PACKDECK_HOME: home, PACKDECK_REGISTER_CLI: "0" },
    });
    assert.equal(result.status, 0, `${source}: ${result.stderr}`);
    return { home, saved, shown: JSON.parse(result.stdout) };
  };
  for (const source of [local, `./${bare}`, bare]) {
    const { home, shown } = add(source);
    assert.equal(shown.id, "skills", source);
    const directory = packDir(home, shown.id);
    const pack: PackRecord = JSON.parse(fs.readFileSync(path.join(directory, "pack.json"), "utf8"));
    assert.equal(pack.source, local, source);
    assert.equal(pack.commit, null, source);
    assert.equal(fs.readFileSync(path.join(directory, "files", skill), "utf8"), text, source);
  }
  assert.equal(add(repoLink).saved().commit, commits.head);
  assert.equal(add(`${bare}#v1.2`, remoteOnly).saved().commit, commits.tagged);
});

test("bare local github.com checkouts never collide with saved remote packs or break updates, and non-matching local paths fail locally", async (t) => {
  const { root, advance, commits, library } = await repository(t);
  const bare = `github.com/${packId}`;
  const local = path.join(root, bare);
  const skill = path.join("release-notes", "SKILL.md");
  const text = "---\nname: release-notes\ndescription: Write release notes.\n---\n\nList local changes first.\n";
  fs.mkdirSync(path.join(local, path.dirname(skill)), { recursive: true });
  fs.writeFileSync(path.join(local, skill), text);
  const broken = path.join(root, "github.com", "example", "broken");
  fs.symlinkSync(path.join(root, "does-not-exist"), broken, "junction");
  const regular = path.join(root, "github.com", "example", "regular");
  fs.writeFileSync(regular, "not a folder\n");

  const before = process.cwd();
  process.chdir(root);
  try {
    // 1. A saved remote pack recorded as bare github.com/owner/repo must not intercept adding a local folder of that path.
    for (const direct of [false, true]) for (const lostFiles of [false, true]) {
      const { home, engine, saved, record } = library();
      engine.add(packId);
      const remoteRecord: PackRecord = { ...saved(), source: bare };
      fs.writeFileSync(record, JSON.stringify(remoteRecord));
      if (lostFiles) fs.rmSync(path.join(packDir(home, packId), "files"), { recursive: true });
      const added = direct ? addPack(home, bare, ["release-notes"]) : engine.add(bare, ["release-notes"]);
      assert.equal(added.id, "skills");
      assert.equal(added.source, local);
      assert.equal(added.commit, null);
      assert.equal(fs.readFileSync(path.join(packDir(home, "skills"), "files", skill), "utf8"), text);
      assert.deepEqual(saved(), remoteRecord);
    }

    // 2. Missing, broken-symlink, unexpanded and non-GitHub URL forms must not fall back to GitHub; a regular file stays local.
    const localOnlyFailures = [
      path.join(root, "missing", bare),
      `./github.com/${packId}-missing`,
      `../${path.basename(root)}/github.com/${packId}-missing`,
      `~/src/${bare}`,
      `./github.com/example/broken`,
      `https://evil.example/${bare}`,
    ];
    for (const source of localOnlyFailures) {
      assert.throws(() => parseSource(source), /cannot add .* not a GitHub pack or a folder/, source);
    }
    assert.deepEqual(
      { git: parseSource("./github.com/example/regular").git, local: parseSource("./github.com/example/regular").local },
      { git: null, local: regular },
    );
    assert.equal(existingGitRemote(local), null);
    assert.equal(existingGitRemote(`http://evil.example/${bare}`), null);
    for (const source of [bare, `git@github.com:${packId}.git`, `ssh://git@github.com/${packId}.git`, `${repoLink}?tab=readme`]) {
      assert.equal(existingGitRemote(source)?.remote, `${repoLink}.git`, source);
    }

    // 3. Updating a recorded remote pack with source github.com/owner/repo must ignore a local folder of that name in cwd.
    for (const legacy of [false, true]) {
      const { engine, saved, record } = library();
      engine.add(packId);
      const prior: PackRecord = { ...saved(), source: bare };
      if (legacy) delete prior.refresh;
      fs.writeFileSync(record, JSON.stringify(prior));
      const latest = advance(`Advance remote past ${commits.head.slice(0, 7)} (${legacy ? "legacy" : "refresh"}).`);
      engine.setPackUpdates(true);
      const updated = await updateAndApply(engine, packId);
      assert.equal(updated.after, latest);
      assert.equal(saved().source, bare);
      assert.equal(saved().commit, latest);
    }
  } finally {
    process.chdir(before);
  }
});

test("an ignored # part on a bare github.com link stays remote even when a local folder matches the stripped path", async (t) => {
  const { root, commits, library } = await repository(t);
  const bare = `github.com/${packId}`;
  const tree = `${bare}/tree/main`;
  for (const dir of [bare, tree]) {
    const skill = path.join(root, dir, "local-only");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: local-only\ndescription: Local decoy.\n---\n\nDo not import.\n");
  }
  const before = process.cwd();
  process.chdir(root);
  try {
    for (const [source, expectedSource, expectedPart] of [
      [`${bare}#readme`, bare, "readme"],
      [`${tree}#usage`, tree, "usage"],
    ] as const) {
      const { engine, saved } = library();
      const added = engine.add(source);
      assert.equal(added.id, packId, source);
      assert.equal(added.source, expectedSource, source);
      assert.equal(added.commit, commits.head, source);
      assert.equal(added.ignoredLinkPart, expectedPart, source);
      assert.equal(saved().commit, commits.head, source);
      assert.equal(saved().source, expectedSource, source);
    }
  } finally {
    process.chdir(before);
  }
});

test("packdeck add names an ignored # part on standard error and keeps its JSON as it was", async (t) => {
  const { root, env, library } = await repository(t);
  const run = (link: string) => {
    const { home } = library();
    const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../src/bin.js"), "add", link], { encoding: "utf8", env: { ...fixtureGitEnv, ...env, HOME: root, USERPROFILE: root, PACKDECK_HOME: home, PACKDECK_REGISTER_CLI: "0" } });
    assert.equal(result.status, 0, result.stderr);
    return { shown: JSON.parse(result.stdout), told: result.stderr.trim() };
  };
  const plain = run(packId);
  assert.equal(plain.told, "");
  assert.equal(run(`${packId}#v1.2`).told, "");
  const ignored = run(`${repoLink}#readme`);
  assert.equal(ignored.told, "Packdeck ignored #readme at the end of the link. This copy is from the main branch.");
  assert.deepEqual(ignored.shown, plain.shown);
});

test("the notice names the version used when there is one", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  for (const [copy, used] of [
    [{ branch: "main", refKind: "branch", commit }, " This copy is from the main branch."],
    [{ branch: "v1.2", refKind: "tag", commit }, " This copy is from tag v1.2."],
    [{ branch: commit, refKind: "commit", commit }, " This copy is from commit 0123456789ab."],
    [{ branch: "main", commit }, " This copy is from main."],
    [{ branch: null, commit: null }, ""],
  ] as const) assert.equal(ignoredLinkPartNotice("usage", copy), `Packdeck ignored #usage at the end of the link.${used}`);
});
