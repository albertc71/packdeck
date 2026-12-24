// PACK-201 part routes-and-sources: a source parser turns one checked public link into a supported source and
// optional pin on its one declared public host; the destination is shown before anything is fetched, the download
// keeps the import guards, and nothing is fetched or kept without a current approval. The network is a local stand-in.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { codeViews } from "../src/code-views.ts";
import { openEngine } from "../src/engine.ts";
import type { ImportDraft } from "../src/import-draft.ts";
import type { ResolvedAddress, TransportResponse } from "../src/net-guard.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import { codePackage, guest, standInWorker } from "./code-fixtures.ts";
import { answer, gitArchive, githubAddress, githubCertificate, plainRepository, refList, runGit, serveRepository } from "./local-git.ts";
import { plainFolder } from "./scratch-folder.ts";

const supported = { skip: process.platform !== "linux" || process.arch !== "x64" };
const here = path.dirname(fileURLToPath(import.meta.url));
const id = "code:catalog";
const host = "catalog.example.org";
const link = `https://links.example.net/skills/test-first`;
const archive = `https://${host}/skills.zip`;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

type Page = { status?: number; headers?: Record<string, string>; body?: Buffer };

function setup(t: import("node:test").TestContext) {
  const dir = plainFolder("code-source-");
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const home = path.join(dir, "packdeck");
  const zip = gitArchive(plainRepository(dir), "zip");
  const pages: Record<string, Page> = { [archive]: { body: zip } };
  const lookups: string[] = [];
  const requests: string[] = [];
  const hooks: { lookup?: () => void; request?: () => void; read?: () => void; address?: string } = {};
  const stand = standInWorker();
  const engine = openEngine({
    home, homes: homesFromEnv({ PACKDECK_HOME: home }, dir), allowRoots: [dir], registerWithCli: false,
    worker: stand.worker,
    network: {
      // Each hook runs after a turn of the loop, outside the library lock a lookup or request is started under.
      lookup: async (name) => {
        lookups.push(name);
        await new Promise((resolve) => setImmediate(resolve));
        hooks.lookup?.();
        return [{ address: hooks.address ?? "93.184.216.34", family: 4 } as ResolvedAddress];
      },
      transport: async (url): Promise<TransportResponse> => {
        requests.push(url.href);
        await new Promise((resolve) => setImmediate(resolve));
        hooks.request?.();
        const page = pages[url.href] ?? { status: 404 };
        return answer(page.status ?? 200, page.body ?? "", page.headers ?? {}, () => hooks.read?.());
      },
      connect: () => assert.fail("an archive source makes no Git connection"),
    },
  });
  const plugins = codeViews(home);
  const install = (reply: object, destination = host) => {
    const folder = codePackage(dir, id, "source", destination, guest(JSON.stringify(reply)));
    plugins.add(folder);
    plugins.review(id).apply();
    return folder;
  };
  const drafts = () => fs.existsSync(path.join(home, "drafts")) ? fs.readdirSync(path.join(home, "drafts")) : [];
  const fetch = async (destination: string, signal?: AbortSignal) =>
    await engine.stageImport(link, undefined, undefined, { parser: id, destination, signal }) as ImportDraft;
  return { dir, home, engine, plugins, install, zip, pages, lookups, requests, hooks, stand, drafts, fetch };
}

test("the parser is given only the link, and its source is shown before anything is fetched", supported, async (t) => {
  const { engine, plugins, install, zip, lookups, requests, stand, drafts, fetch, home } = setup(t);
  install({ source: archive, pin: sha(zip) });
  const shown = await engine.sourceChoice(link, id);
  assert.deepEqual([shown.plugin.id, shown.plugin.version, shown.link, shown.source, shown.host, shown.pin, shown.kind],
    [id, "1.0.0", link, archive, host, sha(zip), "archive"]);
  assert.equal(shown.plugin.sha256, plugins.inspect(id).digest);
  assert.deepEqual([lookups, requests, drafts()], [[], [], []]);
  const draft = await fetch(shown.destination);
  assert.deepEqual([lookups, requests], [[host], [archive]]);
  assert.deepEqual(stand.inputs, [JSON.stringify({ link }), JSON.stringify({ link })]);
  // It waits as a draft for review and Save; nothing is in the library yet.
  assert.deepEqual(drafts(), [draft.id]);
  assert.equal(fs.existsSync(path.join(home, "library")) && fs.readdirSync(path.join(home, "library")).length > 0, false);
  engine.validateDraft(draft.id, { selection: draft.choices.map((choice) => choice.code) });
  engine.confirmDraft(draft.id);
  assert.equal(fs.readdirSync(path.join(home, "library")).length, 1);
});

test("a source outside the declared host, or anything but a supported source and pin, is refused unfetched", supported, async (t) => {
  const { engine, plugins, install, zip, lookups, requests } = setup(t);
  const refused: [object, RegExp][] = [
    [{ source: "https://elsewhere.example.org/skills.zip" }, /only plain links on catalog\.example\.org/],
    [{ source: `https://${host}:8443/skills.zip` }, /only plain links/],
    [{ source: `${archive}?download=1` }, /only plain links/],
    [{ source: `${archive}#main` }, /only plain links/],
    [{ source: `http://${host}/skills.zip` }, /not an https link/],
    [{ source: `git@${host}:acme/skills.git` }, /not an https link/],
    [{ source: `https://user:secret@${host}/skills.zip` }, /credentials/],
    [{ source: `https://${host}/%67hp_${"a1B2".repeat(9)}/skills.zip` }, /looks like it holds a credential/],
    [{ source: `https://${host}/.claude-plugin/marketplace.json` }, /marketplace/],
    [{ source: archive, run: "setup.sh" }, /other than a source and an optional pin/],
    [{ source: archive, pin: 7 }, /other than a source and an optional pin/],
    [{ command: "curl" }, /other than a source and an optional pin/],
    [{ source: archive, pin: "main" }, /pin that does not fit/],
    [{ source: archive, pin: "a".repeat(40) }, /pin that does not fit/],
  ];
  for (const [reply, why] of refused) {
    if (plugins.list().length) plugins.remove(id);
    install(reply);
    await assert.rejects(engine.sourceChoice(link, id), why, JSON.stringify(reply));
    await assert.rejects(engine.stageImport(link, undefined, undefined, { parser: id, destination: sha(zip) }), why, JSON.stringify(reply));
  }
  assert.deepEqual([lookups, requests], [[], []]);
});

test("only a checked public link reaches a parser", supported, async (t) => {
  const { engine, install, stand } = setup(t);
  // Nor may a parser declare such a name as the host it sends links to.
  for (const name of ["home.arpa", "nas.home.arpa"]) assert.throws(() => install({ source: archive }, name), /names one public host/, name);
  install({ source: archive });
  const token = `ghp_${"a1B2".repeat(9)}`;
  const refused: [string, RegExp][] = [
    ["http://links.example.net/a", /http links are refused/],
    ["https://127.0.0.1/a", /private and loopback/],
    ["https://10.0.0.5/a", /private and loopback/],
    ["https://localhost./a", /private and loopback/],
    ["https://intranet/a", /private and loopback/],
    ["https://nas.home.arpa/a", /private and loopback/],
    ["https://home.arpa/a", /private and loopback/],
    [`${link}?token=abc`, /no query/],
    [`${link}#part`, /no query/],
    ["https://user:secret@links.example.net/a", /credentials/],
    [`https://links.example.net/%67hp_${token.slice(4)}`, /looks like it holds a credential/],
    [`https://links.example.net/%2567hp_${token.slice(4)}`, /looks like it holds a credential/],
    ["file:///etc/passwd", /file links are refused/],
    ["skills", /public https link/],
  ];
  for (const [bad, why] of refused) await assert.rejects(engine.sourceChoice(bad, id), why, bad);
  assert.deepEqual(stand.inputs, []);
});

test("the download keeps the import guards: public address, same host, matching pin", supported, async (t) => {
  const { engine, install, pages, lookups, requests, hooks, drafts, fetch } = setup(t);
  install({ source: archive });
  const shown = await engine.sourceChoice(link, id);
  hooks.address = "10.0.0.5";
  await assert.rejects(fetch(shown.destination), /private/);
  assert.deepEqual([requests, drafts()], [[], []]);
  delete hooks.address;
  lookups.length = 0;
  pages[archive] = { status: 302, headers: { location: "https://elsewhere.example.org/skills.zip" } };
  await assert.rejects(fetch(shown.destination), /redirect|site/i);
  assert.deepEqual([lookups, requests, drafts()], [[host], [archive], []]);
});

test("a pin that does not match the download keeps nothing", supported, async (t) => {
  const { engine, install, drafts, fetch } = setup(t);
  install({ source: archive, pin: "0".repeat(64) });
  await assert.rejects(fetch((await engine.sourceChoice(link, id)).destination), /sha256|pin|match/i);
  assert.deepEqual(drafts(), []);
});

test("another destination, a disabled source kind, a revoked parser and a cancel fetch nothing or keep nothing", supported, async (t) => {
  const { engine, plugins, install, lookups, requests, hooks, drafts, fetch } = setup(t);
  install({ source: archive });
  const shown = await engine.sourceChoice(link, id);
  await assert.rejects(fetch("0".repeat(64)), /differs from the one shown/);
  engine.plugins.apply({ operations: [{ op: "switch", id: "link-source:archive", enabled: false }] });
  await assert.rejects(engine.sourceChoice(link, id), /off/i);
  await assert.rejects(fetch(shown.destination), /off/i);
  engine.plugins.undo();
  plugins.switch(id, false);
  await assert.rejects(fetch(shown.destination), /Review this installation/);
  plugins.switch(id, true);
  await assert.rejects(fetch(shown.destination), /differs from the one shown/);
  assert.throws(() => engine.stageImport(link, undefined, "one", { parser: id, destination: shown.destination }), /--entry/);
  assert.deepEqual([lookups, requests], [[], []]);
  const current = await engine.sourceChoice(link, id);
  const controller = new AbortController();
  hooks.request = () => controller.abort();
  await assert.rejects(fetch(current.destination, controller.signal), /cancelled/);
  assert.deepEqual([requests, drafts()], [[archive], []]);
});

test("the CLI shows the destination without fetching and refuses any other one", { skip: supported.skip || (!fs.existsSync(path.join(here, "../desktop/dist-runner/client.mjs")) && "the isolated worker is not built") }, async (t) => {
  const { dir, home, engine, install, drafts } = setup(t);
  install({ source: archive });
  // The route CLI test can run in parallel. The native worker locks its executable, so separate homes
  // alone cannot give the two tests independent installations. Keep the CLI's normal relative lookup.
  const cliRoot = path.join(dir, "cli");
  for (const folder of ["src", "desktop/dist-runner"]) {
    fs.cpSync(path.resolve(here, "..", folder), path.join(cliRoot, folder), { recursive: true });
  }
  for (const name of ["package.json", "node_modules", "runner"]) {
    fs.symlinkSync(path.resolve(here, "..", name), path.join(cliRoot, name));
  }
  const entry = path.join(cliRoot, "src", "cli.ts");
  const env = { HOME: dir, PACKDECK_HOME: home, PACKDECK_REGISTER_CLI: "0", PATH: "" };
  const cli = (...args: string[]) => execFileSync(process.execPath, [entry, ...args], { env, encoding: "utf8", stdio: "pipe" });
  assert.deepEqual(JSON.parse(cli("stage", "import", link, "--source", id, "--json")), await engine.sourceChoice(link, id));
  assert.throws(() => cli("stage", "import", link, "--source", id, "--destination", "0".repeat(64)), /differs from the one shown/);
  assert.throws(() => cli("stage", "import", link, "--destination", "0".repeat(64)), /goes with --source/);
  // Written as one argument, the parser would be passed over and the link fetched as it is.
  for (const option of [`--source=${id}`, `--destination=${"0".repeat(64)}`]) {
    assert.throws(() => cli("stage", "import", link, option), /takes its value as the next argument/);
  }
  assert.deepEqual(drafts(), []);
  // The parser is chosen, shown and not fetched, and a line that hides it stops. Each name the child looks up is written
  // down and fails.
  const names = path.join(dir, "names");
  const resolver = path.join(dir, "resolver.mjs");
  fs.writeFileSync(resolver, `import dns from "node:dns"; import fs from "node:fs";
dns.promises.lookup = async (host) => { fs.appendFileSync(${JSON.stringify(names)}, host + "\\n"); throw new Error("no network here"); };`);
  const observed = (...args: string[]) => execFileSync(process.execPath, ["--import", resolver, entry, ...args], { env, encoding: "utf8", stdio: "pipe" });
  assert.deepEqual(JSON.parse(observed("stage", "import", link, "--source", id, "--json")), await engine.sourceChoice(link, id));
  const hidden: Array<[string[], RegExp]> = [
    [["--text", "--source", id], /stage import does not take --text/],
    [["--entry", "--source", id], /--entry needs a value/],
    [["--entry", `--source=${id}`], /--source takes its value as the next argument/],
  ];
  for (const [words, message] of hidden) assert.throws(() => observed("stage", "import", link, ...words), message);
  assert.deepEqual([fs.existsSync(names), drafts()], [false, []]);
  // Without a parser the same link is looked up at once, so the empty record above means something.
  assert.throws(() => observed("stage", "import", link), /could not be found/);
  assert.equal(fs.readFileSync(names, "utf8"), "links.example.net\n");
  // PACK-201 keeps the built-ins: a value that only looks like an option stays a value.
  const example = "--route=west is the example to document";
  const built = JSON.parse(cli("stage", "build", "--text", example, "--json")) as { id: string };
  assert.ok((engine.inspectDraft(built.id) as { request: string }).request.includes(example));
});

// A repository on github.com is fetched by Git over its own connections, which the approval and switch hold too.
test("a parser's Git source imports at its pin, and a withdrawal after the probe allows no connection", supported, async (t) => {
  const { dir, home, drafts } = setup(t);
  const repo = plainRepository(fs.mkdtempSync(path.join(dir, "git-")));
  const served = await serveRepository(repo, { sent: 0 });
  t.after(() => served.close());
  // The pin is a commit behind the default branch's tip, so only the pin can put it in the draft.
  const pin = runGit(repo, ["rev-parse", "HEAD"]);
  runGit(repo, ["commit", "--quiet", "--allow-empty", "-m", "Later"]);
  let dials: unknown[] = [];
  let names: string[] = [];
  let probe: () => void = () => {};
  let looked: () => void = () => {};
  const engine = openEngine({
    home, homes: homesFromEnv({ PACKDECK_HOME: home }, dir), allowRoots: [dir], registerWithCli: false,
    worker: standInWorker().worker,
    network: {
      lookup: async (name) => { names.push(name); await new Promise((resolve) => setImmediate(resolve)); looked(); return [githubAddress]; },
      connect: (address, port, servername) => { dials.push({ address, port, servername }); return tls.connect({ host: "127.0.0.1", port: served.port, servername, ca: githubCertificate().cert }); },
      transport: async (url) => { if (url.href !== refList) return answer(404); await new Promise((resolve) => setImmediate(resolve)); probe(); return answer(200); },
    },
  });
  const plugins = codeViews(home);
  plugins.add(codePackage(dir, id, "source", "github.com", guest(JSON.stringify({ source: "https://github.com/example/skills", pin }))));
  plugins.review(id).apply();
  const shown = await engine.sourceChoice(link, id);
  const fetch = () => engine.stageImport(link, undefined, undefined, { parser: id, destination: shown.destination });
  const draft = await fetch() as ImportDraft;
  assert.equal(draft.commit, pin);
  assert.deepEqual([...new Set(names)], ["github.com"]);
  assert.ok(dials.length > 0);
  for (const dial of dials) assert.deepEqual(dial, { address: githubAddress, port: 443, servername: "github.com" });
  assert.deepEqual(drafts(), [draft.id]);
  engine.cancelDraft(draft.id);
  dials = [];
  probe = () => plugins.deny(id);
  await assert.rejects(fetch(), /approval changed|Review this installation/);
  assert.deepEqual([dials, drafts()], [[], []]);
  // Nothing watches the kind's switch: only the check as each connection starts holds it.
  plugins.review(id).apply();
  const again = await engine.sourceChoice(link, id);
  // The switch goes during the lookup Git's connection follows, so only the check at the connection is left to refuse it.
  probe = () => { looked = () => engine.plugins.apply({ operations: [{ op: "switch", id: "link-source:github", enabled: false }] }); };
  await assert.rejects(engine.stageImport(link, undefined, undefined, { parser: id, destination: again.destination }), /switched off|Links from this kind/);
  assert.deepEqual([dials, drafts()], [[], []]);
});

test("another process's withdrawal during a download keeps nothing", supported, async (t) => {
  const { dir, home, engine, install, hooks, requests, drafts, fetch } = setup(t);
  install({ source: archive });
  const shown = await engine.sourceChoice(link, id);
  const env = { HOME: dir, PACKDECK_HOME: home, PACKDECK_REGISTER_CLI: "0", PATH: "" };
  hooks.request = () => { execFileSync(process.execPath, [path.resolve(here, "../src/cli.ts"), "plugins", "deny", id], { env, stdio: "pipe" }); };
  await assert.rejects(fetch(shown.destination), /approval changed|Review this installation/);
  assert.deepEqual([requests, drafts()], [[archive], []]);
});

// A destination is only ever a parser's: without one the app takes no import for it.
test("the app refuses a destination that names no parser before fetching", supported, async (t) => {
  const { engine, lookups, requests, drafts } = setup(t);
  await assert.rejects(async () => createPanelRequests(engine)["packdeck.draft.import"]({ source: archive, destination: "0".repeat(64) }), /goes with the parser/);
  assert.deepEqual([lookups, requests, drafts()], [[], [], []]);
});

// The machine check: a lookup or request starts, and a draft is kept, only while the parser shown is still approved
// and its source kind is on. Every pair of changes, at every pair of the four moments a fetch passes.
const changes = ["unchanged", "off", "off-on", "deny", "approve-again", "reinstall", "source-off", "source-off-on", "restore"] as const;
const moments = ["before the fetch", "during the lookup", "during the request", "after the download"] as const;

test("every pair of changes between choice, lookup, request and Save fetches only what is currently approved", supported, async (t) => {
  const { dir, engine, plugins, install, lookups, requests, hooks, drafts, fetch } = setup(t);
  const folder = install({ source: archive });
  const pairs = moments.flatMap((_, early) => moments.map((__, late) => [early, late])).filter(([early, late]) => early < late);
  for (const [early, late] of pairs) for (const first of changes) for (const second of changes) {
    const label = `${first} ${moments[early]}, then ${second} ${moments[late]}`;
    if (plugins.list().length) plugins.remove(id);
    plugins.add(folder);
    plugins.review(id).apply();
    engine.plugins.apply({ operations: [{ op: "switch", id: "link-source:archive", enabled: true }] });
    let approval: "shown" | "changed" | "off" | "gone" = "shown";
    let kind = true;
    function change(action: typeof changes[number]) {
      switch (action) {
        case "unchanged": break;
        case "off": if (approval === "shown" || approval === "changed") { plugins.switch(id, false); approval = "off"; } break;
        case "off-on": if (approval !== "gone") { plugins.switch(id, false); plugins.switch(id, true); approval = "changed"; } break;
        case "deny": plugins.deny(id); approval = "gone"; break;
        case "approve-again": plugins.deny(id); plugins.review(id).apply(); approval = "changed"; break;
        case "reinstall": plugins.remove(id); plugins.add(folder); plugins.review(id).apply(); approval = "changed"; break;
        case "source-off": case "source-off-on":
          engine.plugins.apply({ operations: [{ op: "switch", id: "link-source:archive", enabled: false }] });
          if (action === "source-off-on") engine.plugins.apply({ operations: [{ op: "switch", id: "link-source:archive", enabled: true }] });
          kind = action === "source-off-on";
          break;
        case "restore": engine.restore(); approval = "gone"; break;
      }
    }
    const allowed = () => approval === "shown" && kind;
    const reached: (boolean | undefined)[] = [];
    const at = (moment: number) => {
      if (moment === early) change(first);
      if (moment === late) change(second);
      reached[moment] = allowed();
    };
    for (const name of drafts()) fs.rmSync(path.join(dir, "packdeck", "drafts", name), { recursive: true });
    const shown = await engine.sourceChoice(link, id);
    lookups.length = requests.length = 0;
    hooks.lookup = () => at(1);
    hooks.request = () => at(2);
    hooks.read = () => at(3);
    at(0);
    const outcome = await fetch(shown.destination).then(() => "kept", () => "refused");
    // A lookup starts only if allowed before the fetch, the request only if still allowed after the lookup, and the
    // draft is kept only if still allowed when the download has been read.
    assert.equal(lookups.length, reached[0] ? 1 : 0, `${label}: lookups`);
    assert.equal(requests.length, reached[0] && reached[1] ? 1 : 0, `${label}: requests`);
    // Nothing starts while the download is read, so a source kind switched back on by its end still counts.
    assert.equal(outcome, reached[0] && reached[1] && reached[3] ? "kept" : "refused", `${label}: outcome`);
    assert.equal(drafts().length, outcome === "kept" ? 1 : 0, `${label}: drafts`);
  }
});
