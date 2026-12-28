import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import type { Homes } from "../src/types.ts";
import { agentFiles } from "./agent-folders.ts";
import { linearSpec, linearUrl, translationSettings } from "./mcp-translate-fixture.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Intent, from the report that Restore left an empty config.toml behind and took a file's last newline, and README,
// Translate one MCP server for several agents: "Restore puts back the original settings bytes if nothing else changed,
// keeps your other edits, and names any translated entry it cannot match to its journal."

const trackerSpec = Buffer.from(JSON.stringify({ name: "tracker", transport: "http", url: "https://mcp.example.com/tracker", bearerTokenEnvVar: "TEAM_MCP_TOKEN" }) + "\n");

function library(root: string, homes: Homes) {
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  for (const [profile, pack, skill] of [["Daily", "team", "sprint-notes"], ["Release", "bugs", "triage"]]) {
    fs.mkdirSync(path.join(root, pack, "skills", skill), { recursive: true });
    fs.writeFileSync(path.join(root, pack, "skills", skill, "SKILL.md"), `---\nname: ${skill}\ndescription: Notes for the ${pack}\n---\n\nRead the project's instructions first.\n`);
    engine.createProfile(profile);
    engine.addToProfile(profile, engine.add(path.join(root, pack)).id);
  }
  const files = { codex: path.join(homes.codex, "config.toml"), grok: path.join(homes.grok, "config.toml") };
  const translate = (spec: Buffer) => engine.applyMcpTranslation(spec, engine.previewMcpTranslation(spec).sha256);
  const set = (file: string, text: string | null) => (text === null ? fs.rmSync(file, { force: true }) : fs.writeFileSync(file, text));
  const text = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
  // Every line but the ones that name an agent to start again.
  const restore = () => engine.restore().filter((line) => !line.endsWith(": start a new session"));
  return { root, homes, files, engine, translate, set, text, restore };
}
type Library = ReturnType<typeof library>;

const scratch = (t: TestContext) => fs.realpathSync.native(scratchFolder(t, "packdeck-translate-orders-"));

// Codex and the Grok Build terminal alone: their config.toml is the only settings file that both a profile switch and a
// translation write.
function codexAndGrok(t: TestContext): Library {
  const root = scratch(t);
  const homes = defaultHomes(root);
  for (const folder of [homes.codex, homes.grok]) fs.mkdirSync(path.join(folder, "skills"), { recursive: true });
  return library(root, homes);
}

// The last line is also the last line of the translated tracker entry.
const docs = '[mcp_servers.docs]\nurl = "https://mcp.example.com/docs"\nbearer_token_env_var = "TEAM_MCP_TOKEN"';
const starts: Array<[string, string | null]> = [
  ["no file", null], ["a last line ending", `${docs}\n`], ["an empty file", ""], ["no last line ending", docs],
  ["only a line ending", "\n"], ["Windows line endings", '# Work profile\r\nmodel = "gpt-5.4"\r\n'],
  ["blank lines at the end", `${docs}\n\n\n`], ["Windows line endings and none at the end", '# Work profile\r\nmodel = "gpt-5.4"'],
];

// Every order of one or two profile switches and one or two translations. Swapping the names of the two profiles, or of
// the two servers, gives no new order.
type Step = "switch" | "translate";
const orders: Step[][] = [];
const extend = (order: Step[]) => {
  if (new Set(order).size === 2) orders.push(order);
  for (const step of ["switch", "translate"] as const) if (order.filter((done) => done === step).length < 2) extend([...order, step]);
};
extend([]);

for (let at = 0; at < starts.length; at += 2) {
  const [[codexLabel, codex], [grokLabel, grok]] = [starts[at], starts[at + 1]];
  test(`bounded Restore: every order of up to two profile switches and two translations, with ${codexLabel} for one agent and ${grokLabel} for the other`, (t) => {
    const shelf = codexAndGrok(t);
    for (const [index, order] of orders.entries()) {
      // The two starting files change places with each order, so an earlier round's bytes are never this round's.
      const [first, second] = index % 2 === 0 ? [codex, grok] : [grok, codex];
      shelf.set(shelf.files.codex, first);
      shelf.set(shelf.files.grok, second);
      const before = agentFiles(shelf.root);
      const where = `${order.join(", ")}, then Restore`;
      const profiles = ["Daily", "Release"];
      const specs = [trackerSpec, linearSpec];
      for (const step of order) step === "switch" ? shelf.engine.on(profiles.shift()!) : shelf.translate(specs.shift()!);
      for (const file of Object.values(shelf.files)) assert.ok(shelf.text(file)!.includes("[mcp_servers.tracker]"), `${where}: the server was in ${file}`);
      assert.deepEqual(shelf.restore(), [], where);
      assert.deepEqual(agentFiles(shelf.root), before, where);
    }
  });
}

test("with a profile on, Restore after a translation gives every agent's file its earlier bytes and removes the one Packdeck created", (t) => {
  const root = scratch(t);
  const { homes, files } = translationSettings(root);
  fs.unlinkSync(files.grok);
  const shelf = library(root, homes);
  const before = agentFiles(root);
  shelf.engine.on("Daily");
  assert.equal(shelf.translate(linearSpec).writes.length, Object.keys(files).length);
  for (const file of Object.values(files)) assert.ok(shelf.text(file)!.includes(linearUrl), file);
  assert.deepEqual(shelf.restore(), []);
  assert.deepEqual(agentFiles(root), before);
});

test("Restore gives back the earlier bytes wherever a server is switched off among a switch and a translation", (t) => {
  const shelf = codexAndGrok(t);
  const { engine, files } = shelf;
  const steps = {
    on: () => engine.on("Daily"),
    translate: () => shelf.translate(linearSpec),
    docsOff: () => ["codex", "grok"].forEach((agent) => engine.toggleMcpServer(`${agent}:mcp:docs`, false)),
    linearOff: () => ["codex", "grok"].forEach((agent) => engine.toggleMcpServer(`${agent}:mcp:linear`, false)),
  };
  const rounds: Array<[string, string, Array<keyof typeof steps>]> = [
    [docs, `${docs}\n\n\n`, ["docsOff", "on", "translate"]],
    [`${docs}\n`, `${docs}\nenabled = true`, ["docsOff", "on", "translate"]],
    [`${docs}\nenabled = true`, docs, ["on", "docsOff", "translate"]],
    [docs, `${docs}\n\n\n`, ["on", "translate", "docsOff"]],
    [`${docs}\n`, docs, ["on", "translate", "linearOff"]],
  ];
  for (const [codex, grok, order] of rounds) {
    shelf.set(files.codex, codex);
    shelf.set(files.grok, grok);
    for (const step of order) steps[step]();
    for (const file of Object.values(files)) assert.match(shelf.text(file)!, /enabled = false/, order.join(", "));
    assert.deepEqual(shelf.restore(), [], order.join(", "));
    assert.deepEqual([shelf.text(files.codex), shelf.text(files.grok)], [codex, grok], order.join(", "));
  }
});

test("Restore keeps a person's own setting and names a translated entry they changed, and removes the created file once the entry is back", (t) => {
  const shelf = codexAndGrok(t);
  shelf.set(shelf.files.codex, docs);
  shelf.set(shelf.files.grok, null);
  shelf.engine.on("Daily");
  shelf.translate(linearSpec);
  const own = 'model = "gpt-5.4"\n';
  shelf.set(shelf.files.codex, own + shelf.text(shelf.files.codex));
  shelf.set(shelf.files.grok, shelf.text(shelf.files.grok)!.replace(linearUrl, `${linearUrl}?workspace=engineering`));
  const [named, ...others] = shelf.restore();
  assert.ok(named.includes("linear") && named.includes(shelf.files.grok), named);
  assert.deepEqual(others, []);
  assert.equal(shelf.text(shelf.files.codex), `${own}${docs}`);
  assert.equal(shelf.text(shelf.files.grok), `[mcp_servers.linear]\nurl = "${linearUrl}?workspace=engineering"\n`);
  shelf.set(shelf.files.grok, `[mcp_servers.linear]\nurl = "${linearUrl}"\n`);
  assert.deepEqual(shelf.restore(), []);
  assert.equal(shelf.text(shelf.files.grok), null);
  assert.equal(shelf.text(shelf.files.codex), `${own}${docs}`);
});

test("Restore leaves the last line ending of a skill entry a person added while a profile was on", (t) => {
  const shelf = codexAndGrok(t);
  const { codex } = shelf.files;
  const skillOff = (name: string) => `[[skills.config]]\npath = "/skills/${name}/SKILL.md"\nenabled = false`;
  shelf.set(codex, skillOff("triage"));
  shelf.engine.on("Daily");
  shelf.set(codex, `${shelf.text(codex)}\n${skillOff("deploy")}\n`);
  assert.deepEqual(shelf.restore(), []);
  assert.equal(shelf.text(codex), `${skillOff("triage")}\n${skillOff("deploy")}\n`);
});

test("Restore does not give a person's line in a file Packdeck created the ending from an earlier round's backup", (t) => {
  const shelf = codexAndGrok(t);
  const { codex } = shelf.files;
  const own = 'model = "gpt-5.4"\n';
  shelf.set(codex, `${own}\n\n`);
  shelf.engine.on("Daily");
  assert.deepEqual(shelf.restore(), []);
  assert.equal(shelf.text(codex), `${own}\n\n`);
  shelf.set(codex, null);
  shelf.engine.on("Daily");
  shelf.set(codex, own + shelf.text(codex));
  shelf.engine.on("Release");
  assert.deepEqual(shelf.restore(), []);
  assert.equal(shelf.text(codex), own);
});

test("Restore keeps a settings file that a person's switched-off hook or tool server goes back into", (t) => {
  const root = scratch(t);
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude, { recursive: true });
  const shelf = library(root, homes);
  const settings = path.join(homes.claude, "settings.json");
  const oneLine = '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"}]}]}}';
  shelf.set(settings, oneLine);
  shelf.engine.toggleHook(shelf.engine.hooks().find((hook) => hook.command === "say done")!.id, false);
  shelf.engine.on("Daily");
  assert.deepEqual(shelf.restore(), []);
  assert.equal(shelf.text(settings), oneLine);

  // Both a settings file Packdeck created and one that started empty or whitespace-only stay a valid JSON object so a
  // switched-off tool server goes back even when mcpServers was dropped.
  const docsServer = { mcpServers: { docs: { command: "docs-server" } } };
  for (const initial of [null, "", "  \n"] as const) {
    shelf.set(settings, initial);
    shelf.engine.on("Daily");
    shelf.set(settings, JSON.stringify({ ...JSON.parse(shelf.text(settings)!), ...docsServer }));
    shelf.engine.toggleMcpServer("claude-settings:mcp:docs", false);
    const { mcpServers, ...rest } = JSON.parse(shelf.text(settings)!);
    assert.deepEqual(mcpServers, {});
    shelf.set(settings, JSON.stringify(rest));
    assert.deepEqual(shelf.restore(), []);
    assert.deepEqual(JSON.parse(shelf.text(settings)!), docsServer);
  }

  // If the switched-off tool server still cannot go back (for example, an older stash without definitionHash),
  // Restore names it and keeps the Packdeck-created file until it returns.
  shelf.set(settings, null);
  shelf.engine.on("Daily");
  shelf.set(settings, JSON.stringify({ ...JSON.parse(shelf.text(settings)!), ...docsServer }));
  shelf.engine.toggleMcpServer("claude-settings:mcp:docs", false);
  const { mcpServers: dropped, ...withoutServers } = JSON.parse(shelf.text(settings)!);
  assert.deepEqual(dropped, {});
  shelf.set(settings, JSON.stringify(withoutServers));
  const stashPath = path.join(homes.packdeck, "disabled-mcp.json");
  const validStash = fs.readFileSync(stashPath, "utf8");
  const withoutHash = JSON.parse(validStash) as { version: number; entries: Array<{ serverSnapshot: { definitionHash?: string } }> };
  delete withoutHash.entries[0].serverSnapshot.definitionHash;
  fs.writeFileSync(stashPath, JSON.stringify(withoutHash, null, 2) + "\n");
  const [named, ...others] = shelf.restore();
  assert.ok(named.includes("docs") && named.includes(settings), named);
  assert.deepEqual(others, []);
  assert.deepEqual(JSON.parse(shelf.text(settings)!), {});
  fs.writeFileSync(stashPath, validStash);
  assert.deepEqual(shelf.restore(), []);
  assert.deepEqual(JSON.parse(shelf.text(settings)!), docsServer);
});

// Versions up to 0.4.0 kept only the first backup of a file, with no digest or line endings of its own for each round.
test("a profile switched on by an earlier version, then a translation: Restore gives back the bytes in the backup", (t) => {
  const shelf = codexAndGrok(t);
  for (const file of Object.values(shelf.files)) shelf.set(file, docs);
  shelf.engine.on("Daily");
  const record = path.join(shelf.homes.packdeck, "state.json");
  const state = JSON.parse(fs.readFileSync(record, "utf8"));
  for (const book of Object.values(state.files) as Array<{ original?: unknown }>) delete book.original;
  fs.writeFileSync(record, JSON.stringify(state));
  shelf.translate(linearSpec);
  assert.deepEqual(shelf.restore(), []);
  for (const file of Object.values(shelf.files)) assert.equal(shelf.text(file), docs);
});
