// PACK-201 part routes-and-sources: a source parser turns one checked public link into a supported source and
// optional pin on its one declared public host; the destination is shown before anything is fetched, the download
// keeps the import guards, and nothing is fetched or kept without a current approval. The network is a local stand-in.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { codeViews } from "../src/code-views.ts";
import { openEngine } from "../src/engine.ts";
import type { ImportDraft } from "../src/import-draft.ts";
import type { ResolvedAddress, TransportResponse } from "../src/net-guard.ts";
import { homesFromEnv } from "../src/paths.ts";
import { codePackage, guest, standInWorker } from "./code-fixtures.ts";
import { answer, gitArchive, plainRepository } from "./local-git.ts";

const supported = { skip: process.platform !== "linux" || process.arch !== "x64" };
const here = path.dirname(fileURLToPath(import.meta.url));
const id = "code:catalog";
const host = "catalog.example.org";
const link = `https://links.example.net/skills/test-first`;
const archive = `https://${host}/skills.zip`;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

type Page = { status?: number; headers?: Record<string, string>; body?: Buffer };

function setup(t: import("node:test").TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "code-source-"));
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
    [{ source: `https://user:secret@${host}/skills.zip` }, /./],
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
  install({ source: archive });
  for (const bad of ["http://links.example.net/a", "https://127.0.0.1/a", "https://10.0.0.5/a", `${link}?token=abc`, `${link}#part`,
    "https://user:secret@links.example.net/a", "file:///etc/passwd", "skills"]) {
    await assert.rejects(engine.sourceChoice(bad, id), Error, bad);
  }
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
  const env = { HOME: dir, PACKDECK_HOME: home, PACKDECK_REGISTER_CLI: "0", PATH: "" };
  const cli = (...args: string[]) => execFileSync(process.execPath, [path.resolve(here, "../src/cli.ts"), ...args], { env, encoding: "utf8", stdio: "pipe" });
  assert.deepEqual(JSON.parse(cli("stage", "import", link, "--source", id, "--json")), await engine.sourceChoice(link, id));
  assert.throws(() => cli("stage", "import", link, "--source", id, "--destination", "0".repeat(64)), /differs from the one shown/);
  assert.throws(() => cli("stage", "import", link, "--destination", "0".repeat(64)), /goes with --source/);
  assert.deepEqual(drafts(), []);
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
