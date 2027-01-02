import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import type { HookRecord } from "../src/types.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

const handler = (name: string) => ({ type: "command", command: `echo ${name}` });
const guard = { PreToolUse: [{ matcher: "run_command", hooks: [handler("guard"), handler("guard")] }] };

function fixture(t: TestContext) {
  const home = scratchFolder(t, "packdeck-antigravity-hooks-");
  const homes = defaultHomes(home);
  for (const folder of [homes.gemini, homes.codex, path.join(home, "bin")]) fs.mkdirSync(folder, { recursive: true });
  const own = path.join(homes.gemini, "hooks.json");
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [handler("codex-control")] }] } }));
  const engine = openEngine({ homes, home: homes.packdeck, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [path.resolve("src/bin.js"), "hooks", ...args], {
      cwd: home, env: fileOnlyEnv(home), encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  return { own, engine, cli };
}

// agy 1.6.5 validates a lifecycle entry even inside a disabled group, before it loads any hook in the file.
test("bounded check: a nested lifecycle handler makes every hook in Antigravity's personal file inactive", (t) => {
  const { own, engine } = fixture(t);
  let cases = 0;
  for (const event of ["Stop", "SessionStart", "PreInvocation", "PostInvocation"]) {
    for (const spelling of [event, event.toUpperCase()]) {
      for (const namedSeparately of [false, true]) {
        for (const enabled of [false, true]) {
          for (const nested of [false, true]) {
            const label = JSON.stringify({ spelling, namedSeparately, enabled, nested });
            const lifecycle = { [spelling]: [nested ? { hooks: [handler("lifecycle")] } : handler("lifecycle")] };
            const doc = namedSeparately
              ? { lifecycle: { ...lifecycle, enabled }, guard }
              : { hooks: { ...lifecycle, ...guard, ...(enabled ? {} : { enabled: false }) } };
            fs.writeFileSync(own, JSON.stringify(doc));
            const all = engine.hooks();
            const entries = all.filter((item) => item.sourceFile === own);
            assert.equal(entries.length, 3, label);
            const on = !nested && (enabled || namedSeparately);
            const guards = entries.filter((item) => item.command === "echo guard");
            assert.equal(guards.length, 2, label);
            for (const item of guards) {
              assert.equal(item.states[0].status === "on", on, label);
              assert.equal(item.duplicateStatus.status, on ? "active-duplicate" : "unique", label);
            }
            if (nested) assert.ok(entries.every(({ states }) => states.every((s) => s.status !== "on" && !s.canToggle)), label);
            assert.equal(all.find((item) => item.command === "echo codex-control")?.states[0].status, "on", label);
            cases++;
          }
        }
      }
    }
  }
  assert.equal(cases, 64);
});

test("the Hooks scan diagnoses known whole-file failures but leaves accepted formats alone", (t) => {
  const { own, engine } = fixture(t);
  const cases: Array<[string, RegExp | undefined]> = [
    [JSON.stringify({ guard, finish: { Stop: [{ ...handler("stop"), hooks: [handler("unused")] }] } }), undefined],
    [JSON.stringify({ guard, finish: { Stop: [{ type: "command", command: " " }] } }), undefined],
    [JSON.stringify({ guard, extra: { PreToolUse: [handler("ignored-flat-tool")] } }), undefined],
    [JSON.stringify({ guard, finish: { Stop: [{ type: "http", url: "https://example.invalid" }] } }), /Stop\[0\].*HTTP/],
    [JSON.stringify({ guard, finish: { Stop: [{ type: "command", command: 7 }] } }), /Stop\[0\].*command.*string/],
    [JSON.stringify({ guard, broken: { PreToolUse: [{ hooks: [{ type: "command" }] }] } }), /PreToolUse\[0\]\.hooks\[0\].*command/],
    [JSON.stringify({ guard, Stop: [handler("ungrouped")] }), /Stop.*named hook group/],
    [JSON.stringify({ guard, finish: { enabled: "no", Stop: [handler("stop")] } }), /finish.*enabled/],
    [`// comment\n${JSON.stringify({ guard })}`, /valid JSON/],
    [`${JSON.stringify({ guard }).slice(0, -1)},}`, /valid JSON/],
  ];
  for (const [text, expected] of cases) {
    fs.writeFileSync(own, text);
    const warnings: string[] = [];
    const rows = engine.hooks(undefined, undefined, ({ file, reason }) => {
      assert.equal(file, own);
      warnings.push(reason);
    });
    const guardRow = rows.find((item) => item.command === "echo guard");
    assert.ok(guardRow, text);
    assert.equal(warnings.length, expected ? 1 : 0, text);
    assert.equal(guardRow.states[0].status, expected ? "not-loaded" : "on", text);
    if (expected) assert.match(warnings[0], expected);
  }
});

test("a long rejection reason is reported once, not copied into each hook state", (t) => {
  const { own, engine } = fixture(t);
  const name = "group-" + "x".repeat(4096);
  fs.writeFileSync(own, JSON.stringify({ [name]: { Stop: [{}] }, guard }));
  const warnings: string[] = [];
  const rows = engine.hooks(undefined, undefined, ({ reason }) => warnings.push(reason));
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(name));
  const guards = rows.filter((item) => item.sourceFile === own);
  assert.equal(guards.length, 2);
  for (const row of guards) {
    const { status, detail } = row.states[0];
    assert.equal(status, "not-loaded");
    assert.match(detail ?? "", /Antigravity.*did not load/);
    assert.ok(detail && detail.length < 256, "a hook state should not repeat the file-level diagnosis");
  }
});

test("hooks names the rejected Antigravity file without breaking JSON output, and clears the warning after correction", (t) => {
  const { own, engine, cli } = fixture(t);
  const good = handler("stop");
  const rejectedText = JSON.stringify({ lifecycle: { Stop: [{ hooks: [good] }] }, guard });
  fs.writeFileSync(own, rejectedText);
  const bad = cli("--event", "PreToolUse");
  assert.ok(bad.stderr.includes(own), bad.stderr);
  assert.match(bad.stderr, /Antigravity.*(?:no|all).*hooks/i);
  assert.match(bad.stderr, /Stop\[0\].*command/i);
  assert.equal(bad.stderr.trim().split(/\r?\n/).length, 1);
  assert.doesNotMatch(bad.stdout, /\[antigravity:on\]/);

  const json = cli("--json");
  const rows: HookRecord[] = JSON.parse(json.stdout);
  const before = rows.filter((item) => item.sourceFile === own);
  assert.equal(before.length, 3);
  assert.ok(before.every(({ states }) => states[0].status === "not-loaded"));
  const guardRow = engine.hooks().find((item) => item.sourceFile === own && item.command === "echo guard");
  assert.ok(guardRow);
  assert.throws(() => engine.toggleHook(guardRow.id, false, "antigravity"), /Antigravity did not load/);
  assert.equal(fs.readFileSync(own, "utf8"), rejectedText);
  assert.equal(rows.find((item) => item.command === "echo codex-control")?.states[0].status, "on");
  assert.equal(json.stderr, bad.stderr);
  assert.equal(cli("--harness", "codex").stderr, "");
  assert.equal(cli("--source", "library").stderr, "");

  fs.writeFileSync(own, JSON.stringify({ lifecycle: { Stop: [good] }, ignored: { pre_invocation: [{ hooks: [handler("ignored")] }] }, guard }));
  const corrected = cli("--json");
  assert.equal(corrected.stderr, "");
  const after: HookRecord[] = JSON.parse(corrected.stdout);
  for (const { id, command } of before.filter((item) => item.command === "echo guard")) {
    assert.equal(after.find((item) => item.id === id && item.command === command)?.states[0].status, "on");
  }
  assert.equal(after.find((item) => item.command === "echo stop")?.states[0].status, "on");

  fs.writeFileSync(own, "{");
  const malformed = cli("--harness", "antigravity", "--json");
  assert.deepEqual(JSON.parse(malformed.stdout), []);
  assert.ok(malformed.stderr.includes(own), malformed.stderr);
  assert.match(malformed.stderr, /invalid JSON/i);
  fs.unlinkSync(own);
  assert.equal(cli("--harness", "antigravity").stderr, "");
});

test("dedupe --check ignores a rejected Antigravity hooks.json and reports duplicates again once fixed", (t) => {
  const { own } = fixture(t);
  const home = path.dirname(path.dirname(path.dirname(own)));
  const dedupe = (...args: string[]) => spawnSync(process.execPath, [path.resolve("src/bin.js"), "dedupe", ...args], {
    cwd: home, env: fileOnlyEnv(home), encoding: "utf8",
  });
  const good = handler("stop");

  fs.writeFileSync(own, JSON.stringify({ lifecycle: { Stop: [{ hooks: [good] }] }, guard }));
  const rejected = dedupe("--check");
  assert.ifError(rejected.error);
  assert.equal(rejected.status, 0, rejected.stdout + rejected.stderr);
  assert.match(rejected.stdout, /Active duplicates: 0/);
  const rejectedJson = dedupe("--check", "--json");
  assert.equal(rejectedJson.status, 0);
  const rejectedReport = JSON.parse(rejectedJson.stdout);
  assert.equal(rejectedReport.activeDuplicates.length, 0);
  assert.equal(rejectedReport.clean, true);

  fs.writeFileSync(own, JSON.stringify({ lifecycle: { Stop: [good] }, guard }));
  const accepted = dedupe("--check");
  assert.ifError(accepted.error);
  assert.equal(accepted.status, 1, accepted.stdout + accepted.stderr);
  assert.match(accepted.stdout, /Active duplicates: 1/);
  assert.match(accepted.stdout, /duplicate \[antigravity\/hook\]/);

  fs.writeFileSync(own, JSON.stringify({ lifecycle: { Stop: [good] }, guard: { PreToolUse: [{ matcher: "run_command", hooks: [handler("guard")] }] } }));
  const resolved = dedupe("--check");
  assert.ifError(resolved.error);
  assert.equal(resolved.status, 0, resolved.stdout + resolved.stderr);
  assert.match(resolved.stdout, /Active duplicates: 0/);
});
