// Intent: PACK-586, lesson 3 of PACK-575: with no window, a tray press switches only a profile confirmed before and
// unchanged; a new or changed one, including any with new or changed hooks or tool servers, still opens its preview.
// Every listed change is made to a real library and tried with every press, on the pressed profile and, for an
// exclusive switch, on the other profile it would turn off.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { packFilesRoot } from "../src/paths.ts";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

type World = { api: ReturnType<typeof createPanelRequests>; home: string; root: string; name: string; pack: string };

// What a person or another program can do to a profile after its preview was confirmed, and whether the tray may still
// switch it with no preview. Typed from the rule above, never read from the code.
const CHANGES: Record<string, { quiet: boolean; make: (world: World) => void | Promise<void> }> = {
  "nothing": { quiet: true, make: () => undefined },
  "a refresh of the library": { quiet: true, make: ({ api }) => void api["packdeck.scan"]() },
  "a profile it does not name was edited": { quiet: true, make: ({ api }) => { api["packdeck.profile.create"]({ name: "Bystander" }); api["packdeck.profile.add"]({ name: "Bystander", pack: "toolkit" }); } },
  "its skill was edited": { quiet: false, make: ({ home, pack }) => fs.appendFileSync(path.join(packFilesRoot(home, pack), "skills", "tdd", "SKILL.md"), "\nOne more line.\n") },
  "a file was added beside its skill": { quiet: false, make: ({ home, pack }) => fs.writeFileSync(path.join(packFilesRoot(home, pack), "skills", "tdd", "run.sh"), "echo hi\n") },
  "its pack gained a hook": { quiet: false, make: ({ home, pack }) => fs.cpSync(path.join(fixtures, "toolkit", "hooks"), path.join(packFilesRoot(home, pack), "hooks"), { recursive: true }) },
  "its pack gained a tool server": { quiet: false, make: ({ home, pack }) => fs.copyFileSync(path.join(fixtures, "toolkit", ".mcp.json"), path.join(packFilesRoot(home, pack), ".mcp.json")) },
  "a skill was added to it": { quiet: false, make: ({ api, name, pack }) => void api["packdeck.profile.add"]({ name, pack, skill: "grill-with-docs" }) },
  "a pack with hooks was added to it": { quiet: false, make: ({ api, name }) => void api["packdeck.profile.add"]({ name, pack: "toolkit" }) },
  "a pack with hooks was added to it and confirmed": { quiet: false, make: async (world) => { world.api["packdeck.profile.add"]({ name: world.name, pack: "toolkit" }); await confirm(world); } },
  "a skill whose own text declares a hook was added to it and confirmed": { quiet: false, make: async (world) => { world.api["packdeck.profile.add"]({ name: world.name, pack: "embedded", skill: "watch-tests" }); await confirm(world); } },
  "a skill it does not use declares a hook, and it was confirmed": { quiet: true, make: async (world) => { fs.copyFileSync(path.join(fixtures, "embedded", "skills", "watch-tests", "SKILL.md"), path.join(packFilesRoot(world.home, world.pack), "skills", "grill-with-docs", "SKILL.md")); await confirm(world); } },
  "its skill's own text gained a hook, and it was confirmed": { quiet: false, make: async (world) => { fs.copyFileSync(path.join(fixtures, "embedded", "skills", "watch-tests", "SKILL.md"), path.join(packFilesRoot(world.home, world.pack), "skills", "tdd", "SKILL.md")); await confirm(world); } },
  "a skill was added to it and confirmed": { quiet: true, make: async (world) => { world.api["packdeck.profile.add"]({ name: world.name, pack: world.pack, skill: "grill-with-docs" }); await confirm(world); } },
  "it was deleted and made again": { quiet: false, make: (world) => { const { api, name } = world; const on = isOn(world, name); api["packdeck.profile.switch"]({ name, enabled: false }); api["packdeck.profile.delete"]({ name }); make(world); api["packdeck.profile.switch"]({ name, enabled: on }); } },
  "its record is damaged": { quiet: false, make: ({ home }) => fs.writeFileSync(path.join(home, "profile-previews.json"), "{") },
  "single skill switching was turned on": { quiet: false, make: ({ api }) => void api["packdeck.setting"]({ enabled: true }) },
};

const PRESSES = [
  { press: "on", on: false, input: { enabled: true } },
  { press: "off", on: true, input: { enabled: false } },
  { press: "only this one", on: false, input: { exclusive: true } },
] as const;

function isOn({ api }: Pick<World, "api">, name: string): boolean {
  return api["packdeck.tray.state"]().profiles.find((profile) => profile.name === name)!.on;
}

function make({ api, name, pack }: Pick<World, "api" | "name" | "pack">): void {
  api["packdeck.profile.create"]({ name });
  api["packdeck.profile.add"]({ name, pack, skill: "tdd" });
}

// As the window does it: the check behind the preview gives the scope, and Confirm records that one.
async function confirm({ api, name }: Pick<World, "api" | "name">): Promise<void> {
  const checked = await api["packdeck.plugins.check"]({ set: { operations: [{ op: "switch", id: `profile:${name}`, enabled: !isOn({ api }, name) }] }, profile: name });
  assert.equal(checked.ok, true);
  api["packdeck.profile.previewed"]({ name, scope: (checked as { scope: string }).scope });
}

function files(...dirs: string[]): Record<string, string> {
  return Object.fromEntries(dirs.flatMap((dir) => fs.readdirSync(dir, { recursive: true }).map((file) => path.join(dir, String(file))).filter((file) => fs.lstatSync(file).isFile()).map((file) => [file, fs.readFileSync(file, "base64")])));
}

function library(t: test.TestContext): Pick<World, "api" | "home" | "root"> & { agents: string[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-previews-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "packdeck");
  const agents = Object.fromEntries(["claude", "codex", "gemini", "grok"].map((agent) => [agent, path.join(root, agent)]));
  for (const dir of Object.values(agents)) fs.mkdirSync(dir);
  const homes = { packdeck: home, ...agents, skillRoots: [] } as unknown as Parameters<typeof openEngine>[0]["homes"];
  const api = createPanelRequests(openEngine({ home, homes, allowRoots: [root], registerWithCli: false }));
  // Two copies of one pack, so a change to one profile's files leaves the other's alone.
  for (const pack of ["matt", "mattb"]) fs.cpSync(path.join(fixtures, "matt"), path.join(root, pack), { recursive: true });
  for (const source of [path.join(root, "matt"), path.join(root, "mattb"), path.join(fixtures, "toolkit"), path.join(fixtures, "embedded")]) api["packdeck.add"]({ source, folders: [] });
  return { api, home, root, agents: Object.values(agents) };
}

test("bounded check: with no window, a press switches a profile only when it was confirmed and nothing in it changed since, and otherwise writes nothing", async (t) => {
  for (const [what, { quiet, make: change }] of Object.entries(CHANGES)) {
    for (const { press, on, input } of PRESSES) {
      for (const changed of press === "only this one" ? ["Daily", "Other"] : ["Daily"]) {
        const which = `${what}, on ${changed}, press ${press}`;
        const { api, home, root, agents } = library(t);
        const worlds = [{ name: "Daily", pack: "matt" }, { name: "Other", pack: "mattb" }].map((world) => ({ api, home, root, ...world }));
        for (const world of worlds) {
          make(world);
          await confirm(world);
        }
        api["packdeck.profile.switch"]({ name: "Daily", enabled: on });
        if (press === "only this one") api["packdeck.profile.switch"]({ name: "Other", enabled: true });
        await change(worlds.find((world) => world.name === changed)!);

        const before = files(home, ...agents);
        const answer = api["packdeck.profile.switchPreviewed"]({ name: "Daily", ...input });
        assert.equal(answer.switched, quiet, which);
        if (quiet) {
          assert.equal(isOn({ api }, "Daily"), !on, which);
          assert.equal(isOn({ api }, "Other"), false, which);
        } else assert.deepEqual(files(home, ...agents), before, `${which}: a press that needs the preview wrote something`);
      }
    }
  }
});

// The window's Confirm records the scope its preview was shown with, so a file changed while the preview is open is
// not taken for confirmed.
test("a change made while the preview is open is not confirmed with it", async (t) => {
  const { api, home } = library(t);
  make({ api, name: "Daily", pack: "matt" });
  const shown = await api["packdeck.plugins.check"]({ set: { operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }, profile: "Daily" }) as { scope: string };
  fs.appendFileSync(path.join(packFilesRoot(home, "matt"), "skills", "tdd", "SKILL.md"), "\nOne more line.\n");
  api["packdeck.profile.previewed"]({ name: "Daily", scope: shown.scope });
  assert.deepEqual(api["packdeck.profile.switchPreviewed"]({ name: "Daily", enabled: true }), { switched: false });
});

test("a confirmed profile whose skill clashes with another profile's previews, unless the press turns that other one off", async (t) => {
  const { api } = library(t);
  for (const world of [{ api, name: "Daily", pack: "matt" }, { api, name: "Other", pack: "mattb" }]) {
    make(world);
    await confirm(world);
    api["packdeck.profile.switch"]({ name: world.name, enabled: true });
  }
  assert.deepEqual(api["packdeck.profile.switchPreviewed"]({ name: "Daily", enabled: false }), { switched: false });
  assert.equal(api["packdeck.profile.switchPreviewed"]({ name: "Daily", exclusive: true }).switched, true);
  assert.deepEqual(["Daily", "Other"].map((name) => isOn({ api }, name)), [true, false]);
});

test("a confirmed profile that uses an installed skill previews when that skill declares a hook or was edited", async (t) => {
  for (const [what, quiet] of [["nothing", true], ["edited", false], ["declares a hook, confirmed", false]] as const) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-previews-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const claude = path.join(root, "claude");
    const skill = path.join(claude, "skills", "watch-tests", "SKILL.md");
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, "---\nname: watch-tests\ndescription: Re-run the tests.\n---\n\nRe-run them.\n");
    const homes = { packdeck: path.join(root, "packdeck"), claude, codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [{ id: "claude", path: path.join(claude, "skills"), harnesses: ["claude"], configHarnesses: ["claude"] }] } as unknown as Parameters<typeof openEngine>[0]["homes"];
    const api = createPanelRequests(openEngine({ home: path.join(root, "packdeck"), homes, allowRoots: [root], registerWithCli: false }));
    api["packdeck.scan"]();
    api["packdeck.profile.create"]({ name: "Daily" });
    api["packdeck.profile.add"]({ name: "Daily", pack: "installed:claude", skill: "watch-tests" });
    if (what.startsWith("declares")) fs.copyFileSync(path.join(fixtures, "embedded", "skills", "watch-tests", "SKILL.md"), skill);
    await confirm({ api, name: "Daily" });
    if (what === "edited") fs.appendFileSync(skill, "One more line.\n");
    assert.equal(api["packdeck.profile.switchPreviewed"]({ name: "Daily", enabled: true }).switched, quiet, what);
  }
});
