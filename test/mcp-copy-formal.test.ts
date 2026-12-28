import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { linearUrl, translationSettings } from "./mcp-translate-fixture.ts";
import { scratchFolder } from "./scratch-folder.ts";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

// Deterministic xorshift32 PRNG so the property test reproduces identically on every run.
function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

function setupWorld(t: test.TestContext, prefix = "packdeck-mcp-copy-") {
  const root = fs.realpathSync.native(scratchFolder(t, prefix));
  const { homes, files, current } = translationSettings(root);
  const engine = () => openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  return { root, homes, files, current, engine };
}

function snapshotFiles(files: Record<string, string>) {
  return Object.fromEntries(Object.entries(files).map(([k, f]) => [k, fs.existsSync(f) ? sha256(fs.readFileSync(f)) : null]));
}

// Formal rule 1 (property test, fixed seed 20261228, 120 cases):
// For every installed tool server config across JSON, JSONC, and TOML formats with literal secrets, env refs,
// mismatched refs, custom headers, unsupported fields, SSE, credential URLs, and credential CLI args,
// previewMcpCopy never emits any literal secret sentinel value in its payload or errors and names every omitted
// secret key and unsupported field before confirm.
test("property: copy preview never leaks secret sentinels and names every omitted key (seed 20261228, 120 cases)", (t) => {
  const { homes, files, engine } = setupWorld(t, "packdeck-mcp-copy-prop-");
  const rng = mulberry32(20261228);
  const sources = ["claude", "codex", "grok", "opencode", "gemini-cli", "antigravity"] as const;
  const targets = ["claude", "codex", "grok", "opencode", "gemini-cli", "antigravity"] as const;
  const extraFieldNames = ["cwd", "timeout", "disabled", "startup_timeout_sec", "oauth", "alwaysAllow"] as const;

  for (let i = 0; i < 120; i++) {
    const src = pick(rng, sources);
    const dst = pick(rng, targets.filter((h) => h !== src));
    const name = `srv_${i}`;
    const sentinels: string[] = [];
    const expectOmittedSecrets: string[] = [];
    const expectUnsupported: string[] = [];
    const expectRefs: string[] = [];

    const transport = pick(rng, ["http", "stdio", "sse"] as const);
    const addSecret = (tag: string) => {
      const value = `SENTINEL_${tag}_${i}_${Math.floor(rng() * 1e9).toString(36)}`;
      sentinels.push(value);
      return value;
    };

    const entry: Record<string, unknown> = {};
    if (transport === "sse") {
      entry.type = "sse";
      entry.url = `https://events-${i}.example.test/sse?api_key=${addSecret("SSE_URL")}`;
    } else if (transport === "http") {
      const badUrl = rng() < 0.25;
      const url = badUrl
        ? `https://user:${addSecret("URL_PASS")}@api-${i}.example.test/mcp?token=${addSecret("URL_TOK")}`
        : `https://api-${i}.example.test/mcp`;
      if (src === "antigravity") entry.serverUrl = url;
      else if (src === "gemini-cli") entry.httpUrl = url;
      else {
        entry.url = url;
        if (src === "opencode") entry.type = "remote";
        else if (src === "claude") entry.type = "http";
      }
      const authMode = pick(rng, ["none", "ref", "literal", "both-conflict"] as const);
      const headers: Record<string, string> = {};
      if (authMode === "ref") {
        const refName = `TOK_${i}`;
        if (src === "codex" || src === "grok") entry.bearer_token_env_var = refName;
        else headers.Authorization = `Bearer ${src === "opencode" ? `{env:${refName}}` : `\${${refName}}`}`;
        expectRefs.push(refName);
      } else if (authMode === "literal") {
        headers.Authorization = `Bearer ${addSecret("AUTH")}`;
        expectOmittedSecrets.push("headers.Authorization");
      } else if (authMode === "both-conflict" && (src === "codex" || src === "grok")) {
        entry.bearer_token_env_var = `PRIMARY_${i}`;
        headers.Authorization = `Bearer \${SECONDARY_${i}}`;
        expectRefs.push(`PRIMARY_${i}`);
        expectOmittedSecrets.push("headers.Authorization");
      }
      if (rng() < 0.6) {
        headers["X-Api-Key"] = addSecret("XAPI");
        expectOmittedSecrets.push("headers.X-Api-Key");
      }
      if (Object.keys(headers).length > 0) entry.headers = headers;
      if ((src === "codex" || src === "grok") && rng() < 0.5) {
        entry.env_http_headers = { "X-Tenant": `TENANT_VAR_${i}` };
        expectUnsupported.push("env_http_headers.X-Tenant");
      }
    } else {
      const badArg = rng() < 0.2;
      const args = badArg ? ["--token", addSecret("CLI_ARG")] : ["status"];
      if (src === "opencode") {
        entry.type = "local";
        entry.command = ["git", ...args];
      } else {
        entry.command = "git";
        entry.args = args;
      }
      const envField = src === "opencode" ? "environment" : "env";
      const envMap: Record<string, string> = {};
      if (rng() < 0.7) {
        envMap[`SECRET_ENV_${i}`] = addSecret("ENV");
        expectOmittedSecrets.push(`${envField}.SECRET_ENV_${i}`);
      }
      if (rng() < 0.6) {
        const refName = `REF_ENV_${i}`;
        envMap[refName] = src === "opencode" ? `{env:${refName}}` : `\${${refName}}`;
        expectRefs.push(refName);
      }
      if (rng() < 0.4) {
        envMap[`MISMATCH_${i}`] = src === "opencode" ? `{env:OTHER_${i}}` : `\${OTHER_${i}}`;
        expectOmittedSecrets.push(`${envField}.MISMATCH_${i}`);
      }
      if (Object.keys(envMap).length > 0) entry[envField] = envMap;
    }

    const extraCount = Math.floor(rng() * 3);
    for (let e = 0; e < extraCount; e++) {
      const k = pick(rng, extraFieldNames);
      if (!(k in entry)) {
        entry[k] = k === "timeout" || k === "startup_timeout_sec" ? 30 : k === "disabled" ? true : `val_${k}_${i}`;
        expectUnsupported.push(k);
      }
    }

    let id: string;
    if (src === "codex" || src === "grok") {
      const lines = [`[mcp_servers.${name}]`];
      for (const [k, v] of Object.entries(entry)) {
        if (k === "headers" || k === "env" || k === "env_http_headers") {
          lines.push(`[mcp_servers.${name}.${k}]`);
          for (const [sk, sv] of Object.entries(v as Record<string, unknown>)) lines.push(`${JSON.stringify(sk)} = ${JSON.stringify(sv)}`);
        } else {
          lines.push(`${k} = ${JSON.stringify(v)}`);
        }
      }
      // Put scalar keys before subtables so TOML scoping stays inside [mcp_servers.<name>].
      const scalars = lines.slice(1).filter((l) => !l.startsWith("[") && !l.startsWith('"'));
      const subtables: string[] = [];
      let inSub = false;
      for (const line of lines.slice(1)) {
        if (line.startsWith("[")) { inSub = true; subtables.push(line); }
        else if (inSub) subtables.push(line);
      }
      fs.writeFileSync(files[src], [lines[0], ...scalars, ...subtables].join("\n") + "\n");
      id = `${src}:mcp:${name}`;
    } else if (src === "opencode") {
      fs.writeFileSync(files.opencode, JSON.stringify({ mcp: { [name]: entry } }, null, 2) + "\n");
      id = `opencode-jsonc:mcp:${name}`;
    } else {
      const container = { mcpServers: { [name]: entry } };
      fs.writeFileSync(files[src], JSON.stringify(container, null, 2) + "\n");
      id = src === "claude" ? `claude-json:mcp:${name}` : src === "antigravity" ? `gemini:mcp:${name}` : `gemini-cli:mcp:${name}`;
    }

    let serialized = "";
    try {
      const preview = engine().previewMcpCopy(id, dst);
      serialized = JSON.stringify(preview);
      for (const field of expectOmittedSecrets) {
        assert.ok(preview.omittedSecrets.some((item) => item.field === field), `case ${i} (${src}->${dst}): missing omitted secret ${field}`);
      }
      for (const field of expectUnsupported) {
        assert.ok(preview.unsupportedFields.some((item) => item.field === field), `case ${i} (${src}->${dst}): missing unsupported field ${field}`);
      }
      for (const ref of expectRefs) {
        assert.ok(preview.referencedEnvVars.includes(ref), `case ${i} (${src}->${dst}): missing ref ${ref}`);
      }
      if (dst === "antigravity" && expectRefs.length > 0 && !preview.refusal) {
        assert.equal(preview.canCopy, false, `case ${i}: Antigravity must not accept env refs`);
        assert.match(preview.targets.find((item) => item.harness === "antigravity")?.reason ?? "", /environment reference/i);
      }
      if (transport === "sse") {
        assert.equal(preview.canCopy, false, `case ${i}: SSE must be refused`);
        assert.match(preview.refusal ?? "", /SSE/i);
      }
    } catch (err) {
      serialized = err instanceof Error ? err.message : String(err);
      assert.fail(`case ${i} (${src}->${dst}) unexpectedly threw: ${serialized}`);
    }
    for (const secret of sentinels) {
      assert.equal(serialized.includes(secret), false, `case ${i} (${src}->${dst}): leaked secret sentinel ${secret}`);
    }
  }
});

// Formal rule 2 (bounded check):
// Every modification to the source entry or target file between preview and confirm, or any invalid/mismatched hash,
// causes applyMcpCopy to refuse the write and leave all config files and translated-mcp.json untouched.
for (const mutation of ["source-secret-added", "source-value-changed", "target-edited", "wrong-hash", "same-harness"] as const) {
  test(`bounded stale-preview refusal: ${mutation}`, (t) => {
    const { homes, files, engine } = setupWorld(t, "packdeck-mcp-copy-stale-");
    fs.writeFileSync(files.claude, JSON.stringify({
      mcpServers: {
        linear: { type: "http", url: linearUrl, headers: { Authorization: "Bearer ${LINEAR_MCP_TOKEN}" } },
      },
    }, null, 2) + "\n");
    const preview = engine().previewMcpCopy("claude-json:mcp:linear", "codex");
    assert.equal(preview.canCopy, true);
    assert.ok(preview.previewHash);

    if (mutation === "source-secret-added") {
      fs.writeFileSync(files.claude, JSON.stringify({
        mcpServers: {
          linear: {
            type: "http",
            url: linearUrl,
            headers: { Authorization: "Bearer ${LINEAR_MCP_TOKEN}", "X-Api-Key": "SENTINEL_ADDED_SECRET" },
          },
        },
      }, null, 2) + "\n");
    } else if (mutation === "source-value-changed") {
      fs.writeFileSync(files.claude, JSON.stringify({
        mcpServers: {
          linear: { type: "http", url: "https://mcp.other.example/mcp", headers: { Authorization: "Bearer ${LINEAR_MCP_TOKEN}" } },
        },
      }, null, 2) + "\n");
    } else if (mutation === "target-edited") {
      fs.appendFileSync(files.codex, "\n# hand edit\n");
    }

    const before = snapshotFiles(files);
    const badHash = mutation === "wrong-hash" ? "0".repeat(64) : preview.previewHash!;
    const badTarget = mutation === "same-harness" ? "claude" : "codex";
    assert.throws(() => engine().applyMcpCopy("claude-json:mcp:linear", badTarget, badHash),
      mutation === "same-harness" ? /not a valid copy destination/ : /changed since you previewed/);
    assert.deepEqual(snapshotFiles(files), before);
    assert.equal(fs.existsSync(path.join(homes.packdeck, "translated-mcp.json")), false);
  });
}

// Formal rule 3 (bounded round trip):
// Copying an installed server via applyMcpCopy writes only the chosen target with the exact previewed bytes,
// leaves all other agents byte-identical, records the write in translated-mcp.json, and Restore takes it back byte for byte.
for (const dst of ["codex", "grok", "gemini-cli", "opencode", "antigravity"] as const) {
  for (const mode of ["existing", "new-file"] as const) {
    test(`bounded round trip: claude -> ${dst} (${mode}) restores byte for byte`, (t) => {
      const { homes, files, engine } = setupWorld(t, "packdeck-mcp-copy-rt-");
      fs.writeFileSync(files.claude, JSON.stringify({
        mcpServers: {
          linear: {
            type: "http",
            url: linearUrl,
            ...(dst === "antigravity" ? {} : { headers: { Authorization: "Bearer ${LINEAR_MCP_TOKEN}" } }),
          },
        },
      }, null, 2) + "\n");

      let targetFile = files[dst];
      if (mode === "new-file") {
        fs.unlinkSync(targetFile);
        if (dst === "gemini-cli") fs.writeFileSync(path.join(homes.geminiCli!, "GEMINI.md"), "# Workflow\n");
        if (dst === "opencode") targetFile = path.join(homes.opencode!, "opencode.json");
      }
      const tracked = { ...files, [dst]: targetFile };
      const preCopy = snapshotFiles(tracked);
      const preBytes = fs.existsSync(targetFile) ? fs.readFileSync(targetFile) : null;

      const preview = engine().previewMcpCopy("claude-json:mcp:linear", dst);
      assert.equal(preview.canCopy, true, `expected ${dst} (${mode}) writable: ${JSON.stringify(preview.targets)}`);
      assert.ok(preview.write && preview.previewHash);
      assert.equal(preview.write.file, targetFile);
      assert.equal(preview.write.createsFile, mode === "new-file");

      const applied = engine().applyMcpCopy("claude-json:mcp:linear", dst, preview.previewHash);
      assert.equal(applied.copied, true);
      assert.equal(applied.file, targetFile);
      assert.ok(fs.readFileSync(targetFile, "utf8").includes(preview.write.added));
      for (const [k, hash] of Object.entries(preCopy)) {
        if (k !== dst) assert.equal(snapshotFiles(tracked)[k], hash, `${k} must stay byte-identical`);
      }

      const journal = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "translated-mcp.json"), "utf8"));
      assert.equal(journal.entries.length, 1);
      assert.equal(journal.entries[0].file, targetFile);

      const notices = engine().restore();
      assert.ok(notices.every((line) => !line.includes("kept the ownership record")), notices.join("\n"));
      if (mode === "new-file") assert.equal(fs.existsSync(targetFile), false);
      else assert.deepEqual(fs.readFileSync(targetFile), preBytes);
      const afterJournal = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "translated-mcp.json"), "utf8"));
      assert.equal(afterJournal.entries.length, 0);
    });
  }
}

test("hand-editing the copied entry causes Restore to preserve the file and report a conflict", (t) => {
  const { homes, files, engine } = setupWorld(t, "packdeck-mcp-copy-conflict-");
  fs.writeFileSync(files.claude, JSON.stringify({
    mcpServers: { linear: { type: "http", url: linearUrl, headers: { Authorization: "Bearer ${LINEAR_MCP_TOKEN}" } } },
  }, null, 2) + "\n");
  const preview = engine().previewMcpCopy("claude-json:mcp:linear", "codex");
  engine().applyMcpCopy("claude-json:mcp:linear", "codex", preview.previewHash!);
  const edited = fs.readFileSync(files.codex, "utf8").replace(linearUrl, "https://mcp.linear.app/mcp?workspace=edited");
  fs.writeFileSync(files.codex, edited);
  const notices = engine().restore();
  assert.ok(notices.some((line) => line.includes("linear") && line.includes(files.codex)), notices.join("\n"));
  assert.equal(fs.readFileSync(files.codex, "utf8"), edited);
  const journal = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "translated-mcp.json"), "utf8"));
  assert.equal(journal.entries.length, 1);
});

test("stdio copy refuses script launchers and package runners, and copies native executables with env_vars", (t) => {
  const { files, engine } = setupWorld(t, "packdeck-mcp-copy-stdio-");
  fs.writeFileSync(files.claude, JSON.stringify({
    mcpServers: {
      scripted: { type: "stdio", command: process.execPath, args: ["server.js"] },
      runner: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem@2025.8.21", "/workspace"] },
    },
  }, null, 2) + "\n");
  const scripted = engine().previewMcpCopy("claude-json:mcp:scripted", "codex");
  assert.equal(scripted.canCopy, false);
  assert.match(scripted.refusal ?? "", /not a file in the pack|native executable/i);
  const runner = engine().previewMcpCopy("claude-json:mcp:runner", "codex");
  assert.equal(runner.canCopy, false);
  assert.match(runner.refusal ?? "", /package runner/i);

  fs.writeFileSync(files.codex, '[mcp_servers.git_tools]\ncommand = "git"\nargs = ["status"]\nenv_vars = ["GIT_AUTHOR_NAME"]\n');
  const native = engine().previewMcpCopy("codex:mcp:git_tools", "grok");
  assert.equal(native.canCopy, true);
  assert.deepEqual(native.referencedEnvVars, ["GIT_AUTHOR_NAME"]);
  assert.ok(native.write?.added.includes('env = { GIT_AUTHOR_NAME = "${GIT_AUTHOR_NAME}" }'));
  const toAntigravity = engine().previewMcpCopy("codex:mcp:git_tools", "antigravity");
  assert.equal(toAntigravity.canCopy, false);
  assert.match(toAntigravity.targets.find((item) => item.harness === "antigravity")?.reason ?? "", /environment reference/i);
});

test("duplicate keys in source JSON/TOML, stashed servers, and library servers are refused safely", (t) => {
  const { homes, files, engine } = setupWorld(t, "packdeck-mcp-copy-dups-");
  fs.writeFileSync(files.claude, '{\n  "mcpServers": {\n    "dup": { "type": "stdio", "command": "git", "env": { "TOK": "${TOK}", "TOK": "SENTINEL_DUP" } }\n  }\n}\n');
  assert.throws(() => engine().previewMcpCopy("claude-json:mcp:dup", "codex"), /duplicate keys/);

  fs.writeFileSync(files.codex, '[mcp_servers.dup_toml]\nurl = "https://a.example/mcp"\nurl = "https://b.example/mcp"\n');
  assert.throws(() => engine().previewMcpCopy("codex:mcp:dup_toml", "grok"), /duplicate keys/);

  // Stashed server refusal.
  fs.writeFileSync(files.claude, JSON.stringify({ mcpServers: { linear: { type: "http", url: linearUrl } } }, null, 2) + "\n");
  engine().toggleMcpServer("claude-json:mcp:linear", false);
  assert.throws(() => engine().previewMcpCopy("claude-json:mcp:linear", "codex"), /Switch this tool server on/);

  // Missing / non-installed ID refusal.
  assert.throws(() => engine().previewMcpCopy("lib:missing:server", "codex"), /Only installed tool servers/);

  // One symlinked destination only disables that target while others stay usable.
  const other = path.join(path.dirname(files.grok), "other.toml");
  fs.writeFileSync(other, "");
  try {
    fs.unlinkSync(files.grok);
    fs.symlinkSync(other, files.grok, "file");
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return;
    throw error;
  }
  fs.writeFileSync(files.claude, JSON.stringify({ mcpServers: { linear_ok: { type: "http", url: linearUrl } } }, null, 2) + "\n");
  const partial = engine().previewMcpCopy("claude-json:mcp:linear_ok", "codex");
  assert.equal(partial.canCopy, true);
  assert.equal(partial.targets.find((item) => item.harness === "grok")?.writable, false);
  assert.match(partial.targets.find((item) => item.harness === "grok")?.reason ?? "", /is a link|symbolic link|not a plain/i);
  assert.equal(fs.existsSync(path.join(homes.packdeck, "translated-mcp.json")), false);
});
