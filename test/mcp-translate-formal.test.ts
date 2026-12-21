import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { entityAllowRoots } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { linearSpec, linearUrl, translationSettings } from "./mcp-translate-fixture.ts";

// VISION.md: settings are written only after approval of the exact translation, and Restore owns only its entries.
for (const state of ["unchanged", "user formatted elsewhere", "user changed server", "user removed file", "new file"] as const) {
  test(`bounded Restore: every native format with ${state}`, (t) => {
    const { homes, files, current } = translationSettings(scratchFolder(t, "packdeck-translate-restore-"));
    const engines = () => openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
    const engine = engines();
    const paths = Object.keys(files) as Array<keyof typeof files>;
    if (state === "new file") {
      for (const harness of paths) if (harness !== "opencode" && harness !== "gemini-cli") fs.unlinkSync(files[harness]);
      fs.writeFileSync(path.join(homes.geminiCli!, "GEMINI.md"), "# Linear workflow\n");
      fs.unlinkSync(files["gemini-cli"]);
      files.opencode = path.join(homes.opencode!, "opencode.json");
      fs.unlinkSync(path.join(homes.opencode!, "opencode.jsonc"));
    }
    const preview = engine.previewMcpTranslation(linearSpec);
    assert.equal(preview.writes.length, paths.length);
    engine.applyMcpTranslation(linearSpec, preview.sha256);
    const userWritten = new Map<string, string>();
    for (const harness of paths) {
      const file = files[harness];
      const written = fs.readFileSync(file, "utf8");
      assert.ok(written.includes(linearUrl), harness);
      if (state === "user formatted elsewhere") fs.writeFileSync(file, "\n" + written);
      if (state === "user changed server") {
        const changed = written.replace(linearUrl, "https://mcp.linear.app/mcp?workspace=engineering");
        fs.writeFileSync(file, changed);
        userWritten.set(file, changed);
      }
      if (state === "user removed file") fs.unlinkSync(file);
    }
    const notices = engines().restore();
    for (const harness of paths) {
      const file = files[harness];
      if (state === "new file" || state === "user removed file") assert.equal(fs.existsSync(file), false, harness);
      else if (state === "user changed server") assert.equal(fs.readFileSync(file, "utf8"), userWritten.get(file), harness);
      else assert.equal(fs.readFileSync(file, "utf8"), `${state === "user formatted elsewhere" ? "\n" : ""}${current[harness]}`, harness);
      if (state === "user removed file" || state === "user changed server") assert.ok(notices.some((line) => line.includes(file)), harness);
    }
    const journal = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "translated-mcp.json"), "utf8"));
    assert.equal(journal.entries.length, state === "user changed server" || state === "user removed file" ? paths.length : 0);
  });
}

// VISION.md: Restore removes only Packdeck's entry and leaves valid settings when a person adds a key ahead of it in
// settings Packdeck started or a server list it found empty, where cutting only the entry would leave a dangling comma.
test("bounded Restore: every native format with a key added ahead of an entry written last", (t) => {
  const { homes, files } = translationSettings(scratchFolder(t, "packdeck-translate-ahead-"));
  for (const harness of ["claude", "codex", "grok", "gemini-cli", "opencode"] as const) fs.unlinkSync(files[harness]);
  fs.writeFileSync(path.join(homes.geminiCli!, "GEMINI.md"), "# Linear workflow\n");
  files.opencode = path.join(homes.opencode!, "opencode.json");
  fs.writeFileSync(files.antigravity, '{"mcpServers":{}}\n');
  const engines = () => openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  const engine = engines();
  engine.applyMcpTranslation(linearSpec, engine.previewMcpTranslation(linearSpec).sha256);
  const ahead = {
    claude: ["{", '\n  "theme": "dark",'], "gemini-cli": ["{", '\n  "general": {"preferredEditor":"vim"},'],
    opencode: ["{", '\n  "$schema": "https://opencode.ai/config.json",'],
    antigravity: ['{"mcpServers":{', '"sentry":{"serverUrl":"https://mcp.sentry.dev/mcp"},'],
    codex: ["", 'model = "gpt-5.4"\n'], grok: ["", "# Work profile\n"],
  } as const;
  for (const [harness, [after, key]] of Object.entries(ahead) as Array<[keyof typeof files, readonly [string, string]]>) {
    const written = fs.readFileSync(files[harness], "utf8");
    assert.ok(written.startsWith(after) && written.includes(linearUrl), harness);
    fs.writeFileSync(files[harness], after + key + written.slice(after.length));
  }
  assert.deepEqual(engines().restore().filter((line) => Object.values(files).some((file) => line.includes(file))), []);
  assert.deepEqual(Object.fromEntries(Object.entries(files).map(([harness, file]) => [harness, fs.readFileSync(file, "utf8")])), {
    claude: '{\n  "theme": "dark"}\n', codex: 'model = "gpt-5.4"\n', grok: "# Work profile\n",
    antigravity: '{"mcpServers":{"sentry":{"serverUrl":"https://mcp.sentry.dev/mcp"}}}\n',
    opencode: '{\n  "$schema": "https://opencode.ai/config.json"}\n', "gemini-cli": '{\n  "general": {"preferredEditor":"vim"}}\n',
  });
});

for (const changed of ["no approval", "spec", "JSON", "JSONC", "TOML"] as const) {
  test(`bounded approval: no settings are written with ${changed === "no approval" ? changed : `changed ${changed} bytes`}`, (t) => {
    const { homes, files, current } = translationSettings(scratchFolder(t, "packdeck-translate-approval-"));
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
    const preview = engine.previewMcpTranslation(linearSpec);
    let spec = linearSpec;
    const changedFile = { JSON: "claude", JSONC: "opencode", TOML: "codex" } as const;
    if (changed === "spec") spec = Buffer.concat([linearSpec, Buffer.from("\n")]);
    if (changed !== "spec" && changed !== "no approval") {
      const key = changedFile[changed];
      current[key] += "\n";
      fs.writeFileSync(files[key], current[key]);
    }
    assert.throws(() => engine.applyMcpTranslation(spec, changed === "no approval" ? "" : preview.sha256), /needs approval|changed; preview it again/);
    assert.deepEqual(Object.values(files).map((file) => fs.readFileSync(file, "utf8")), Object.values(current));
    assert.equal(fs.existsSync(path.join(homes.packdeck, "translated-mcp.json")), false);
  });
}

// VISION.md: a switch that fails part way is undone, or it names the settings that still hold the change.
for (const changed of ["claude", "codex", "grok", "antigravity", "opencode", "gemini-cli"] as const) {
  test(`bounded rollback: a concurrent hand edit stops translation at ${changed}`, (t) => {
    const { homes, files, current } = translationSettings(scratchFolder(t, "packdeck-translate-rollback-"));
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), beforeWrite(file) {
      if (file === files[changed]) fs.appendFileSync(file, "\n");
    } });
    const preview = engine.previewMcpTranslation(linearSpec);
    assert.throws(() => engine.applyMcpTranslation(linearSpec, preview.sha256), /changed while Packdeck prepared the write/);
    current[changed] += "\n";
    assert.deepEqual(Object.values(files).map((file) => fs.readFileSync(file, "utf8")), Object.values(current));
    assert.equal(fs.existsSync(path.join(homes.packdeck, "translated-mcp.json")), false);
  });
}
