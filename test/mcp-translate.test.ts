import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { resolveSafeMcpFile } from "../src/mcp.ts";
import { defaultHomes, entityAllowRoots, packFilesRoot } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { linearSpec, linearUrl, translationSettings } from "./mcp-translate-fixture.ts";
import { lateReader } from "./windows-files.ts";

// Intent: one spec names environment variables only, and a harness that cannot refer to them is skipped with its reason.
test("translation shows each supported bearer reference without reading an environment value", (t) => {
  const { homes } = translationSettings(scratchFolder(t, "packdeck-mcp-env-names-"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  const preview = engine.previewMcpTranslation(Buffer.from(JSON.stringify({
    name: "linear", transport: "http", url: linearUrl, bearerTokenEnvVar: "LINEAR_MCP_TOKEN",
  })));
  const contents = Object.fromEntries(preview.writes.map((write) => [write.harness, write.added.trim().replace(/,$/, "")]));
  assert.deepEqual(contents, {
    claude: '"linear": {"type":"http","url":"https://mcp.linear.app/mcp","headers":{"Authorization":"Bearer ${LINEAR_MCP_TOKEN}"}}',
    codex: '[mcp_servers.linear]\r\nurl = "https://mcp.linear.app/mcp"\r\nbearer_token_env_var = "LINEAR_MCP_TOKEN"',
    grok: '[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\nbearer_token_env_var = "LINEAR_MCP_TOKEN"',
    opencode: '"linear": {"type":"remote","url":"https://mcp.linear.app/mcp","headers":{"Authorization":"Bearer {env:LINEAR_MCP_TOKEN}"}}',
    "gemini-cli": '"mcpServers": {"linear":{"httpUrl":"https://mcp.linear.app/mcp","headers":{"Authorization":"Bearer ${LINEAR_MCP_TOKEN}"}}}',
  });
  assert.deepEqual(preview.skipped, [{ harness: "antigravity", reason: "no documented environment reference for this entry" }]);
});

test("a native stdio launch keeps argv boundaries and maps named environment variables", (t) => {
  const { homes } = translationSettings(scratchFolder(t, "packdeck-mcp-stdio-"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  const preview = engine.previewMcpTranslation(Buffer.from(JSON.stringify({
    name: "git-tools", transport: "stdio", command: "git", args: ["-C", "Work projects"], envVars: ["GIT_AUTHOR_NAME"],
  })));
  const program = preview.program?.path;
  assert.ok(program);
  assert.match(path.basename(program), /^git(?:\.exe)?$/i);
  const native = (harness: string) => preview.writes.find((write) => write.harness === harness)!.added;
  assert.ok(native("opencode").includes(JSON.stringify({ type: "local", command: [program, "-C", "Work projects"], environment: { GIT_AUTHOR_NAME: "{env:GIT_AUTHOR_NAME}" } })));
  assert.match(native("codex"), /^env_vars = \["GIT_AUTHOR_NAME"\]\r?$/m);
  assert.match(native("grok"), /^env = \{ GIT_AUTHOR_NAME = "\$\{GIT_AUTHOR_NAME\}" \}$/m);
  assert.deepEqual(preview.skipped, [{ harness: "antigravity", reason: "no documented environment reference for this entry" }]);
  const keyPaths = engine.previewMcpTranslation(Buffer.from(JSON.stringify({
    name: "key-paths",
    transport: "stdio",
    command: "git",
    args: ["--credentials", "/path/creds.json", "--key", "~/.ssh/id_rsa", "--ssh-key", "/home/me/.ssh/id_ed25519", "--tls-key", "./certs/server.key"],
  })));
  assert.ok(keyPaths.writes.length > 0);
});

test("detected settings with an occupied name and an absent tool are not changed", (t) => {
  const { homes, files, current } = translationSettings(scratchFolder(t, "packdeck-mcp-detection-"));
  fs.rmSync(homes.opencode!, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  const spec = Buffer.from(JSON.stringify({ name: "sentry", transport: "http", url: "https://mcp.sentry.dev/mcp" }));
  const preview = engine.previewMcpTranslation(spec);
  assert.deepEqual(preview.writes.map((write) => write.harness), ["gemini-cli"]);
  engine.applyMcpTranslation(spec, preview.sha256);
  assert.deepEqual(JSON.parse(fs.readFileSync(files["gemini-cli"], "utf8")).mcpServers, { sentry: { httpUrl: "https://mcp.sentry.dev/mcp" } });
  assert.equal(fs.existsSync(homes.opencode!), false);
  assert.deepEqual([files.claude, files.codex, files.grok, files.antigravity].map((file) => fs.readFileSync(file, "utf8")),
    [current.claude, current.codex, current.grok, current.antigravity]);
});

// Intent: translation writes only to agents Packdeck detects; a file where an agent's folder belongs is not that agent.
test("a file where an agent's folder belongs is skipped as not detected", (t) => {
  const { homes } = translationSettings(scratchFolder(t, "packdeck-mcp-file-folder-"));
  for (const folder of [homes.codex, homes.opencode!]) {
    fs.rmSync(folder, { recursive: true });
    fs.writeFileSync(folder, "notes\n");
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  const preview = engine.previewMcpTranslation(linearSpec);
  assert.deepEqual(preview.writes.map((write) => write.harness), ["claude", "grok", "antigravity", "gemini-cli"]);
  assert.deepEqual(preview.skipped, [{ harness: "codex", reason: "not detected" }, { harness: "opencode", reason: "not detected" }]);
});

// Intent: Gemini CLI is detected on its own, though Antigravity's settings live under the same ~/.gemini folder.
test("Gemini CLI is found by its own settings, not by Antigravity's folder", (t) => {
  const { homes, files } = translationSettings(scratchFolder(t, "packdeck-gemini-cli-found-"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  const found = () => engine.harnesses().find((report) => report.id === "gemini-cli")?.folderFound;
  const geminiCliTarget = () => engine.previewMcpTranslation(linearSpec).skipped.find((item) => item.harness === "gemini-cli")?.reason;
  assert.equal(found(), true);
  assert.equal(geminiCliTarget(), undefined);
  fs.unlinkSync(files["gemini-cli"]);
  assert.equal(fs.existsSync(path.join(homes.gemini, "mcp_config.json")), true);
  assert.equal(found(), false);
  assert.equal(geminiCliTarget(), "not detected");
  fs.writeFileSync(path.join(homes.geminiCli!, "GEMINI.md"), "Prefer small commits.\n");
  assert.equal(found(), true);
  assert.equal(geminiCliTarget(), undefined);
});

// Intent: Gemini CLI's settings.json is the one file in ~/.gemini Packdeck edits, which Antigravity's settings share, so
// it is known by its real place however its path is spelled, and never edited through a linked ~/.gemini.
test("Gemini CLI's settings file is known by its real place, and refused through a linked folder", (t) => {
  const root = fs.realpathSync.native(scratchFolder(t, "packdeck-gemini-cli-place-"));
  const settings = path.join(root, "home", ".gemini", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, '{\n  "general": {"preferredEditor":"vim"}\n}\n');
  fs.mkdirSync(path.join(root, "other", "dotfiles"), { recursive: true });
  try {
    fs.symlinkSync(path.join(root, "home"), path.join(root, "home-alias"), "dir");
    fs.symlinkSync(path.join(root, "other", "dotfiles"), path.join(root, "other", ".gemini"), "dir");
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") { t.skip("this account cannot make file links"); return; }
    throw error;
  }
  const aliased = defaultHomes(path.join(root, "home-alias"));
  assert.equal(resolveSafeMcpFile(settings, aliased, entityAllowRoots(aliased)), settings);
  const linked = defaultHomes(path.join(root, "other"));
  assert.throws(() => resolveSafeMcpFile(path.join(root, "other", ".gemini", "settings.json"), linked, entityAllowRoots(linked)), /missing or a symbolic link/);
});

test("unsupported shared credential forms and launchers are refused before editing settings", (t) => {
  const { homes, files, current } = translationSettings(scratchFolder(t, "packdeck-mcp-refused-"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  const local = { name: "filesystem", transport: "stdio" };
  const remote = { name: "linear", transport: "http", url: linearUrl };
  for (const [spec, error] of [
    [{ ...remote, headers: { Authorization: "Bearer replace-me" } }, /unsupported field/],
    [{ ...remote, url: "https://mcp.linear.app/mcp?token=replace-me" }, /secret parameters/],
    [{ ...remote, bearerTokenEnvVar: "Bearer replace-me" }, /must name an environment variable/],
    [{ ...local, command: "python3", args: ["--api-key", "replace-me"] }, /credential arguments/],
    [{ ...local, command: "git", args: ["--repository=https://deploy:replace-me@git.example.com/app.git"] }, /credential arguments/],
    [{ ...local, command: "mcp-server-postgres", args: ["postgresql://app:replace-me@db.internal:5432/app"] }, /credential arguments/],
    [{ ...local, command: "mcp-server-filesystem", env: { API_TOKEN: "replace-me" } }, /unsupported field/],
    [{ ...local, command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem@2025.8.21", "/workspace"] }, /package runner/],
    [{ ...local, command: process.execPath, args: ["server.js"] }, /not a file in the pack/],
  ] as const) assert.throws(() => engine.previewMcpTranslation(Buffer.from(JSON.stringify(spec))), error);
  assert.deepEqual(Object.values(files).map((file) => fs.readFileSync(file, "utf8")), Object.values(current));
});

// Intent: Restore leaves no second active copy of a translated server that the MCP hub switched off.
test("Restore takes a translated server back even after switching it off in the MCP hub", (t) => {
  const { homes, files, current } = translationSettings(scratchFolder(t, "packdeck-translate-switches-"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  engine.applyMcpTranslation(linearSpec, engine.previewMcpTranslation(linearSpec).sha256);
  const servers = engine.mcpServers({ sourceKind: "installed" }).filter((item) => item.name === "linear");
  assert.equal(servers.length, 6);
  for (const server of servers) assert.equal(engine.toggleMcpServer(server.id, false).mcp.enabled, false);
  const notices = engine.restore();
  assert.ok(notices.every((line) => !line.includes("could not restore") && !line.includes("kept the ownership record")), notices.join("\n"));
  assert.deepEqual(Object.values(files).map((file) => fs.readFileSync(file, "utf8")), Object.values(current));
});

// Intent: a virus scanner reading settings Packdeck just wrote must not stop the next change to them on Windows.
for (const when of ["while Restore reads them", "before Restore writes them"]) test(`Restore takes a translated server back when a program closes the settings ${when}`, (t) => {
  const { homes, files, current } = translationSettings(scratchFolder(t, "packdeck-translate-late-"));
  let armed = false;
  const close = lateReader(t, (place) => path.dirname(place) === path.dirname(files.claude) && place.endsWith(".tmp"));
  const closeNow = () => {
    armed = false;
    close(files.claude);
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), beforeWrite(file) {
    if (armed && file === files.claude && when.startsWith("before")) closeNow();
  } });
  engine.applyMcpTranslation(linearSpec, engine.previewMcpTranslation(linearSpec).sha256);
  const { fstatSync, lstatSync, readSync } = fs;
  t.mock.method(fs, "readSync", (...args: Parameters<typeof fs.readSync>) => {
    if (armed && when.startsWith("while") && fstatSync(args[0]).ino === lstatSync(files.claude).ino) closeNow();
    return readSync(...args);
  });
  armed = true;
  const notices = engine.restore();
  assert.equal(armed, false);
  assert.ok(notices.every((line) => !line.includes("kept the ownership record")), notices.join("\n"));
  assert.equal(fs.readFileSync(files.claude, "utf8"), current.claude);
});

// VISION.md: a native path swap must never redirect Restore to the replacement file.
test("Restore leaves the translated record and the target of a replacement symbolic link intact", (t) => {
  const root = scratchFolder(t, "packdeck-translate-link-");
  const { homes, files } = translationSettings(root);
  const other = path.join(root, "other-settings.json");
  fs.writeFileSync(other, '{"mcpServers":{"grafana":{"type":"http","url":"https://grafana.example/mcp"}}}\n');
  const testLink = path.join(root, "probe-link");
  try { fs.symlinkSync(other, testLink, "file"); }
  catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") { t.skip("this account cannot make file links"); return; }
    throw error;
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  engine.applyMcpTranslation(linearSpec, engine.previewMcpTranslation(linearSpec).sha256);
  fs.unlinkSync(files.claude);
  fs.renameSync(testLink, files.claude);
  const next = engine.restore();
  assert.ok(next.some((notice) => notice.includes("linear") && /symbolic link|not reached/.test(notice)));
  assert.equal(fs.readFileSync(other, "utf8"), '{"mcpServers":{"grafana":{"type":"http","url":"https://grafana.example/mcp"}}}\n');
  assert.equal(fs.lstatSync(files.claude).isSymbolicLink(), true);
});

// Intent: an Agent Plugins folder's plugin.json, mcp.json and skills/ import together without native installation.
test("Agent Plugins import lists the skill and servers and binds approval to the bytes of mcp.json", (t) => {
  const root = scratchFolder(t, "packdeck-agent-plugins-");
  const homes = defaultHomes(path.join(root, "home"));
  fs.mkdirSync(homes.userHome!, { recursive: true });
  const folder = path.join(root, "linear-work");
  const skill = path.join(folder, "skills", "triage-issues");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: triage-issues\ndescription: Triage issues from the Linear inbox.\n---\nReview priority and project.\n");
  fs.writeFileSync(path.join(folder, "plugin.json"), JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json", name: "linear-work" }));
  const config = JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json", mcpServers: {
    linear: { type: "streamable-http", url: linearUrl },
    wrapped: { type: "stdio", command: "env", args: ["mcp-server-filesystem", "/workspace"] },
  } }, null, 2) + "\n";
  fs.writeFileSync(path.join(folder, "mcp.json"), config);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  const pack = engine.add(folder);
  assert.deepEqual(pack.skills.map((item) => item.name), ["triage-issues"]);
  const servers = () => engine.mcpServers({ sourceKind: "library" });
  const linear = servers().find((server) => server.name === "linear");
  assert.equal(linear?.approvalStatus, "needs-yes");
  assert.equal(linear?.url, linearUrl);
  assert.equal(linear?.relativePath, "mcp.json");
  const wrapped = servers().find((server) => server.name === "wrapped");
  assert.equal(wrapped?.approvalStatus, "refused");
  assert.ok(wrapped?.refused);
  engine.allowPart(linear!.id, linear!.sha256);
  assert.equal(servers().find((server) => server.id === linear!.id)?.approvalStatus, "allowed");
  fs.appendFileSync(path.join(packFilesRoot(homes.packdeck, pack.id), "mcp.json"), "\n");
  assert.equal(servers().find((server) => server.id === linear!.id)?.approvalStatus, "changed");
  const manifestless = path.join(root, "linear-skill-only");
  fs.cpSync(folder, manifestless, { recursive: true });
  fs.unlinkSync(path.join(manifestless, "plugin.json"));
  const skillOnly = engine.add(manifestless);
  assert.equal(servers().some((server) => server.packId === skillOnly.id), false);
});
