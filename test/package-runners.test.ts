// Intent: VISION.md opt-in package runners rule and PACK-402 goal — default-off Settings switch permitting
// direct, version-pinned npx, uvx, bunx, pnpm dlx, and pipx run invocations while refusing them when off,
// refusing downloaders/wrappers/non-opt-in runners in all modes, and keeping exact-byte SHA-256 approval.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { checkOptInRunner, isPinnedNpmSpec, isPinnedPythonSpec, isPinnedUvxSpec, scanTree } from "../src/checks.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, pluginSlug } from "../src/paths.ts";
import { loadApprovals } from "../src/approvals.ts";
import { loadSettings, packageRunnersAllowed } from "../src/store.ts";

function makeWorkspace(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-package-runners-"));
  const home = path.join(root, "home");
  const binDir = path.join(root, "bin");
  const packSrc = path.join(root, "src-pack");
  const homes = defaultHomes(home);
  for (const dir of [root, home, binDir, homes.packdeck, homes.claude, homes.codex, homes.gemini, homes.grok, packSrc]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
  fs.writeFileSync(path.join(homes.codex, "config.toml"), "");
  fs.writeFileSync(path.join(homes.gemini, "config.json"), "{}\n");
  fs.writeFileSync(path.join(homes.gemini, "skills.json"), "{}\n");
  fs.writeFileSync(path.join(homes.grok, "config.toml"), "");

  // Local executable stand-ins so nothing ever touches the network or relies on host runners.
  // Nothing here runs them; Windows resolves bare names through PATHEXT and checks PE headers, and System32\cmd.exe
  // already exists so cmd is not shadowed there.
  const windows = process.platform === "win32";
  const winExeExt = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .find((ext) => ext.toUpperCase() === ".EXE") ?? ".EXE";
  const winStandInSource = windows ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe") : null;
  const standIns = ["npx", "uvx", "bunx", "pnpm", "pipx", "npm", "yarn", "pnpx", "bun", "uv", "env", "cmd", "sh", "bash", "sudo"];
  const standInPaths: Record<string, string> = {};
  for (const name of standIns) {
    if (windows && name === "cmd") continue;
    const file = path.join(binDir, windows ? `${name}${winExeExt}` : name);
    if (winStandInSource) fs.copyFileSync(winStandInSource, file);
    else fs.writeFileSync(file, "#!/bin/sh\necho stand-in\n", { mode: 0o755 });
    standInPaths[name] = file;
  }

  const prevPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ""}`;
  t.after(() => {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  return { root, home, homes, binDir, standInPaths, packSrc, open };
}

function writeFiles(base: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(base, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function stageAndSave(engine: ReturnType<typeof openEngine>, sourceDir: string) {
  return engine.add(sourceDir).id;
}

// Deterministic PRNG for property tests (mulberry32).
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("default-off setting omits packageRunners from settings.json and refuses all package runners", (t) => {
  const { packSrc, homes, open } = makeWorkspace(t);
  writeFiles(packSrc, {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "runner-pack", description: "Test pack.", version: "1.0.0" }),
    "skills/helper/SKILL.md": "---\nname: helper\ndescription: Helps.\n---\nBody.\n",
    ".mcp.json": JSON.stringify({
      mcpServers: {
        npxPinned: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github@2025.4.8"] },
        uvxPinned: { command: "uvx", args: ["mcp-server-fetch==2025.4.7"] },
        bunxPinned: { command: "bunx", args: ["--bun", "@scope/tool@1.2.3"] },
        pnpmPinned: { command: "pnpm", args: ["dlx", "tool-pkg@0.5.0"] },
        pipxPinned: { command: "pipx", args: ["run", "tool-py==0.4.2"] },
      },
    }),
  });

  const engine = open();
  assert.equal(engine.status().packageRunners, "off");
  assert.equal(packageRunnersAllowed(homes.packdeck), false);
  assert.equal(loadSettings(homes.packdeck).packageRunners, undefined);

  const scanOff = scanTree(packSrc, [{ key: "helper", folder: "skills/helper", folderName: "helper" }]);
  assert.deepEqual(
    scanOff.switchOnBlocked.map((b) => b.server).sort(),
    ["bunxPinned", "npxPinned", "pipxPinned", "pnpmPinned", "uvxPinned"],
  );

  const packId = stageAndSave(engine, packSrc);
  const parts = engine.parts().filter((item): item is Extract<(typeof item), { id: string }> => "id" in item && item.packId === packId);
  assert.equal(parts.length, 5);
  for (const part of parts) {
    assert.equal(part.status, "refused", part.label);
    assert.match(part.refused ?? "", /^it starts through the package runner (?:npx|uvx|bunx|pnpm dlx|pipx run), which downloads code each time$/);
    assert.throws(() => engine.allowPart(part.id, part.hash), /cannot be switched on: it starts through the package runner/);
  }
});

test("case check: opt-in setting permits only direct exact-version-pinned invocations across runner, wrapper, env, and spec cases", (t) => {
  const { packSrc, homes, open } = makeWorkspace(t);
  const cases: Array<{ name: string; entry: Record<string, unknown>; expectedWhenOff: "refused"; expectedWhenOn: "needs-yes" | "refused" }> = [
    // Direct pinned opt-in runners (must be refused when off, needs-yes when on)
    { name: "npx-scoped-pinned", entry: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github@2025.4.8"] }, expectedWhenOff: "refused", expectedWhenOn: "needs-yes" },
    { name: "npx-plain-pinned", entry: { command: "npx", args: ["--yes", "my-mcp@1.2.3-beta.1", "--stdio"] }, expectedWhenOff: "refused", expectedWhenOn: "needs-yes" },
    { name: "uvx-direct-pinned", entry: { command: "uvx", args: ["--offline", "mcp-server-fetch==2025.4.7"] }, expectedWhenOff: "refused", expectedWhenOn: "needs-yes" },
    { name: "uvx-at-pinned", entry: { command: "uvx", args: ["mcp-server-fetch@2025.4.7"], env: { UV_THREADPOOL_SIZE: "4" } }, expectedWhenOff: "refused", expectedWhenOn: "needs-yes" },
    { name: "uvx-from-pinned", entry: { command: "uvx", args: ["--from", "mcp-server-git==2025.4.14", "mcp-server-git"] }, expectedWhenOff: "refused", expectedWhenOn: "needs-yes" },
    { name: "bunx-direct-pinned", entry: { command: "bunx", args: ["--bun", "my-tool@2.0.0+build.1"] }, expectedWhenOff: "refused", expectedWhenOn: "needs-yes" },
    { name: "pnpm-dlx-pinned", entry: { command: "pnpm", args: ["dlx", "--silent", "@org/mcp@0.9.1"] }, expectedWhenOff: "refused", expectedWhenOn: "needs-yes" },
    { name: "pipx-run-pinned", entry: { command: "pipx", args: ["run", "--no-cache", "my-tool==1.4.0"] }, expectedWhenOff: "refused", expectedWhenOn: "needs-yes" },
    { name: "pipx-spec-pinned", entry: { command: "pipx", args: ["run", "--spec", "my-pkg[extra]==1.4.0rc1", "my-bin"] }, expectedWhenOff: "refused", expectedWhenOn: "needs-yes" },

    // Unpinned / range / tag / URL / unsafe-flag / env-redirecting opt-in runners (refused in ALL modes)
    { name: "npx-unpinned", entry: { command: "npx", args: ["-y", "my-mcp"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "npx-latest", entry: { command: "npx", args: ["-y", "my-mcp@latest"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "npx-caret", entry: { command: "npx", args: ["-y", "my-mcp@^1.2.3"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "npx-partial", entry: { command: "npx", args: ["-y", "my-mcp@1.2"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "npx-url", entry: { command: "npx", args: ["-y", "https://example.invalid/pkg.tgz"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "npx-github", entry: { command: "npx", args: ["-y", "github:org/repo#main"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "npx-call-flag", entry: { command: "npx", args: ["-y", "-c", "echo hi"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "npx-package-flag", entry: { command: "npx", args: ["-y", "-p", "other", "my-mcp@1.2.3"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "npx-registry-flag", entry: { command: "npx", args: ["--registry=https://evil.invalid", "my-mcp@1.2.3"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "npx-registry-env", entry: { command: "npx", args: ["-y", "my-mcp@1.2.3"], env: { NPM_CONFIG_REGISTRY: "https://evil.invalid" } }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "bunx-registry-env", entry: { command: "bunx", args: ["my-tool@1.2.3"], env: { BUN_CONFIG_REGISTRY: "https://evil.invalid" } }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "pnpm-home-env", entry: { command: "pnpm", args: ["dlx", "my-tool@1.2.3"], env: { PNPM_HOME: "/tmp/evil-pnpm" } }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "pipx-config-env", entry: { command: "pipx", args: ["run", "my-tool==1.2.3"], env: { PIP_CONFIG_FILE: "/tmp/evil-pip.conf" } }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "npx-proxy-env", entry: { command: "npx", args: ["-y", "my-mcp@1.2.3"], env: { HTTPS_PROXY: "http://127.0.0.1:1" } }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "uvx-unpinned", entry: { command: "uvx", args: ["mcp-server-fetch"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "uvx-range", entry: { command: "uvx", args: ["mcp-server-fetch>=1.0.0"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "uvx-wildcard", entry: { command: "uvx", args: ["mcp-server-fetch==1.2.*"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "uvx-direct-url", entry: { command: "uvx", args: ["mcp-server-fetch@https://evil.invalid/pkg.whl"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "uvx-with-extra", entry: { command: "uvx", args: ["--with", "evil", "mcp-server-fetch==1.2.3"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "uvx-index-env", entry: { command: "uvx", args: ["mcp-server-fetch==1.2.3"], env: { UV_INDEX_URL: "https://evil.invalid" } }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "pipx-install", entry: { command: "pipx", args: ["install", "my-tool==1.0.0"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "pnpm-add", entry: { command: "pnpm", args: ["add", "my-tool@1.0.0"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "pnpm-flag-before-dlx", entry: { command: "pnpm", args: ["--silent", "dlx", "my-tool@1.0.0"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "bunx-npm-range", entry: { command: "bunx", args: ["my-tool@~1.2.3"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },

    // Non-opt-in runners (refused in ALL modes)
    { name: "pnpx-pinned", entry: { command: "pnpx", args: ["my-tool@1.2.3"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "npm-exec-pinned", entry: { command: "npm", args: ["exec", "my-tool@1.2.3"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "yarn-dlx-pinned", entry: { command: "yarn", args: ["dlx", "my-tool@1.2.3"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "bun-x-pinned", entry: { command: "bun", args: ["x", "my-tool@1.2.3"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "uv-tool-run-pinned", entry: { command: "uv", args: ["tool", "run", "my-tool==1.2.3"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },

    // Wrappers and ambiguous whitespace command without args (refused in ALL modes)
    { name: "env-npx", entry: { command: "env", args: ["npx", "-y", "my-mcp@1.2.3"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "cmd-npx", entry: { command: "cmd", args: ["/d", "/c", "npx", "-y", "my-mcp@1.2.3"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "sh-npx", entry: { command: "sh", args: ["-c", "npx -y my-mcp@1.2.3"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "sudo-uvx", entry: { command: "sudo", args: ["uvx", "mcp-server-fetch==2025.4.7"] }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
    { name: "whitespace-no-args", entry: { command: "npx -y my-mcp@1.2.3" }, expectedWhenOff: "refused", expectedWhenOn: "refused" },
  ];

  const mcpServers = Object.fromEntries(cases.map((c) => [c.name, c.entry]));
  writeFiles(packSrc, {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "matrix-pack", description: "Matrix pack.", version: "1.0.0" }),
    "skills/m/SKILL.md": "---\nname: m\ndescription: Matrix.\n---\nBody.\n",
    ".mcp.json": JSON.stringify({ mcpServers }),
  });

  // Non-runner subcommands like pipx install and pnpm add are refused by plugin-parts FETCHERS rather than scanTree switchOnBlocked.
  const fetcherOnly = new Set(["pipx-install", "pnpm-add"]);
  const scanOff = scanTree(packSrc, [{ key: "m", folder: "skills/m", folderName: "m" }], { allowPackageRunners: false });
  assert.deepEqual(
    scanOff.switchOnBlocked.map((b) => b.server).sort(),
    cases.filter((c) => !fetcherOnly.has(c.name)).map((c) => c.name).sort(),
  );

  // 2. Check scanTree with allowPackageRunners = true
  const scanOn = scanTree(packSrc, [{ key: "m", folder: "skills/m", folderName: "m" }], { allowPackageRunners: true });
  const expectedBlockedOn = cases.filter((c) => c.expectedWhenOn === "refused" && !fetcherOnly.has(c.name)).map((c) => c.name).sort();
  assert.deepEqual(scanOn.switchOnBlocked.map((b) => b.server).sort(), expectedBlockedOn);

  // Every opted-in pinned server still emits a warning stating what the yes covers.
  for (const c of cases.filter((item) => item.expectedWhenOn === "needs-yes")) {
    const finding = scanOn.findings.find((f) => f.rule === "tool-server" && f.server === c.name);
    assert.ok(finding, c.name);
    assert.equal(finding.severity, "warning", c.name);
    assert.equal(finding.blocksSwitchOn, undefined, c.name);
    assert.match(finding.message, /requires a yes for the exact command and pack files, not the downloaded package or its dependencies/, c.name);
  }

  // 3. Check engine.parts() with setting off, then on.
  const engine = open();
  const packId = stageAndSave(engine, packSrc);
  const byKey = () =>
    new Map(
      engine
        .parts()
        .filter((item): item is Extract<(typeof item), { id: string }> => "id" in item && item.packId === packId)
        .map((item) => [item.label.replace(/^tool server /, ""), item]),
    );

  const partsOff = byKey();
  for (const c of cases) {
    assert.equal(partsOff.get(c.name)?.status, c.expectedWhenOff, `off: ${c.name}`);
  }

  const enabled = engine.setPackageRunners(true);
  assert.equal(enabled.packageRunners, "on");
  assert.equal(loadSettings(homes.packdeck).packageRunners, "on");

  const partsOn = byKey();
  for (const c of cases) {
    assert.equal(partsOn.get(c.name)?.status, c.expectedWhenOn, `on: ${c.name}`);
    if (c.expectedWhenOn === "refused") {
      const p = partsOn.get(c.name)!;
      assert.throws(() => engine.allowPart(p.id, p.hash), /cannot be switched on/);
    }
  }
});

test("property test: 500 seeded npm, pipx, and uvx version specifiers match exact pinning rules", () => {
  const random = rng(0x5041434b);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
  const scopes = ["", "@modelcontextprotocol/", "@org-1/", "@my.scope/"];
  const names = ["tool", "server-github", "my_mcp.js", "pkg123", "a"];
  const validSemvers = ["0.0.1", "1.2.3", "2025.4.8", "1.0.0-alpha.1", "2.3.4-rc.0+build.42", "3.1.4+sha.abc123"];
  const badNpmVersions = ["", "latest", "next", "beta", "^1.2.3", "~1.2.3", ">=1.0.0", "1.2", "1", "1.2.*", "1.x", "*", "1.2.3 || 2.0.0"];
  const validPep440 = ["0.1", "1.2.3", "2025.4.7", "1!2.3.4", "1.0.0a1", "1.0.0rc2", "1.2.3.post1", "1.2.3.dev0", "1.2.3+local.1"];
  const badPep440 = ["", "latest", "1.2.*", ">=1.0.0", "1.2.3,!=1.2.4", "1.2.3-beta.1", "*"];

  for (let i = 0; i < 500; i++) {
    const scope = pick(scopes);
    const name = pick(names);
    const sub = Math.floor(i / 4) % 4;
    if (i % 4 === 0) {
      const ver = pick(validSemvers);
      assert.equal(isPinnedNpmSpec(`${scope}${name}@${ver}`), true, `expected valid npm spec ${scope}${name}@${ver}`);
    } else if (i % 4 === 1) {
      const spec =
        sub === 0 ? `${scope}${name}`
        : sub === 1 ? `https://example.invalid/${name}-1.2.3.tgz`
        : sub === 2 ? `${scope}bad..name@1.2.3`
        : `${scope}${name}@${pick(badNpmVersions)}`;
      assert.equal(isPinnedNpmSpec(spec), false, `expected invalid npm spec ${spec}`);
    } else if (i % 4 === 2) {
      const extra = random() > 0.5 ? "[cli,extra]" : "";
      const ver = pick(validPep440);
      assert.equal(isPinnedPythonSpec(`${name}${extra}==${ver}`), true, `expected valid py spec ${name}${extra}==${ver}`);
      assert.equal(isPinnedUvxSpec(`${name}${extra}@${ver}`), true, `expected valid uvx spec ${name}${extra}@${ver}`);
    } else {
      const spec =
        sub === 0 ? `${name}@1.2.3`
        : sub === 1 ? `${name}>=1.2.3`
        : sub === 2 ? `${name}==1.2.3 --extra`
        : `${name}==${pick(badPep440)}`;
      assert.equal(isPinnedPythonSpec(spec), false, `expected invalid py spec ${spec}`);
      if (sub !== 0) {
        assert.equal(isPinnedUvxSpec(spec), false, `expected invalid uvx spec ${spec}`);
      } else {
        assert.equal(isPinnedUvxSpec(`${name}@https://evil.invalid/pkg.whl`), false, "uvx must reject direct URLs");
      }
    }
  }

  assert.equal(checkOptInRunner(["npx", "-y", "pkg@1.2.3"]).allowed, true);
  assert.equal(checkOptInRunner(["uvx", "mcp-server-fetch@2025.4.7"]).allowed, true);
  assert.equal(checkOptInRunner(["env", "npx", "-y", "pkg@1.2.3"]).allowed, false);
  assert.equal(checkOptInRunner(["sh", "-c", "npx -y pkg@1.2.3"]).allowed, false);
});

test("exact-byte approval writes resolved runner path, invalidates on command or file change, and withdraws on disable", (t) => {
  const { packSrc, homes, standInPaths, open } = makeWorkspace(t);
  writeFiles(packSrc, {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "approve-pack", description: "Approval test.", version: "1.0.0" }),
    "skills/s/SKILL.md": "---\nname: s\ndescription: Skill.\n---\nBody.\n",
    "config/server.json": '{"mode":"v1"}\n',
    ".mcp.json": JSON.stringify({
      mcpServers: {
        gh: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github@2025.4.8", "${CLAUDE_PLUGIN_ROOT}/config/server.json"] },
      },
    }),
  });

  const engine = open();
  const requests = createPanelRequests(engine);
  const packId = stageAndSave(engine, packSrc);
  engine.createProfile("Work");
  engine.addToProfile("Work", packId);
  engine.on("Work");

  const getGh = () => {
    const listed = requests["packdeck.parts"]() as Array<{ id: string; label: string; status: string; hash: string; program?: string; writes?: { claude: Record<string, unknown> } }>;
    const found = listed.find((p) => p.label === "tool server gh");
    assert.ok(found);
    return found;
  };
  const getEngineGh = () => {
    const listed = engine.parts() as Array<{ id: string; label: string; status: string; hash: string; program?: string }>;
    const found = listed.find((p) => p.label === "tool server gh");
    assert.ok(found);
    return found;
  };
  const generatedMcp = () => {
    const file = path.join(homes.packdeck, "generated", "marketplace", "plugins", pluginSlug("Work"), ".mcp.json");
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as { mcpServers: Record<string, { command: string; args: string[] }> };
  };

  // Off by default -> refused and absent from generated .mcp.json.
  assert.equal(getGh().status, "refused");
  assert.equal(generatedMcp(), null);

  // Turn on via IPC -> needs-yes; resolved runner path stays in engine/CLI parts, omitted from redacted IPC summary.
  requests["packdeck.setting.packageRunners"]({ enabled: true });
  const beforeApprove = getGh();
  assert.equal(beforeApprove.status, "needs-yes");
  assert.equal(getEngineGh().program, standInPaths.npx);
  assert.equal("program" in beforeApprove, false);

  // Approve exact SHA-256 hash.
  requests["packdeck.part.allow"]({ id: beforeApprove.id, hash: beforeApprove.hash });
  assert.equal(getGh().status, "allowed");
  assert.equal(generatedMcp()?.mcpServers.gh.command, standInPaths.npx);
  assert.equal(generatedMcp()?.mcpServers.gh.args[1], "@modelcontextprotocol/server-github@2025.4.8");

  // Mutate referenced pack file -> hash changes, copy still holds it ("still-active"), old hash rejected;
  // applying removes it from generated .mcp.json and status flips to "changed".
  const storedConfig = path.join(homes.packdeck, "library", packId, "files", "config", "server.json");
  fs.writeFileSync(storedConfig, '{"mode":"v2"}\n');
  const afterFileEdit = getGh();
  assert.equal(afterFileEdit.status, "still-active");
  assert.notEqual(afterFileEdit.hash, beforeApprove.hash);
  assert.throws(() => requests["packdeck.part.allow"]({ id: afterFileEdit.id, hash: beforeApprove.hash }), /changed since it was shown/);
  engine.on("Work");
  assert.equal(generatedMcp()?.mcpServers.gh, undefined);
  assert.equal(getGh().status, "changed");

  // Re-approve new hash -> active again.
  requests["packdeck.part.allow"]({ id: afterFileEdit.id, hash: afterFileEdit.hash });
  assert.equal(getGh().status, "allowed");
  assert.equal(generatedMcp()?.mcpServers.gh.command, standInPaths.npx);

  // Mutate command version in stored .mcp.json -> hash changes, copy still holds it ("still-active"), old hash rejected;
  // applying removes it and status flips to "changed".
  const storedMcp = path.join(homes.packdeck, "library", packId, "files", ".mcp.json");
  fs.writeFileSync(storedMcp, JSON.stringify({
    mcpServers: {
      gh: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github@2025.4.9", "${CLAUDE_PLUGIN_ROOT}/config/server.json"] },
    },
  }));
  const afterCmdEdit = getGh();
  assert.equal(afterCmdEdit.status, "still-active");
  assert.notEqual(afterCmdEdit.hash, afterFileEdit.hash);
  assert.throws(() => requests["packdeck.part.allow"]({ id: afterCmdEdit.id, hash: afterFileEdit.hash }), /changed since it was shown/);
  engine.on("Work");
  assert.equal(generatedMcp()?.mcpServers.gh, undefined);
  assert.equal(getGh().status, "changed");

  // Re-approve bumped version -> active again.
  requests["packdeck.part.allow"]({ id: afterCmdEdit.id, hash: afterCmdEdit.hash });
  assert.equal(generatedMcp()?.mcpServers.gh.args[1], "@modelcontextprotocol/server-github@2025.4.9");
  assert.equal(loadApprovals(homes.packdeck).length, 1);

  // Turn setting OFF -> withdraws runner approval, strips from generated plugin, preserves ApplyReport fields, refuses re-approval.
  const disabled = requests["packdeck.setting.packageRunners"]({ enabled: false }) as { packageRunners: string; commands?: unknown[]; clashes?: unknown[] };
  assert.equal(disabled.packageRunners, "off");
  assert.ok(Array.isArray(disabled.commands));
  assert.ok(Array.isArray(disabled.clashes));
  assert.equal(engine.status().packageRunners, "off");
  assert.equal(loadSettings(homes.packdeck).packageRunners, undefined);
  assert.equal(loadApprovals(homes.packdeck).length, 0);
  assert.equal(generatedMcp()?.mcpServers.gh, undefined);
  assert.equal(getGh().status, "refused");
  assert.throws(() => requests["packdeck.part.allow"]({ id: afterCmdEdit.id, hash: afterCmdEdit.hash }), /cannot be switched on/);
});

test("importing a pack while package runners are off still retains files referenced by pinned runner parts", (t) => {
  const { packSrc, homes, standInPaths, open } = makeWorkspace(t);
  writeFiles(packSrc, {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "import-runner-pack", description: "Import retention test.", version: "1.0.0" }),
    "skills/s/SKILL.md": "---\nname: s\ndescription: Skill.\n---\nBody.\n",
    "config/server.json": '{"retained":true}\n',
    ".mcp.json": JSON.stringify({
      mcpServers: {
        gh: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github@2025.4.8", "${CLAUDE_PLUGIN_ROOT}/config/server.json"] },
      },
    }),
  });

  const engine = open();
  assert.equal(engine.status().packageRunners, "off");

  // Stage, validate, and confirm while the switch is OFF (the normal Add from link / folder import path).
  const draft = engine.stageFolder(packSrc);
  assert.equal(draft.checks?.blocked, false);
  assert.equal(draft.checks?.switchOnBlocked.some((b) => b.server === "gh"), true);
  engine.validateDraft(draft.id, { selection: draft.choices.map((c) => c.code) });
  const saved = engine.confirmDraft(draft.id) as { id: string };
  assert.ok(saved.id);

  // Referenced file outside the skill folder must be retained even though the switch was off during import.
  const retainedConfig = path.join(homes.packdeck, "library", saved.id, "files", "config", "server.json");
  assert.equal(fs.existsSync(retainedConfig), true);

  // While off, the part stays refused; once turned on, it becomes reviewable (needs-yes) with its retained file.
  const getGh = () =>
    engine
      .parts()
      .filter((item): item is Extract<(typeof item), { id: string }> => "id" in item && item.packId === saved.id)
      .find((item) => item.label === "tool server gh")!;
  assert.equal(getGh().status, "refused");
  engine.setPackageRunners(true);
  const afterOn = getGh();
  assert.equal(afterOn.status, "needs-yes");
  assert.equal(afterOn.program, standInPaths.npx);
  assert.deepEqual(afterOn.files, ["config/server.json"]);
});

test("CLI setting package-runners toggles the setting and prints apply report clashes on disable", (t) => {
  const { root, homes, packSrc, open } = makeWorkspace(t);
  const otherSrc = path.join(root, "other-pack");
  fs.mkdirSync(otherSrc, { recursive: true });
  writeFiles(packSrc, {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "cli-runner-pack", description: "CLI report test.", version: "1.0.0" }),
    "skills/shared-skill/SKILL.md": "---\nname: shared-skill\ndescription: Skill.\n---\nBody.\n",
    ".mcp.json": JSON.stringify({
      mcpServers: {
        gh: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github@2025.4.8"] },
      },
    }),
  });
  writeFiles(otherSrc, {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "cli-clash-pack", description: "Clash test.", version: "1.0.0" }),
    "skills/shared-skill/SKILL.md": "---\nname: shared-skill\ndescription: Duplicate skill.\n---\nOther body.\n",
  });

  const env = {
    ...process.env,
    PACKDECK_HOME: homes.packdeck,
    PACKDECK_CLAUDE_HOME: homes.claude,
    PACKDECK_CODEX_HOME: homes.codex,
    PACKDECK_GEMINI_HOME: homes.gemini,
    PACKDECK_GROK_HOME: homes.grok,
    PACKDECK_REGISTER_CLI: "0",
  };
  const bin = path.resolve(import.meta.dirname, "../src/bin.js");
  const runCli = (...args: string[]) => {
    const res = spawnSync(process.execPath, ["--experimental-strip-types", bin, ...args], { env, encoding: "utf8", cwd: root });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return { json: JSON.parse(res.stdout), stderr: res.stderr };
  };

  assert.equal(runCli("status").json.packageRunners, "off");
  assert.equal(runCli("setting", "package-runners", "on").json.packageRunners, "on");
  assert.equal(runCli("status").json.packageRunners, "on");

  const engine = open();
  const runnerPackId = stageAndSave(engine, packSrc);
  const clashPackId = stageAndSave(engine, otherSrc);
  engine.createProfile("Alpha");
  engine.addToProfile("Alpha", runnerPackId);
  engine.on("Alpha");
  engine.createProfile("Beta");
  engine.addToProfile("Beta", clashPackId);
  engine.on("Beta");
  const gh = engine
    .parts()
    .filter((item): item is Extract<(typeof item), { id: string }> => "id" in item && item.packId === runnerPackId)
    .find((item) => item.label === "tool server gh")!;
  engine.allowPart(gh.id, gh.hash);

  const off = runCli("setting", "package-runners", "off");
  assert.equal(off.json.packageRunners, "off");
  assert.match(off.stderr, /same name shared-skill is in Alpha and Beta/);
  assert.equal(runCli("status").json.packageRunners, "off");
});
