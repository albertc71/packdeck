// One yes over one pack's full list. The ask: "gives one yes for the full list shown", "Each can be left out or refused
// alone", "a list that changed since it was shown is refused, and a changed file needs a new yes. No yes covers another
// pack." VISION.md: a yes covers a hook or tool server's exact config and files.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { loadApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { LIST_CHANGED, type ShownPart } from "../src/pack-review.ts";
import { defaultHomes } from "../src/paths.ts";
import { RestoreChanged } from "../src/restore-plan.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";

const hook = (command: string) => ({ type: "command", command });
const FIXTURE = fileURLToPath(new URL("fixtures/guard-kit/", import.meta.url));
const GUARD = Object.fromEntries([".claude-plugin/plugin.json", "hooks/hooks.json", ".mcp.json", "after-edit.sh", "check.js", "server.js"]
  .map((file) => [file, fs.readFileSync(path.join(FIXTURE, file), "utf8")]));
const HOOKS = JSON.parse(GUARD["hooks/hooks.json"]) as { hooks: Record<string, unknown[]> };
const SERVERS = JSON.parse(GUARD[".mcp.json"]) as { mcpServers: Record<string, unknown> };
const OTHER: Record<string, string> = {
  ".claude-plugin/plugin.json": JSON.stringify({ name: "other-kit" }),
  "hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [hook("node ${CLAUDE_PLUGIN_ROOT}/done.js")] }] } }),
  "done.js": "console.log('done')\n",
};
// The file each guard-kit part runs, which is how a case names a part.
const RUNS = ["after-edit.sh", "check.js", "server.js"] as const;

function setup(t: TestContext) {
  const root = scratchFolder(t, "packdeck-pack-review-");
  const homes = defaultHomes(root);
  for (const folder of [homes.claude, homes.codex]) fs.mkdirSync(folder, { recursive: true });
  const bin = path.join(root, "bin");
  for (const name of ["node", "sh", "npx"]) writeExecutableStandIn(bin, name);
  t.after(scopeExecutableSearch(bin));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const add = (name: string, files: Record<string, string>) => {
    const source = path.join(root, name);
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
      fs.writeFileSync(path.join(source, file), text);
    }
    return engine.add(source).id;
  };
  const guard = add("guard-kit", GUARD);
  const other = add("other-kit", OTHER);
  // The library's copy is what an agent would run, so it is what a case edits.
  const filesRoot = path.join(homes.packdeck, "library", guard, "files");
  const list = (pack: string) => engine.packReview(pack).parts;
  const running = (file: string, pack = guard) => list(pack).find((part) => part.files.includes(file))!.id;
  const yeses = () => loadApprovals(homes.packdeck).map(({ id, hash }) => ({ id, hash })).sort((a, b) => a.id.localeCompare(b.id));
  const forget = () => {
    for (const file of ["approvals.json", "refusals.json"]) fs.rmSync(path.join(homes.packdeck, file), { force: true });
  };
  return { engine, homes, guard, other, add, filesRoot, list, running, yeses, forget };
}

function subsets<T>(items: readonly T[]): T[][] {
  return items.reduce<T[][]>((all, item) => [...all, ...all.map((some) => [...some, item])], [[]]);
}

test("a pack's list holds its waiting hooks and tool servers, and names why one is refused", (t) => {
  const { guard, list } = setup(t);
  const rows = list(guard).map(({ kind, name, matcher, command, args, files, refused }) => ({ kind, name, matcher, command: [command, ...(args ?? [])].join(" "), files, refused: refused !== null }));
  assert.deepEqual(rows, [
    { kind: "hook", name: "PostToolUse", matcher: "Edit|Write", command: "sh ${CLAUDE_PLUGIN_ROOT}/after-edit.sh", files: ["after-edit.sh"], refused: false },
    { kind: "hook", name: "SessionStart", matcher: undefined, command: "node ${CLAUDE_PLUGIN_ROOT}/check.js", files: ["check.js"], refused: false },
    { kind: "server", name: "guard", matcher: undefined, command: "node ${CLAUDE_PLUGIN_ROOT}/server.js", files: ["server.js"], refused: false },
    { kind: "server", name: "reviews", matcher: undefined, command: "npx -y @guard-kit/reviews", files: [], refused: true },
  ]);
  assert.match(list(guard)[3].refused!, /package runner|downloads/);
  assert.equal(list(guard)[2].reach.network.total > 0, true, "the file the server runs names a network request");
});

test("bounded check: one yes records the picked parts of exactly the list shown, and nothing else", (t) => {
  const { engine, guard, other, list, running, yeses, forget } = setup(t);
  const current: ShownPart[] = list(guard);
  const foreign: ShownPart = list(other)[0];
  const allowable = RUNS.map((file) => running(file));
  const stale = (part: ShownPart) => ({ ...part, hash: part.hash.replace(/^./, (first) => (first === "0" ? "1" : "0")) });
  const variants: { name: string; shown: ShownPart[] }[] = [
    { name: "the list as it is", shown: current },
    { name: "another pack's part added", shown: [...current, foreign] },
    ...current.flatMap((part, at) => [
      { name: `part ${at} missing`, shown: current.filter((item) => item !== part) },
      { name: `part ${at} shown with other bytes`, shown: current.map((item) => (item === part ? stale(item) : item)) },
      { name: `part ${at} shown as refused or allowed the other way`, shown: current.map((item) => (item === part ? { ...item, refused: item.refused === null ? "a reason it was not shown with" : null } : item)) },
      { name: `part ${at} listed twice`, shown: [...current, part] },
    ]),
  ];
  let cases = 0;
  for (const { name, shown } of variants) {
    for (const picked of subsets([...current.map((part) => part.id), foreign.id])) {
      forget();
      cases += 1;
      const what = `${name}, picked ${picked.join(" ") || "nothing"}`;
      const good = shown === current && picked.length > 0 && picked.every((id) => allowable.includes(id));
      if (good) {
        engine.allowPack(guard, shown, picked);
        assert.deepEqual(yeses(), current.filter((part) => picked.includes(part.id)).map(({ id, hash }) => ({ id, hash })).sort((a, b) => a.id.localeCompare(b.id)), what);
      } else {
        assert.throws(() => engine.allowPack(guard, shown, picked), what);
        assert.deepEqual(yeses(), [], what);
      }
    }
  }
  assert.equal(cases, 576);
});

test("a file or declaration changed after the list was shown refuses the yes; another pack's change does not", (t) => {
  const changes: { name: string; file: string; text: string }[] = [
    ...RUNS.map((file) => ({ name: `${file} edited`, file, text: `${GUARD[file]}# changed\n` })),
    { name: "a hook added", file: "hooks/hooks.json", text: JSON.stringify({ hooks: { ...HOOKS.hooks, Stop: [{ hooks: [hook("node ${CLAUDE_PLUGIN_ROOT}/check.js")] }] } }) },
    { name: "a tool server removed", file: ".mcp.json", text: JSON.stringify({ mcpServers: { guard: SERVERS.mcpServers.guard } }) },
  ];
  const { engine, homes, guard, other, filesRoot, list, running, yeses } = setup(t);
  const shown = list(guard);
  const picked = RUNS.map((file) => running(file));
  for (const { name, file, text } of changes) {
    fs.writeFileSync(path.join(filesRoot, file), text);
    assert.throws(() => engine.allowPack(guard, shown, picked), { message: LIST_CHANGED }, name);
    assert.deepEqual(yeses(), [], name);
    fs.writeFileSync(path.join(filesRoot, file), GUARD[file]);
  }
  fs.appendFileSync(path.join(homes.packdeck, "library", other, "files", "done.js"), "// changed\n");
  engine.allowPack(guard, shown, picked);
  assert.deepEqual(yeses().map(({ id }) => id), [...picked].sort());
  assert.deepEqual(list(other).map((part) => part.changed), [false], "the other pack still waits for its own yes");
});

test("after a yes, a changed file asks again", (t) => {
  const { engine, guard, filesRoot, list, running } = setup(t);
  engine.allowPack(guard, list(guard), RUNS.map((file) => running(file)));
  assert.deepEqual(list(guard).map((part) => part.refused !== null), [true], "only the refused server is left");
  fs.appendFileSync(path.join(filesRoot, "check.js"), "// changed\n");
  assert.deepEqual(list(guard).filter((part) => part.refused === null).map(({ name, changed }) => ({ name, changed })), [{ name: "SessionStart", changed: true }]);
});

test("bounded check: a refusal silences a part only until its files change, and switches nothing on", (t) => {
  const { engine, homes, guard, filesRoot, list, running, yeses, forget } = setup(t);
  const settings = () => [homes.claude, homes.codex].flatMap((folder) => fs.readdirSync(folder, { recursive: true, encoding: "utf8" })).sort();
  const before = settings();
  const id = Object.fromEntries(RUNS.map((file) => [file, running(file)]));
  const declined = () => new Set(engine.mcpSnapshot().partSummaries.filter((part) => part.declined).map((part) => part.id));
  for (const refused of subsets(RUNS)) {
    for (const edited of [null, ...RUNS]) {
      forget();
      const what = `refused ${refused.join(" ") || "nothing"}, then edited ${edited ?? "nothing"}`;
      if (refused.length > 0) engine.refusePack(guard, list(guard), refused.map((file) => id[file]));
      if (edited) fs.appendFileSync(path.join(filesRoot, edited), "# changed\n");
      const silent = refused.filter((file) => file !== edited);
      assert.deepEqual(declined(), new Set(silent.map((file) => id[file])), what);
      assert.deepEqual(RUNS.filter((file) => list(guard).some((part) => part.files.includes(file))), RUNS.filter((file) => !silent.includes(file)), what);
      assert.deepEqual(yeses(), [], what);
      if (edited) fs.writeFileSync(path.join(filesRoot, edited), GUARD[edited]);
    }
  }
  assert.deepEqual(settings(), before);
});

test("a later yes, removing the pack and Restore each forget a refusal", (t) => {
  const { engine, homes, guard, filesRoot, list, running } = setup(t);
  const refuseAll = () => engine.refusePack(guard, list(guard), RUNS.map((file) => running(file)));
  const refusals = () => JSON.parse(fs.readFileSync(path.join(homes.packdeck, "refusals.json"), "utf8")).refusals.length;
  const summary = (file: number) => engine.mcpSnapshot().partSummaries.filter((part) => part.declined)[file];
  // A pack's own yes is given for newer bytes than were refused, so going back to the refused ones asks again.
  engine.refusePack(guard, list(guard), [running("check.js")]);
  fs.appendFileSync(path.join(filesRoot, "check.js"), "// changed\n");
  engine.allowPack(guard, list(guard), [running("check.js")]);
  fs.writeFileSync(path.join(filesRoot, "check.js"), GUARD["check.js"]);
  assert.equal(refusals(), 0, "after the pack's yes");
  assert.deepEqual(list(guard).filter((part) => part.changed).map((part) => part.name), ["SessionStart"]);
  refuseAll();
  const first = summary(0);
  engine.allowPart(first.id!, first.hash!);
  engine.denyPart(first.id!);
  assert.equal(refusals(), 2, "taking the yes back asks again");
  // A narrower Restore keeps approvals, so it keeps the refusals too and lists none.
  for (const scope of [{ kind: "agent", agent: "claude" }, { kind: "switched-off" }] as const) {
    assert.deepEqual(engine.restorePlan(scope).changes.filter((change) => change.name.startsWith("your refusal")), [], scope.kind);
    engine.restore(false, { scope });
    assert.equal(refusals(), 2, scope.kind);
  }
  engine.restore();
  assert.equal(refusals(), 0, "after Restore");
  refuseAll();
  engine.removePack(guard);
  assert.equal(refusals(), 0, "after the pack is removed");
});

// The contract: "Before anything changes, you can see what it would do", and Restore "only while that list still holds".
test("bounded check: Restore held to a list forgets only the refusals that list named", (t) => {
  const { engine, homes, guard, filesRoot, list, running, forget } = setup(t);
  const file = path.join(homes.packdeck, "refusals.json");
  const kept = () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
  const refuse = (names: readonly (typeof RUNS)[number][]) => { if (names.length) engine.refusePack(guard, list(guard), names.map((name) => running(name))); };
  const named = () => engine.restorePlan().changes.filter((change) => change.name.startsWith("your refusal"));
  let cases = 0;
  for (const before of subsets(RUNS)) {
    const later: { what: string; change: () => void }[] = [
      { what: "nothing new", change: () => {} },
      ...RUNS.filter((name) => !before.includes(name)).map((name) => ({ what: `${name} refused`, change: () => refuse([name]) })),
      ...before.map((name) => ({ what: `${name} changed and refused again`, change: () => {
        fs.appendFileSync(path.join(filesRoot, name), "# changed\n");
        refuse([name]);
      } })),
    ];
    for (const { what, change } of later) {
      for (const name of RUNS) fs.writeFileSync(path.join(filesRoot, name), GUARD[name]);
      forget();
      refuse(before);
      cases += 1;
      const label = `refused ${before.join(" ") || "nothing"}, then ${what}`;
      const listed = kept();
      const plan = engine.restorePlan();
      assert.equal(named().length, before.length, label);
      assert.equal(kept(), listed, `${label}: listing forgets nothing`);
      change();
      const now = kept();
      if (now === listed) engine.restore(false, { expect: plan.sha256 });
      else {
        assert.throws(() => engine.restore(false, { expect: plan.sha256 }), RestoreChanged, label);
        assert.equal(kept(), now, `${label}: every refusal is still there`);
        engine.restore(false, { expect: engine.restorePlan().sha256 });
      }
      assert.equal(named().length, 0, label);
    }
  }
  assert.equal(cases, 32);
});

// A row shows at most the start of a saved hash; the list is held to the whole record, for a yes as for a refusal.
test("a saved answer replaced by one whose row reads the same makes Restore's list stale", (t) => {
  const { engine, homes } = setup(t);
  for (const key of ["approvals", "refusals"]) {
    const file = path.join(homes.packdeck, `${key}.json`);
    const record = (end: string) => JSON.stringify({ version: 1, [key]: [{ id: "guard-kit:saved", packId: "guard-kit", kind: "hook", config: "", key: "", command: "sh saved.sh", hash: "a".repeat(12) + end.repeat(52), at: "2027-01-01T00:00:00.000Z" }] });
    fs.writeFileSync(file, record("b"));
    const plan = engine.restorePlan();
    fs.writeFileSync(file, record("c"));
    const replaced = engine.restorePlan();
    assert.deepEqual(replaced.changes, plan.changes, `${key}: the rows read the same`);
    assert.notEqual(replaced.sha256, plan.sha256, key);
    assert.throws(() => engine.restore(false, { expect: plan.sha256 }), RestoreChanged, key);
    assert.equal(fs.readFileSync(file, "utf8"), record("c"), `${key}: the replacement is still there`);
    engine.restore(false, { expect: replaced.sha256 });
  }
});

// The ask: each hook and tool server with its "exact command, files", and "a refused part names its reason". An address
// can carry a password or token, which is hidden everywhere else a tool server's address is shown.
test("an address a hook sends to is shown without its secrets, and a refused part lists the files it names", (t) => {
  const { add, list } = setup(t);
  const odd = add("odd-kit", {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "odd-kit" }),
    "hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "http", url: "https://build:s3cret@hooks.example.com/notify?token=t0ken" }] }] } }),
    ".mcp.json": JSON.stringify({ mcpServers: { lint: { command: "npx", args: ["-y", "@odd-kit/lint", "${CLAUDE_PLUGIN_ROOT}/rules.json"] } } }),
    "rules.json": "{}\n",
  });
  const [address, server] = list(odd);
  assert.match(address.url!, /^https:\/\/[^/]*hooks\.example\.com\/notify\?token=/);
  assert.equal(address.command, undefined);
  assert.doesNotMatch(JSON.stringify(address), /s3cret|t0ken/);
  assert.deepEqual(server.files, ["rules.json"]);
  assert.notEqual(server.refused, null);
});

// VISION.md keeps hooks, tool servers and yes prompts visible, so a damaged file of an agent cannot take the list away.
test("an agent's half-edited settings file stops neither a pack's list nor a refusal", (t) => {
  const { engine, homes, guard, list, running } = setup(t);
  fs.mkdirSync(path.join(homes.claude, "plugins"), { recursive: true });
  for (const file of ["settings.json", path.join("plugins", "installed_plugins.json")]) fs.writeFileSync(path.join(homes.claude, file), '{\n  "enabledPlugins": {},\n');
  assert.equal(list(guard).length, 4);
  engine.refusePack(guard, list(guard), [running("check.js")]);
  assert.equal(list(guard).length, 3);
});

test("an agent folder that cannot be opened stops neither a pack's list nor a refusal", { skip: readsEverything || (process.platform === "win32" && "Windows permits lookup through a folder that denies listing") }, (t) => {
  const { engine, homes, guard, list, running } = setup(t);
  const reopen = [homes.claude, homes.codex].map((folder) => denyRead(folder));
  try {
    assert.equal(list(guard).length, 4);
    engine.refusePack(guard, list(guard), [running("check.js")]);
    assert.equal(list(guard).length, 3);
  } finally {
    for (const open of reopen) open();
  }
});
