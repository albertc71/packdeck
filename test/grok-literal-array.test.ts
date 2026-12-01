import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";

const fixture = fs.readFileSync(new URL("fixtures/settings/grok-config.toml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const packFixture = fileURLToPath(new URL("fixtures/pstack", import.meta.url));
const profile = "Daily Mix";

function withGrokConfig(t: TestContext, original: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-literal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(packFixture);
  engine.createProfile(profile);
  engine.addToProfile(profile, pack.id, "tdd");
  fs.mkdirSync(homes.grok, { recursive: true });
  const config = path.join(homes.grok, "config.toml");
  fs.writeFileSync(config, original);
  return { engine, homes, read: () => fs.readFileSync(config, "utf8") };
}

test("Grok apply and restore keep literal plugin paths intact (SCR-119)", (t) => {
  const paths = "'/home/me/plugins', 'C:\\Tools\\plugins] local\\'";
  const original = `${fixture}\n[plugins]\npaths = [${paths}]\n`;
  const { engine, homes, read } = withGrokConfig(t, original);
  const generated = JSON.stringify(path.join(homes.packdeck, "generated", "marketplace", "plugins"));

  engine.on(profile);
  assert.equal(read().split("\n").find((line) => line.startsWith("paths = ")), `paths = [${paths}, ${generated}]`);

  engine.restore();
  assert.equal(read(), original);
});

test("Grok restore returns a previously literal profile plugin after a switch removes it (SCR-119)", (t) => {
  const neighbor = `'workspace "preview"'`;
  const original = `${fixture}\n[plugins]\nenabled = [${neighbor}, 'pd-daily-mix']\n`;
  const { engine, read } = withGrokConfig(t, original);

  engine.on(profile);
  assert.equal(read().split("\n").find((line) => line.startsWith("enabled = ")), `enabled = [${neighbor}, 'pd-daily-mix']`);

  engine.off(profile);
  const off = read().split("\n");
  assert.equal(off.find((line) => line.startsWith("enabled = ")), `enabled = [${neighbor}]`);
  assert.equal(off.find((line) => line.startsWith("disabled = ")), 'disabled = ["pd-daily-mix"]');

  engine.restore();
  assert.equal(read(), original);
});

test("Grok re-adds a removed plugin in its original literal spelling before restore (SCR-119)", (t) => {
  const enabled = `enabled = ['workspace "preview"', 'pd-daily-mix']`;
  const original = `${fixture}\n[plugins]\n${enabled}\n`;
  const { engine, read } = withGrokConfig(t, original);

  engine.on(profile);
  engine.off(profile);
  engine.on(profile);
  assert.equal(read().split("\n").find((line) => line.startsWith("enabled = ")), enabled);

  engine.restore();
  assert.equal(read(), original);
});

for (const delimiter of ['"""', "'''"]) {
  test(`Grok refuses to rewrite an unsupported ${delimiter} path (SCR-124)`, (t) => {
    const original = `${fixture}\n[plugins]\npaths = [${delimiter}\n/home/me/plugins\n${delimiter}]\n`;
    const { engine, read } = withGrokConfig(t, original);

    assert.throws(() => engine.on(profile), /multiline TOML strings in arrays are not supported/);
    assert.equal(read(), original);
  });
}
