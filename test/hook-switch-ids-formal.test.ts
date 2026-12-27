// Intent: hooks off --harness codex moved a Codex hook out of its settings before refusing a Claude Code one, so an error
// could leave a safety hook off. As for subagents and skills, a refused list must name each reason and switch none.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { loadApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { commandHome } from "./command-home.ts";

const json = (doc: unknown) => `${JSON.stringify(doc, null, 2)}\n`;
const command = (name: string) => ({ type: "command", command: `echo ${name}` });
const missing = "claude:settings.json:Stop:00000000";

// One hook of each kind a switch treats in its own way, by the word its command echoes or its file's name.
function setup(t: TestContext) {
  const home = commandHome(t, "packdeck-hook-ids-");
  const { write, skill } = home;
  process.env.PACKDECK_GROK_SYSTEM_DIR = path.join(home.home, "etc-grok");
  process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`;
  write(".claude/settings.json", json({ model: "opus", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [command("guard"), command("log")] }] } }));
  write(".codex/hooks.json", json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [command("codex")] }] } }));
  write(".codex/hooks/check.sh", "#!/bin/sh\necho check\n");
  write(".kimi/config.toml", '[[hooks]]\nevent = "PreToolUse"\ncommand = "echo kimi"\n');
  write(".grok/hooks/lint.json", json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [command("lint")] }] } }));
  write(".gemini/config/hooks.json", json({ style: { PreToolUse: [{ matcher: "*", hooks: [command("style")] }] } }));
  write(".pi/agent/extensions/notify.ts", "export default function () {}\n");
  write(".cursor/hooks.json", '{\n  // By hand\n  "hooks": { "stop": [{ "command": "echo commented" }] }\n}\n');
  write("etc-grok/requirements.toml", '[[hooks.PreToolUse]]\nmatcher = "Bash"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo policy"\n');
  skill("guard-pack/skills/review");
  write("guard-pack/.claude-plugin/plugin.json", JSON.stringify({ name: "guard-pack", version: "1.0.0" }));
  write("guard-pack/hooks/check.mjs", "process.exit(0);\n");
  write("guard-pack/hooks/hooks.json", json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/check.mjs" }] }] } }));

  const homes = homesFromEnv(process.env, home.home);
  const before: { write?: (file: string) => void } = {};
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home.home], registerWithCli: false, beforeWrite: (file) => before.write?.(file) });
  engine.add(path.join(home.home, "guard-pack"), []);
  const ids = Object.fromEntries(engine.hooks().map((hook) => [
    hook.sourceKind === "library" ? "pack" : /^echo (\w+)$/.exec(hook.command ?? "")?.[1] ?? path.parse(hook.sourceFile).name, hook.id,
  ])) as Record<"guard" | "log" | "codex" | "check" | "kimi" | "lint" | "style" | "notify" | "commented" | "policy" | "pack", string>;
  const allow = () => engine.allowPart(ids.pack, engine.hooks().find((hook) => hook.id === ids.pack)!.approvalHash!);
  const status = () => new Map(engine.hooks().map((hook) => [hook.id, hook.approvalStatus ?? hook.states[0].status]));
  // Everything outside Packdeck's own folder.
  const settings = () => home.files().filter(([file]) => !file!.startsWith(".packdeck"));
  return { ...home, homes, engine, ids, allow, status, settings, before };
}

test("every refused pair of hook ids names all the reasons and leaves every file alone in either order", async (t) => {
  const { packdeck, files, ids, allow } = setup(t);
  const { commented, policy, pack, ...own } = ids;
  allow();
  let refusals = 0;
  for (const action of ["off", "on"]) {
    if (action === "on") assert.equal((await packdeck("hooks", "off", ...Object.values(own), pack)).status, 0);
    const before = files();
    for (const flags of [[], ["--harness", "codex"]]) {
      const why = new Map([[missing, "no hook found with id"], [policy, "Enforced by system requirements.toml"]]);
      if (action === "off") why.set(commented, "comments");
      else why.set(pack, "packdeck parts allow");
      if (flags.length) {
        for (const id of [...Object.values(own), commented, policy]) if (id !== own.codex && id !== own.check) why.set(id, "is not loaded by codex");
        why.set(pack, "one yes for every agent");
      }
      const all = [...Object.values(own), commented, policy, pack, missing];
      for (const first of all) for (const second of all) {
        const refused = [...new Set([first, second])].filter((id) => why.has(id));
        if (!refused.length) continue;
        refusals += 1;
        const args = ["hooks", action, first, second, ...flags];
        const { status, stderr, stdout } = await packdeck(...args);
        const context = `${args.join(" ")}: ${stderr}`;
        assert.deepEqual(files(), before, context);
        assert.equal(status, 1, context);
        assert.equal(stdout, "", context);
        assert.match(stderr, /; nothing was switched$/, context);
        for (const id of refused) assert.ok(stderr.split("; ").some((line) => line.includes(id)) && stderr.includes(why.get(id)!), context);
        for (const id of all.filter((item) => !refused.includes(item))) assert.ok(!stderr.includes(id), context);
      }
    }
  }
  assert.ok(refusals > 300, String(refusals));
});

test("hooks of every kind switch together, and an id already as asked does not stop the others", async (t) => {
  const { packdeck, ids, allow, status, settings, homes } = setup(t);
  const { commented, policy, pack, ...own } = ids;
  allow();
  const [start, files] = [status(), settings()];
  const switchOk = async (...args: string[]) => {
    const result = await packdeck("hooks", ...args);
    assert.equal(result.status, 0, result.stderr);
  };
  await switchOk("off", ids.log, ids.check);
  await switchOk("off", ...Object.values(own), pack, ids.guard);
  const off = status();
  for (const id of Object.values(own)) assert.ok(["stashed", "quarantined", "off-packdeck"].includes(off.get(id)!), `${id} ${off.get(id)}`);
  assert.deepEqual([off.get(pack), off.get(commented), off.get(policy)], ["needs-yes", "on", "enforced"]);
  assert.deepEqual(loadApprovals(homes.packdeck), []);
  allow();
  await switchOk("on", commented, pack, ...Object.values(own));
  assert.deepEqual(status(), start);
  const now = new Map(settings().map(([file, text]) => [file, text]));
  for (const [file, text] of files) assert.equal(now.get(file), text, file!);
});

// Every set of the five hooks in one file, in two orders of the ids: the hooks named leave it, the others stay as they
// were, and the file comes back byte for byte.
test("any hooks of one settings file leave it and come back without touching their neighbors", (t) => {
  const { write, home } = commandHome(t, "packdeck-hook-sets-");
  const homes = homesFromEnv(process.env, home);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  const claude = [["PreToolUse", "Bash", ["a", "b"]], ["PreToolUse", "Edit", ["c"]], ["PreToolUse", "Bash", ["d"]], ["Stop", "", ["a"]]] as const;
  const doc = (keep: (index: number) => boolean) => {
    let index = 0;
    const hooks: Record<string, unknown[]> = {};
    for (const [event, matcher, names] of claude) {
      const left = names.filter(() => keep(index++));
      if (left.length) (hooks[event] ??= []).push({ matcher, hooks: left.map(command) });
    }
    return json({ theme: "dark", ...(Object.keys(hooks).length ? { hooks } : {}) });
  };
  const kimi = ["a", "a", "b", "c", "d"].map((name, index) => `[[hooks]]\nevent = "${index === 4 ? "Stop" : "PreToolUse"}"\ncommand = "echo ${name}"\n`);
  const files = {
    ".claude/settings.json": { whole: doc(() => true), without: (gone: Set<number>) => doc((index) => !gone.has(index)) },
    ".kimi/config.toml": { whole: ['model = "k2"\n', ...kimi].join("\n"), without: (gone: Set<number>) => ['model = "k2"\n', ...kimi.filter((_, index) => !gone.has(index))].join("\n") },
  };
  for (const [file, { whole, without }] of Object.entries(files)) {
    write(file, whole);
    const read = () => fs.readFileSync(path.join(home, file), "utf8");
    const ids = engine.hooks().filter((hook) => path.join(home, file) === hook.sourceFile).map((hook) => hook.id);
    assert.equal(ids.length, 5);
    for (let set = 1; set < 32; set += 1) {
      const gone = new Set([0, 1, 2, 3, 4].filter((index) => set & (1 << index)));
      const named = [...gone].map((index) => ids[index]);
      for (const order of [named, named.toReversed()]) {
        engine.switchNamedHooks(order, false);
        // Taking out the last hook of a TOML file can leave the empty line that was before it.
        assert.equal(read().trimEnd(), without(gone).trimEnd(), `${file} without ${order}`);
        engine.switchNamedHooks(named, true);
        assert.equal(read(), whole, `${file} with ${order} back`);
      }
    }
  }
});

// VISION.md: a hand edit wins even after a switch starts, and a switch that fails part way is undone. Change each settings
// file in turn just before its write, so the writer itself refuses, after whatever was moved or written before it.
test("a hand edit before any write survives, and every hook and yes is put back in either direction", (t) => {
  const { homes, engine, ids, allow, status, settings, before } = setup(t);
  const { commented, policy, ...named } = ids;
  const write = (enabled: boolean) => engine.switchNamedHooks(Object.values(named), enabled);
  allow();
  for (const enabled of [false, true]) {
    const [start, untouched, yeses, records] = [status(), settings(), loadApprovals(homes.packdeck), engine.hooks()];
    const edited: string[] = [];
    for (let turn = 1; ; turn += 1) {
      let left = turn;
      let edit: string | undefined;
      let held: string | null = null;
      before.write = (file) => {
        if (--left !== 0) return;
        edit = file;
        held = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
        fs.appendFileSync(file, "\n");
      };
      let message = "";
      try { write(enabled); } catch (error) { message = (error as Error).message; }
      before.write = undefined;
      if (!edit) {
        assert.equal(message, "");
        break;
      }
      const context = `${enabled ? "on" : "off"}, ${edit}: ${message}`;
      assert.match(message, /changed while Packdeck was reading it/, context);
      assert.doesNotMatch(message, /could not be put back/, context);
      assert.ok(records.some(({ id }) => message.startsWith(id)), context);
      assert.equal(fs.readFileSync(edit, "utf8"), `${held ?? ""}\n`, context);
      if (held === null) fs.rmSync(edit);
      else fs.writeFileSync(edit, held);
      assert.deepEqual([status(), settings(), loadApprovals(homes.packdeck)], [start, untouched, yeses], context);
      edited.push(path.basename(edit));
    }
    assert.deepEqual(edited.sort(), ["config.toml", "disabled-hooks", "hooks.json", "hooks.json", "settings.json", "settings.json"]);
    if (!enabled) allow();
  }
});

// VISION.md: failures are named, never guessed. The list shows a hook as on when the file that would switch it off cannot
// be read, which does not tell that it is on.
test("a hook is not taken as on while the file that would switch it off cannot be read or still does", async (t) => {
  const { home, packdeck, files, ids, write } = setup(t);
  assert.equal((await packdeck("hooks", "off", ids.codex, ids.check)).status, 0);
  const cases: Array<[string, string, () => void]> = [
    [ids.lint, ".grok/disabled-hooks", () => fs.mkdirSync(path.join(home, ".grok/disabled-hooks"))],
    [ids.lint, ".grok/disabled-hooks", () => write(".grok/disabled-hooks", `global/lint\n${ids.lint.slice("grok:".length)}\n`)],
    [ids.notify, ".pi/agent/settings.json", () => write(".pi/agent/settings.json", '{ "extensions": ["-extensions/notify.ts"')],
  ];
  for (const [id, file, block] of cases) {
    block();
    const before = files();
    const { status, stderr } = await packdeck("hooks", "on", ids.codex, id, ids.check);
    assert.deepEqual(files(), before, stderr);
    assert.equal(status, 1, stderr);
    assert.ok(stderr.startsWith(`${id} cannot be switched: `) && stderr.endsWith("; nothing was switched"), stderr);
    fs.rmSync(path.join(home, file), { recursive: true });
  }
  assert.equal((await packdeck("hooks", "on", ids.codex, ids.lint, ids.notify, ids.check)).status, 0);
});

// README.md: an id already as asked does not stop the others, also where Packdeck could not have switched it itself.
test("a hook switched off by hand where Packdeck cannot switch it counts as off, and is named with the reason when asked on", async (t) => {
  const { engine, packdeck, files, ids, status, write } = setup(t);
  write(".grok/hooks/format.json", json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [command("format")] }] } }));
  write(".grok/disabled-hooks", "global/format\n");
  write(".gemini/config/hooks.json", `// By hand\n${json({ style: { enabled: false, PreToolUse: [{ matcher: "*", hooks: [command("style")] }] } })}`);
  write(".kimi/config.toml", '[[hooks.PreToolUse]]\nhooks = [{ command = "echo left" }, { command = "echo right" }]\n');
  const id = (word: string) => engine.hooks().find((hook) => hook.command === `echo ${word}`)!.id;
  const byHand = [id("format"), id("style")];
  for (const item of byHand) assert.equal(status().get(item), "off-external", item);

  assert.equal((await packdeck("hooks", "off", byHand[0], ids.codex, byHand[1])).status, 0);
  assert.equal(status().get(ids.codex), "stashed");
  const reasons: Array<[string, string[], Array<[string, string]>]> = [
    ["on", [byHand[0], ids.codex, byHand[1]], [[byHand[0], "file-level entry global/format"], [byHand[1], "comments"]]],
    ["off", [ids.guard, id("left")], [[id("left"), "several hooks in one inline TOML array"]]],
  ];
  for (const [action, named, why] of reasons) {
    const before = files();
    const { status: exit, stderr } = await packdeck("hooks", action, ...named);
    assert.deepEqual(files(), before, stderr);
    assert.equal(exit, 1, stderr);
    const lines = stderr.split(/; (?=\S+ cannot be switched: |nothing was switched$)/);
    assert.equal(lines.length, why.length + 1, stderr);
    for (const [index, [item, reason]] of why.entries()) assert.ok(lines[index].startsWith(`${item} cannot be switched: `) && lines[index].includes(reason), stderr);
  }
});

test("every file that cannot be written is found before the first write, in either direction", async (t) => {
  const { home, packdeck, files, ids, write } = setup(t);
  const { commented, policy, pack, ...own } = ids;
  // A second hard link stops the writer on every platform, since replacing the file would part the two.
  const linked = { [ids.kimi]: ".kimi/config.toml", [ids.lint]: ".grok/disabled-hooks", [ids.style]: ".gemini/config/hooks.json", [ids.notify]: ".pi/agent/settings.json" };
  write(".grok/disabled-hooks", "# Mine\n");
  write(".pi/agent/settings.json", "{}\n");
  for (const action of ["off", "on"]) {
    if (action === "on") {
      assert.equal((await packdeck("hooks", "off", ...Object.values(own))).status, 0);
      write(".codex/hooks/check.sh", "#!/bin/sh\necho mine\n");
    }
    const why = new Map(Object.keys(linked).map((id) => [id, "has another hard link"]));
    if (action === "on") why.set(ids.check, "already exists");
    const links = Object.values(linked).map((file) => [path.join(home, file), path.join(home, file.replaceAll("/", "-"))]);
    for (const [file, link] of links) fs.linkSync(file, link);
    const before = files();
    const { status, stderr } = await packdeck("hooks", action, ...Object.values(own));
    assert.deepEqual(files(), before, stderr);
    assert.equal(status, 1, stderr);
    const reasons = stderr.split("; ");
    assert.equal(reasons.pop(), "nothing was switched", stderr);
    for (const [id, reason] of why) assert.ok(reasons.some((line) => line.startsWith(`${id} cannot be switched: `) && line.includes(reason)), `${id}: ${stderr}`);
    assert.equal(reasons.length, why.size, stderr);
    for (const [, link] of links) fs.rmSync(link);
  }
});

test("one entry listed under two ids is refused, since taking it out twice would take its neighbor", async (t) => {
  const { home, engine, packdeck, files, write } = setup(t);
  write(".codex/hooks.json", json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [command("codex"), command("codex")] }] } }));
  fs.rmSync(path.join(home, ".cursor"), { recursive: true });
  fs.symlinkSync(path.join(home, ".codex"), path.join(home, ".cursor"), "junction");
  const found = engine.hooks().filter((hook) => hook.command === "echo codex").map((hook) => hook.id);
  assert.equal(found.length, 4);
  const before = files();
  const { status, stderr } = await packdeck("hooks", "off", found[0], found[2]);
  assert.deepEqual(files(), before);
  assert.equal(status, 1);
  assert.ok(stderr.includes(found[0]) && stderr.includes(found[2]) && stderr.includes("same entry"), stderr);
});
