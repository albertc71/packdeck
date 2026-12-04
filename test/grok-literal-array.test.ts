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

test("disabled Grok writes preserve literal plugin paths through profile switches and restore", (t) => {
  const paths = "'/home/me/plugins', 'C:\\Tools\\plugins] local\\'";
  const original = `${fixture}
[plugins]
paths = [${paths}] # keep this comment
`;
  const { engine, read } = withGrokConfig(t, original);

  engine.on(profile);
  assert.equal(read(), original);
  engine.off(profile);
  assert.equal(read(), original);
  engine.restore();
  assert.equal(read(), original);
});

test("disabled Grok writes preserve existing literal plugin entries through switching and restore", (t) => {
  const original = `${fixture}
[plugins]
enabled = ['workspace "preview"', 'pd-daily-mix']
`;
  const { engine, read } = withGrokConfig(t, original);

  engine.on(profile);
  assert.equal(read(), original);
  engine.off(profile);
  assert.equal(read(), original);
  engine.restore();
  assert.equal(read(), original);
});

test("disabled Grok writes leave literal plugin entries unchanged across repeated switches", (t) => {
  const original = `${fixture}
[plugins]
enabled = ['workspace "preview"', 'pd-daily-mix']
`;
  const { engine, read } = withGrokConfig(t, original);

  engine.on(profile);
  assert.equal(read(), original);
  engine.off(profile);
  assert.equal(read(), original);
  engine.on(profile);
  assert.equal(read(), original);
  engine.restore();
  assert.equal(read(), original);
});

for (const delimiter of ['"""', "'''"]) {
  test(`disabled Grok writes leave ${delimiter} multiline paths untouched`, (t) => {
    const original = `${fixture}
[plugins]
paths = [${delimiter}
/home/me/plugins
${delimiter}]
`;
    const { engine, read } = withGrokConfig(t, original);

    engine.on(profile);
    assert.equal(read(), original);
    engine.off(profile);
    assert.equal(read(), original);
    engine.restore();
    assert.equal(read(), original);
  });
}
