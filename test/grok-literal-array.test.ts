import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";

// Intent: Grok's config.toml is the person's own file. Packdeck's switches add and take away only the profile's own
// name; every other entry keeps the spelling, quotes, comments and layout it was written in, and restore returns the
// file as it was.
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

test("literal plugin paths keep their quotes and comment through a profile switch and restore", (t) => {
  const paths = "'/home/me/plugins', 'C:\\Tools\\plugins] local\\'";
  const original = `${fixture}
[plugins]
paths = [${paths}] # keep this comment
`;
  const { engine, read } = withGrokConfig(t, original);

  engine.on(profile);
  assert.equal(read(), original.replace("[plugins]\n", '[plugins]\nenabled = ["pd-daily-mix"]\n'));
  engine.off(profile);
  assert.equal(read(), original.replace("[plugins]\n", '[plugins]\ndisabled = ["pd-daily-mix"]\n'));
  engine.restore();
  assert.equal(read(), original);
});

test("an enabled list of single-quoted names loses only the profile's name when it goes off, and gets it back", (t) => {
  const original = `${fixture}
[plugins]
enabled = ['workspace "preview"', 'pd-daily-mix']
`;
  const { engine, read } = withGrokConfig(t, original);

  engine.on(profile);
  assert.equal(read(), original);
  engine.off(profile);
  assert.equal(read(), original.replace(", 'pd-daily-mix'", "").replace("[plugins]\n", '[plugins]\ndisabled = ["pd-daily-mix"]\n'));
  engine.on(profile);
  assert.equal(read(), original);
  engine.restore();
  assert.equal(read(), original);
});

for (const delimiter of ['"""', "'''"]) {
  test(`a ${delimiter} multiline paths value is left untouched while the profile's name is listed beside it`, (t) => {
    const original = `${fixture}
[plugins]
paths = [${delimiter}
/home/me/plugins
${delimiter}]
`;
    const { engine, read } = withGrokConfig(t, original);

    engine.on(profile);
    assert.ok(read().includes(original.slice(original.indexOf("paths"))));
    assert.match(read(), /enabled = \["pd-daily-mix"\]/);
    engine.off(profile);
    engine.restore();
    assert.equal(read(), original);
  });
}

// With no skill switches saved, a profile switch has no say over [skills].disabled, so it switches with any list there,
// even one Packdeck cannot read.
for (const delimiter of ['"""', "'''"]) {
  test(`a ${delimiter} string in [skills].disabled is left untouched while the profile switches on and off`, (t) => {
    const skills = `[skills]\ndisabled = [${delimiter}tdd${delimiter}]\n`;
    const original = `${fixture}\n${skills}`;
    const { engine, read } = withGrokConfig(t, original);

    engine.on(profile);
    assert.equal(read(), `${fixture}\n${skills}\n[plugins]\nenabled = ["pd-daily-mix"]\n`);
    engine.off(profile);
    assert.equal(read(), `${fixture}\n${skills}\n[plugins]\ndisabled = ["pd-daily-mix"]\n`);
    engine.restore();
    assert.equal(read(), original);
  });
}
