import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { redactMcpArg } from "../src/mcp.ts";
import { entityAllowRoots } from "../src/paths.ts";
import { saveSettings } from "../src/store.ts";
import { linearUrl, translationSettings } from "./mcp-translate-fixture.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { lateReader } from "./windows-files.ts";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

// Deterministic mulberry32 PRNG so the property test reproduces identically on every run.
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
// For every installed tool server config across JSON, JSONC, and TOML formats with literal values, env refs
// (including Cursor ${env:NAME} and Gemini CLI $NAME), mismatched refs, custom headers, unsupported fields,
// legacy event-stream servers, credential URLs, key-like URL paths or unlisted query parameters, and
// credential CLI flags (both --flag=VALUE and --flag VALUE), previewMcpCopy never copies a plain env/header
// value, names every left-out value and unsupported setting, refuses credential URLs/flags without leaking
// values, and names any URL path/query/argument part that looks like a key before confirm.
test("property: copy preview guards secret values and names left-out, unsupported, and copied-as-key parts (seed 20261228, 120 cases)", (t) => {
  const { files, engine } = setupWorld(t, "packdeck-mcp-copy-prop-");
  const rng = mulberry32(20261228);
  const sources = ["claude", "codex", "grok", "opencode", "gemini-cli", "antigravity", "cursor"] as const;
  const jsonSources = ["claude", "opencode", "gemini-cli", "antigravity", "cursor"] as const;
  const tomlSources = ["codex", "grok"] as const;
  const targets = ["claude", "codex", "grok", "opencode", "gemini-cli", "antigravity"] as const;
  const extraFieldNames = ["cwd", "timeout", "disabled", "startup_timeout_sec", "oauth", "alwaysAllow"] as const;
  const transports = ["http", "stdio", "http", "stdio", "sse"] as const;
  const urlCases = ["clean", "cred-url", "path-key", "b64-path-key", "dotted-path-key", "query-key", "encoded-url-query", "encoded-url-token-query"] as const;
  const argCases = [
    "plain",
    "token-arg",
    "figma-flag",
    "pass-flag",
    "db-pass-flag",
    "pass-eq-flag",
    "opaque-arg",
    "b64-eq-arg",
    "dash-b64-eq",
    "url-flag-arg",
    "bare-url-arg",
    "conn-string-semi",
    "conn-string-space",
    "password-spaced",
    "dsn-user-pass",
    "account-key",
    "header-colon",
    "main-colon-key",
    "stdio-cmd-plain",
    "stdio-cmd-path",
  ] as const;

  const cursorFile = path.join(path.dirname(files.claude), ".cursor", "mcp.json");
  fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
  const sourceFiles = { ...files, cursor: cursorFile };
  let urlIdx = 0;
  let argIdx = 0;

  for (let i = 0; i < 120; i++) {
    const transport = transports[i % transports.length];
    let src: typeof sources[number];
    let urlCase: typeof urlCases[number] = "clean";
    let argCase: typeof argCases[number] = "plain";
    if (transport === "http") {
      const idx = urlIdx++;
      urlCase = urlCases[idx % urlCases.length];
      const pass = Math.floor(idx / urlCases.length);
      src = pass % 2 === 0 ? jsonSources[idx % jsonSources.length] : tomlSources[idx % tomlSources.length];
    } else if (transport === "stdio") {
      const idx = argIdx++;
      argCase = argCases[idx % argCases.length];
      const pass = Math.floor(idx / argCases.length);
      src = pass === 0 ? jsonSources[idx % jsonSources.length] : pass === 1 ? tomlSources[idx % tomlSources.length] : pick(rng, sources);
    } else {
      src = pick(rng, sources);
    }
    const dst = pick(rng, targets.filter((h) => h !== src));
    const name = `srv_${i}`;
    const hiddenSentinels: string[] = [];
    const expectLeftOut: string[] = [];
    const expectUnsupported: string[] = [];
    const expectRefs: string[] = [];
    const expectCopiedKeys: string[] = [];
    let expectRefused = false;

    const addSecret = (tag: string, hidden = true) => {
      const value = `SENTINEL_${tag}_${i}_${Math.floor(rng() * 1e9).toString(36)}`;
      if (hidden) hiddenSentinels.push(value);
      return value;
    };

    const refSyntax = (varName: string) => {
      if (src === "opencode") return `{env:${varName}}`;
      if (src === "cursor") return `\${env:${varName}}`;
      if (src === "gemini-cli") return `$${varName}`;
      return `\${${varName}}`;
    };

    const entry: Record<string, unknown> = {};
    if (transport === "sse") {
      entry.type = "sse";
      entry.url = `https://events-${i}.example.test/sse?api_key=${addSecret("SSE_URL")}`;
      expectRefused = true;
    } else if (transport === "http") {
      let url = `https://api-${i}.example.test/mcp`;
      if (urlCase === "cred-url") {
        url = `https://user:${addSecret("URL_PASS")}@api-${i}.example.test/mcp?token=${addSecret("URL_TOK")}`;
        expectRefused = true;
      } else if (urlCase === "path-key") {
        const keyPart = `a1b2c3d4e5f67890${i}xy`;
        url = `https://api-${i}.example.test/mcp/${keyPart}`;
        expectCopiedKeys.push("Address path part 2");
      } else if (urlCase === "b64-path-key") {
        const keyPart = "AbCdEfGhIjKlMnOp+q/r".replace("/", "%2F") + "==";
        url = `https://api-${i}.example.test/api/mcp/s/${keyPart}/mcp`;
        expectCopiedKeys.push("Address path part 4");
      } else if (urlCase === "dotted-path-key") {
        url = `https://api-${i}.example.test/mcp/part1.part2.abc${i}9876543`;
        expectCopiedKeys.push("Address path part 2");
      } else if (urlCase === "query-key") {
        const keyVal = `f9e8d7c6b5a43210${i}ab`;
        url = `https://api-${i}.example.test/mcp?p=${keyVal}`;
        expectCopiedKeys.push("Address parameter ?p");
      } else if (urlCase === "encoded-url-query") {
        url = `https://api-${i}.example.test/mcp?next=${encodeURIComponent(`https://other-${i}.example.test/mcp/a1b2c3d4e5f67890xy`)}`;
        expectCopiedKeys.push("Address parameter ?next address path part 2");
      } else if (urlCase === "encoded-url-token-query") {
        url = `https://api-${i}.example.test/mcp?next=${encodeURIComponent(`https://other-${i}.example.test/mcp?token=short_${i}`)}`;
        expectCopiedKeys.push("Address parameter ?next address parameter ?token");
      }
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
        else headers.Authorization = `Bearer ${refSyntax(refName)}`;
        expectRefs.push(refName);
      } else if (authMode === "literal") {
        headers.Authorization = `Bearer ${addSecret("AUTH")}`;
        expectLeftOut.push("headers.Authorization");
      } else if (authMode === "both-conflict" && (src === "codex" || src === "grok")) {
        entry.bearer_token_env_var = `PRIMARY_${i}`;
        headers.Authorization = `Bearer \${SECONDARY_${i}}`;
        expectRefs.push(`PRIMARY_${i}`);
        expectLeftOut.push("headers.Authorization");
      }
      if (rng() < 0.6) {
        headers["X-Api-Key"] = addSecret("XAPI");
        expectLeftOut.push("headers.X-Api-Key");
      }
      if (Object.keys(headers).length > 0) entry.headers = headers;
      if ((src === "codex" || src === "grok") && rng() < 0.5) {
        entry.env_http_headers = { "X-Tenant": `TENANT_VAR_${i}` };
        expectUnsupported.push("env_http_headers.X-Tenant");
      }
    } else {
      let args = ["status"];
      if (argCase === "token-arg") {
        args = ["--token", addSecret("CLI_ARG")];
        expectRefused = true;
      } else if (argCase === "figma-flag") {
        args = ["--figma-api-key", addSecret("FIGMA_KEY")];
        expectRefused = true;
      } else if (argCase === "pass-flag") {
        args = ["--pass", addSecret("PASS_ARG")];
        expectRefused = true;
      } else if (argCase === "db-pass-flag") {
        args = ["--db-pass", addSecret("DB_PASS_ARG")];
        expectRefused = true;
      } else if (argCase === "pass-eq-flag") {
        args = [`--pass=${addSecret("PASS_EQ_ARG")}`];
        expectRefused = true;
      } else if (argCase === "opaque-arg") {
        args = ["--workspace", `deadbeef0123456789abcd${i}`];
        expectCopiedKeys.push("Argument 2 after --workspace");
      } else if (argCase === "b64-eq-arg") {
        args = ["AbCdEfGhIjKlMnOp="];
        expectCopiedKeys.push("Argument 1");
      } else if (argCase === "dash-b64-eq") {
        args = ["-AbCdEfGhIjKl=="];
        expectCopiedKeys.push("Argument 1");
      } else if (argCase === "url-flag-arg") {
        args = [`--url=https://proxy-${i}.example.test/mcp/a1b2c3d4e5f67890xy`];
        expectCopiedKeys.push("Argument 1 (--url) address path part 2");
      } else if (argCase === "bare-url-arg") {
        args = [`https://proxy-${i}.example.test/mcp/a1b2c3d4e5f67890xy`];
        expectCopiedKeys.push("Argument 1 address path part 2");
      } else if (argCase === "conn-string-semi") {
        args = ["--connection-string", `Server=db.example;User Id=app;Password=pw_${i}`];
        expectCopiedKeys.push("Argument 2 after --connection-string");
      } else if (argCase === "conn-string-space") {
        args = [`host=db pass=pw_${i}`];
        expectCopiedKeys.push("Argument 1");
      } else if (argCase === "password-spaced") {
        args = [`password = pw_${i}`];
        expectCopiedKeys.push("Argument 1");
      } else if (argCase === "dsn-user-pass") {
        args = ["--dsn", `username:pw_${i}@tcp(localhost:3306)/mydb`];
        expectCopiedKeys.push("Argument 2 after --dsn");
      } else if (argCase === "account-key") {
        args = [`AccountName=a;AccountKey=ak_${i}`];
        expectCopiedKeys.push("Argument 1");
      } else if (argCase === "header-colon") {
        args = ["-H", `X-Api-Token: tok_${i}`];
        expectCopiedKeys.push("Argument 2 after -H");
      } else if (argCase === "main-colon-key") {
        args = ["main:AbCd1234EfGh5678"];
        expectCopiedKeys.push("Argument 1");
      } else if (argCase === "stdio-cmd-plain") {
        args = ["--stdio", `server --token tok_plain_${i}`];
        expectCopiedKeys.push("Argument 2 after --stdio");
      } else if (argCase === "stdio-cmd-path") {
        args = [`/usr/local/bin/my-server --api-key ak_path_${i}`];
        expectCopiedKeys.push("Argument 1");
      }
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
        expectLeftOut.push(`${envField}.SECRET_ENV_${i}`);
      }
      if (rng() < 0.6) {
        const refName = `REF_ENV_${i}`;
        envMap[refName] = refSyntax(refName);
        expectRefs.push(refName);
      }
      if (rng() < 0.4) {
        envMap[`MISMATCH_${i}`] = refSyntax(`OTHER_${i}`);
        expectLeftOut.push(`${envField}.MISMATCH_${i}`);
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
      const scalars = lines.slice(1).filter((l) => !l.startsWith("[") && !l.startsWith('"'));
      const subtables: string[] = [];
      let inSub = false;
      for (const line of lines.slice(1)) {
        if (line.startsWith("[")) { inSub = true; subtables.push(line); }
        else if (inSub) subtables.push(line);
      }
      fs.writeFileSync(sourceFiles[src], [lines[0], ...scalars, ...subtables].join("\n") + "\n");
      id = `${src}:mcp:${name}`;
    } else if (src === "opencode") {
      fs.writeFileSync(sourceFiles.opencode, JSON.stringify({ mcp: { [name]: entry } }, null, 2) + "\n");
      id = `opencode-jsonc:mcp:${name}`;
    } else {
      fs.writeFileSync(sourceFiles[src], JSON.stringify({ mcpServers: { [name]: entry } }, null, 2) + "\n");
      id = src === "claude" ? `claude-json:mcp:${name}` : src === "antigravity" ? `gemini:mcp:${name}` : src === "cursor" ? `cursor:mcp:${name}` : `gemini-cli:mcp:${name}`;
    }

    const preview = engine().previewMcpCopy(id, dst);
    const serialized = JSON.stringify(preview);
    for (const secret of hiddenSentinels) {
      assert.equal(serialized.includes(secret), false, `case ${i} (${src}->${dst}): leaked secret sentinel ${secret}`);
    }
    for (const field of expectLeftOut) {
      assert.ok(preview.valuesLeftOut.some((item) => item.field === field), `case ${i} (${src}->${dst}): missing left-out value ${field}`);
    }
    for (const field of expectUnsupported) {
      assert.ok(preview.settingsNotCopied.some((item) => item.field === field), `case ${i} (${src}->${dst}): missing unsupported setting ${field}`);
    }
    for (const ref of expectRefs) {
      assert.ok(preview.referencedEnvVars.includes(ref), `case ${i} (${src}->${dst}): missing ref ${ref}`);
    }
    for (const field of expectCopiedKeys) {
      assert.ok(preview.copiedAsWritten.some((item) => item.field === field), `case ${i} (${src}->${dst}): missing copied-as-key warning ${field}`);
    }
    if (expectRefused) {
      assert.equal(preview.canCopy, false, `case ${i} (${src}->${dst}): expected refusal`);
      assert.ok(preview.refusal, `case ${i}: missing refusal message`);
    } else if (dst === "antigravity" && expectRefs.length > 0) {
      assert.equal(preview.canCopy, false, `case ${i}: Antigravity must not accept env refs`);
      assert.match(preview.targets.find((item) => item.harness === "antigravity")?.reason ?? "", /environment variables/i);
    }
    assert.doesNotMatch(serialized, /standalone translator|by the translator|the journal already owns|never shown or copied/i);
  }
});

test("Cursor ${env:NAME} and Gemini CLI $NAME references carry over, $NAME is left out for other agents, and --figma-api-key refuses while harmless flags pass", (t) => {
  const { root, files, engine } = setupWorld(t, "packdeck-mcp-copy-refs-");
  const cursorFile = path.join(root, ".cursor", "mcp.json");
  fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
  fs.writeFileSync(cursorFile, JSON.stringify({
    mcpServers: {
      linear_cursor: {
        type: "http",
        url: linearUrl,
        headers: { Authorization: "Bearer ${env:CURSOR_LINEAR_TOKEN}" },
      },
    },
  }, null, 2) + "\n");
  const fromCursor = engine().previewMcpCopy("cursor:mcp:linear_cursor", "codex");
  assert.equal(fromCursor.canCopy, true);
  assert.deepEqual(fromCursor.referencedEnvVars, ["CURSOR_LINEAR_TOKEN"]);
  assert.equal(fromCursor.valuesLeftOut.length, 0);
  assert.match(fromCursor.write?.added ?? "", /bearer_token_env_var = "CURSOR_LINEAR_TOKEN"/);

  fs.writeFileSync(files["gemini-cli"], JSON.stringify({
    mcpServers: {
      linear_gemini: {
        httpUrl: linearUrl,
        headers: { Authorization: "Bearer $GEMINI_LINEAR_TOKEN" },
      },
    },
  }, null, 2) + "\n");
  const fromGemini = engine().previewMcpCopy("gemini-cli:mcp:linear_gemini", "grok");
  assert.equal(fromGemini.canCopy, true);
  assert.deepEqual(fromGemini.referencedEnvVars, ["GEMINI_LINEAR_TOKEN"]);
  assert.equal(fromGemini.valuesLeftOut.length, 0);
  assert.match(fromGemini.write?.added ?? "", /bearer_token_env_var = "GEMINI_LINEAR_TOKEN"/);

  // $NAME in Claude Code or Codex is treated as a plain value, never as a variable reference.
  fs.writeFileSync(files.claude, JSON.stringify({
    mcpServers: {
      dollar_secret: {
        type: "http",
        url: linearUrl,
        headers: { Authorization: "Bearer $ample_Value9" },
      },
      dollar_env: {
        type: "stdio",
        command: "git",
        env: { ample_Value9: "$ample_Value9" },
      },
      harmless_flags: {
        type: "stdio",
        command: "git",
        args: ["--max-tokens", "4096", "--key-file", "/tmp/k", "--keyspace", "ns", "--allow-private-network", "true", "--api-key", "--verbose"],
      },
      ordinary_values: {
        type: "stdio",
        command: "git",
        args: [
          "--repo", "my-org/my-repo",
          "--tz", "Europe/London",
          "--mime", "application/json",
          "--model", "openai/gpt-4o-mini",
          "docs/projects/reports",
          "--host", "db1.internal.example.com",
          "/Users/me/Library/Application Support/Claude/Project2024",
          "/Volumes/Backup Disk/Reports-2024/notes",
          "/Users/me/My - Notes/file.txt",
          "my-server --port 3306",
        ],
      },
      key_file_paths: {
        type: "stdio",
        command: "git",
        args: ["--credentials", "/path/creds.json", "--key", "~/.ssh/id_rsa", "--ssh-key", "/home/me/.ssh/id_ed25519", "--tls-key", "./certs/server.key"],
      },
      docs_path_url: {
        type: "http",
        url: "https://api.example.test/s/documentation",
      },
      dash_token: { type: "stdio", command: "git", args: ["--token", "-AbCdEfGhIjKl=="] },
      figma: { type: "stdio", command: "git", args: ["--figma-api-key", "figd_secret_1234"] },
    },
  }, null, 2) + "\n");
  const dollarHeader = engine().previewMcpCopy("claude-json:mcp:dollar_secret", "codex");
  assert.equal(dollarHeader.canCopy, true);
  assert.deepEqual(dollarHeader.referencedEnvVars, []);
  assert.deepEqual(dollarHeader.valuesLeftOut.map((item) => item.field), ["headers.Authorization"]);
  assert.equal(JSON.stringify(dollarHeader).includes("ample_Value9"), false);

  const dollarEnv = engine().previewMcpCopy("claude-json:mcp:dollar_env", "codex");
  assert.equal(dollarEnv.canCopy, true);
  assert.deepEqual(dollarEnv.referencedEnvVars, []);
  assert.deepEqual(dollarEnv.valuesLeftOut.map((item) => item.field), ["env.ample_Value9"]);

  assert.equal(redactMcpArg("4096", "--max-tokens"), "4096");
  assert.equal(redactMcpArg("/tmp/k", "--key-file"), "/tmp/k");
  assert.equal(redactMcpArg("ns", "--keyspace"), "ns");
  assert.equal(redactMcpArg("true", "--allow-private-network"), "true");
  assert.equal(redactMcpArg("--verbose", "--api-key"), "--verbose");
  const harmless = engine().previewMcpCopy("claude-json:mcp:harmless_flags", "codex");
  assert.equal(harmless.canCopy, true);

  const ordinary = engine().previewMcpCopy("claude-json:mcp:ordinary_values", "codex");
  assert.equal(ordinary.canCopy, true);
  assert.deepEqual(ordinary.copiedAsWritten, []);

  assert.equal(redactMcpArg("/path/creds.json", "--credentials"), "/path/creds.json");
  assert.equal(redactMcpArg("~/.ssh/id_rsa", "--key"), "~/.ssh/id_rsa");
  assert.equal(redactMcpArg("/home/me/.ssh/id_ed25519", "--ssh-key"), "/home/me/.ssh/id_ed25519");
  assert.equal(redactMcpArg("./certs/server.key", "--tls-key"), "./certs/server.key");
  const keyFilePaths = engine().previewMcpCopy("claude-json:mcp:key_file_paths", "codex");
  assert.equal(keyFilePaths.canCopy, true);
  assert.deepEqual(keyFilePaths.copiedAsWritten.map((item) => item.field), [
    "Argument 2 after --credentials",
    "Argument 4 after --key",
    "Argument 6 after --ssh-key",
    "Argument 8 after --tls-key",
  ]);

  const docsUrl = engine().previewMcpCopy("claude-json:mcp:docs_path_url", "codex");
  assert.equal(docsUrl.canCopy, true);
  assert.deepEqual(docsUrl.copiedAsWritten, []);

  assert.equal(redactMcpArg("-AbCdEfGhIjKl==", "--token"), "(value hidden)");
  assert.equal(redactMcpArg("-secret_tok_1234", "--api-key"), "(value hidden)");
  assert.equal(redactMcpArg("--123secret", "--password"), "(value hidden)");
  assert.equal(redactMcpArg("pw_value", "--pass"), "(value hidden)");
  assert.equal(redactMcpArg("pw_value", "--db-pass"), "(value hidden)");
  assert.equal(redactMcpArg("--pass=pw_value"), "--pass=(value hidden)");
  assert.equal(redactMcpArg("--db-pass=pw_value"), "--db-pass=(value hidden)");
  const dashToken = engine().previewMcpCopy("claude-json:mcp:dash_token", "codex");
  assert.equal(dashToken.canCopy, false);
  assert.equal(JSON.stringify(dashToken).includes("-AbCdEfGhIjKl=="), false);

  assert.equal(redactMcpArg("figd_secret_1234", "--figma-api-key"), "(value hidden)");
  assert.equal(redactMcpArg("--figma-api-key=figd_secret_1234"), "--figma-api-key=(value hidden)");
  const figma = engine().previewMcpCopy("claude-json:mcp:figma", "codex");
  assert.equal(figma.canCopy, false);
  assert.equal(JSON.stringify(figma).includes("figd_secret_1234"), false);
});

// Formal rule 2 (bounded check over every source field added, changed, and removed, plus target edits and bad hashes):
// Every modification to the source entry or target file between preview and confirm refuses the write and leaves
// all config files and translated-mcp.json untouched.
test("bounded stale-preview refusal: every source field added, changed, or removed, plus target edits and bad hashes", (t) => {
  const { homes, files, engine } = setupWorld(t, "packdeck-mcp-copy-stale-");
  const baseEntry: Record<string, unknown> = {
    type: "http",
    url: linearUrl,
    headers: { Authorization: "Bearer ${LINEAR_MCP_TOKEN}" },
    cwd: "/workspace/a",
    timeout: 30,
    disabled: false,
  };
  const mutations: Array<{ label: string; entry: Record<string, unknown>; targetAppend?: string; hash?: string }> = [];
  const fieldValues: Record<string, [unknown, unknown]> = {
    type: ["http", "streamable-http"],
    url: [linearUrl, "https://mcp.other.example/mcp"],
    headers: [{ Authorization: "Bearer ${LINEAR_MCP_TOKEN}", "X-Api-Key": "SENTINEL_ADDED" }, { Authorization: "Bearer ${OTHER_TOKEN}" }],
    cwd: ["/workspace/a", "/workspace/b"],
    timeout: [30, 60],
    disabled: [false, true],
  };
  for (const field of Object.keys(fieldValues)) {
    const [, changed] = fieldValues[field];
    const without = { ...baseEntry };
    delete without[field];
    mutations.push({ label: `remove ${field}`, entry: without });
    mutations.push({ label: `change ${field}`, entry: { ...baseEntry, [field]: changed } });
  }
  mutations.push({ label: "add env", entry: { ...baseEntry, env: { EXTRA: "SENTINEL_EXTRA" } } });
  mutations.push({ label: "add oauth", entry: { ...baseEntry, oauth: { clientId: "x" } } });
  mutations.push({ label: "target append", entry: baseEntry, targetAppend: "\n# concurrent edit\n" });
  mutations.push({ label: "wrong hash", entry: baseEntry, hash: "0".repeat(64) });
  mutations.push({ label: "malformed hash", entry: baseEntry, hash: "not-a-hash" });

  const initialCodex = fs.readFileSync(files.codex, "utf8");
  for (const mut of mutations) {
    fs.writeFileSync(files.codex, initialCodex);
    fs.writeFileSync(files.claude, JSON.stringify({ mcpServers: { linear: baseEntry } }, null, 2) + "\n");
    const preview = engine().previewMcpCopy("claude-json:mcp:linear", "codex");
    assert.equal(preview.canCopy, true, mut.label);
    assert.ok(preview.previewHash, mut.label);

    fs.writeFileSync(files.claude, JSON.stringify({ mcpServers: { linear: mut.entry } }, null, 2) + "\n");
    if (mut.targetAppend) fs.appendFileSync(files.codex, mut.targetAppend);
    const before = snapshotFiles(files);
    assert.throws(
      () => engine().applyMcpCopy("claude-json:mcp:linear", "codex", mut.hash ?? preview.previewHash!),
      mut.hash === "not-a-hash" ? /64-character/ : /changed since you previewed|cannot copy|not writable|not a valid|Cannot copy/i,
      mut.label,
    );
    assert.deepEqual(snapshotFiles(files), before, mut.label);
    assert.equal(fs.existsSync(path.join(homes.packdeck, "translated-mcp.json")), false, mut.label);
  }
});

test("bounded stale-preview refusal: local server command, args, env, env_vars, and replaced program bytes", (t) => {
  const { root, homes, files, engine } = setupWorld(t, "packdeck-mcp-copy-stale-local-");
  const templateExe = process.platform === "win32"
    ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe")
    : "/usr/bin/true";
  const exe = path.join(root, process.platform === "win32" ? "tool-a.exe" : "tool-a");
  const exe2 = path.join(root, process.platform === "win32" ? "tool-b.exe" : "tool-b");
  fs.copyFileSync(templateExe, exe);
  fs.copyFileSync(templateExe, exe2);
  if (process.platform !== "win32") {
    fs.chmodSync(exe, 0o755);
    fs.chmodSync(exe2, 0o755);
  }
  const baseEntry = { command: exe, args: ["--mode", "read"], env: { LOG_LEVEL: "info" }, env_vars: ["GIT_AUTHOR_NAME"] };
  const cases: Array<{ label: string; entry: Record<string, unknown>; replaceExe?: boolean }> = [
    { label: "change command", entry: { ...baseEntry, command: exe2 } },
    { label: "change args", entry: { ...baseEntry, args: ["--mode", "write"] } },
    { label: "change env", entry: { ...baseEntry, env: { LOG_LEVEL: "debug" } } },
    { label: "change env_vars", entry: { ...baseEntry, env_vars: ["GIT_COMMITTER_NAME"] } },
    { label: "replace program bytes", entry: baseEntry, replaceExe: true },
  ];
  for (const item of cases) {
    fs.copyFileSync(templateExe, exe);
    if (process.platform !== "win32") fs.chmodSync(exe, 0o755);
    fs.writeFileSync(files.codex, [
      "[mcp_servers.local_tool]",
      `command = ${JSON.stringify(baseEntry.command)}`,
      `args = ${JSON.stringify(baseEntry.args)}`,
      `env_vars = ${JSON.stringify(baseEntry.env_vars)}`,
      "[mcp_servers.local_tool.env]",
      `LOG_LEVEL = ${JSON.stringify(baseEntry.env.LOG_LEVEL)}`,
    ].join("\n") + "\n");
    const preview = engine().previewMcpCopy("codex:mcp:local_tool", "grok");
    assert.equal(preview.canCopy, true, item.label);
    fs.writeFileSync(files.codex, [
      "[mcp_servers.local_tool]",
      `command = ${JSON.stringify(item.entry.command)}`,
      `args = ${JSON.stringify(item.entry.args)}`,
      `env_vars = ${JSON.stringify(item.entry.env_vars)}`,
      "[mcp_servers.local_tool.env]",
      `LOG_LEVEL = ${JSON.stringify((item.entry.env as Record<string, string>).LOG_LEVEL)}`,
    ].join("\n") + "\n");
    if (item.replaceExe) fs.appendFileSync(exe, Buffer.from([0]));
    const before = snapshotFiles(files);
    assert.throws(
      () => engine().applyMcpCopy("codex:mcp:local_tool", "grok", preview.previewHash!),
      /changed since you previewed|installed MCP program changed|preview it again/i,
      item.label,
    );
    assert.deepEqual(snapshotFiles(files), before, item.label);
    assert.equal(fs.existsSync(path.join(homes.packdeck, "translated-mcp.json")), false, item.label);
  }
});

// Intent: a virus scanner reading settings Packdeck just wrote must not stop a copy of a server they hold on Windows.
for (const step of ["preview", "confirm"] as const) test(`a server in settings Packdeck just wrote can be copied when a program closes them during the ${step}`, (t) => {
  const { homes, files } = translationSettings(scratchFolder(t, "packdeck-mcp-copy-late-"));
  fs.appendFileSync(files.codex, `\r\n[mcp_servers.linear]\r\nurl = "${linearUrl}"\r\n`);
  const close = lateReader(t, (place) => path.dirname(place) === path.dirname(files.claude) && place.endsWith(".tmp"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  engine.applyMcpCopy("codex:mcp:linear", "claude", engine.previewMcpCopy("codex:mcp:linear", "claude").previewHash!);

  const { fstatSync, lstatSync, readSync } = fs;
  let armed = step === "preview";
  t.mock.method(fs, "readSync", (...args: Parameters<typeof fs.readSync>) => {
    if (armed && fstatSync(args[0]).ino === lstatSync(files.claude).ino) {
      armed = false;
      close(files.claude);
    }
    return readSync(...args);
  });
  const preview = engine.previewMcpCopy("claude-json:mcp:linear", "grok");
  assert.equal(preview.canCopy, true);
  if (step === "confirm") armed = true;
  engine.applyMcpCopy("claude-json:mcp:linear", "grok", preview.previewHash!);
  assert.equal(armed, false, "the program closed the settings while Packdeck read them");
  assert.ok(fs.readFileSync(files.grok, "utf8").includes(preview.write!.added));
});

test("copying back to the server's own agent is refused", (t) => {
  const { files, engine } = setupWorld(t, "packdeck-mcp-copy-same-");
  fs.writeFileSync(files.claude, JSON.stringify({ mcpServers: { linear: { type: "http", url: linearUrl } } }, null, 2) + "\n");
  const preview = engine().previewMcpCopy("claude-json:mcp:linear", "codex");
  assert.throws(() => engine().applyMcpCopy("claude-json:mcp:linear", "claude", preview.previewHash!), /not a valid copy destination/);
});

// Formal rule 3 (bounded round trip):
// Copying an installed server via applyMcpCopy writes only the chosen target with the exact previewed bytes,
// leaves all other agents byte-identical, records the write in translated-mcp.json, and Restore takes it back byte for byte,
// for all agents or for the chosen agent alone. Restore for one agent leaves a copy in another agent, and its record, as they are.
for (const dst of ["codex", "grok", "gemini-cli", "opencode", "antigravity"] as const) {
  for (const mode of ["existing", "new-file"] as const) for (const scope of [{ kind: "all" }, { kind: "agent", agent: dst }] as const) {
    test(`bounded round trip: claude -> ${dst} (${mode}) restores byte for byte with Restore for ${scope.kind === "all" ? "all agents" : `${dst} alone`}`, (t) => {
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

      const other = dst === "codex" ? "grok" : "codex";
      const otherBytes = fs.readFileSync(files[other]);
      engine().applyMcpCopy("claude-json:mcp:linear", other, engine().previewMcpCopy("claude-json:mcp:linear", other).previewHash!);
      const otherCopied = fs.readFileSync(files[other]);
      assert.notDeepEqual(otherCopied, otherBytes);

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
      assert.equal(applied.file, targetFile);
      assert.ok(fs.readFileSync(targetFile, "utf8").includes(preview.write.added));
      for (const [k, hash] of Object.entries(preCopy)) {
        if (k !== dst) assert.equal(snapshotFiles(tracked)[k], hash, `${k} must stay byte-identical`);
      }

      const recorded = () => JSON.parse(fs.readFileSync(path.join(homes.packdeck, "translated-mcp.json"), "utf8")).entries.map((entry: { file: string }) => entry.file);
      assert.deepEqual(recorded(), [files[other], targetFile]);

      const notices = engine().restore(false, { scope });
      assert.ok(notices.every((line) => !line.includes("kept the ownership record")), notices.join("\n"));
      if (mode === "new-file") assert.equal(fs.existsSync(targetFile), false);
      else assert.deepEqual(fs.readFileSync(targetFile), preBytes);
      assert.deepEqual(fs.readFileSync(files[other]), scope.kind === "all" ? otherBytes : otherCopied);
      assert.deepEqual(recorded(), scope.kind === "all" ? [] : [files[other]]);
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

test("stdio copy refuses script launchers and package runners, and copies and restores a local executable with env_vars", (t) => {
  const { homes, files, engine } = setupWorld(t, "packdeck-mcp-copy-stdio-");
  fs.writeFileSync(files.claude, JSON.stringify({
    mcpServers: {
      scripted: { type: "stdio", command: process.execPath, args: ["server.js"] },
      runner: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"] },
      non_opt_in: { type: "stdio", command: "npm", args: ["exec", "@modelcontextprotocol/server-filesystem"] },
      missing_bin: { type: "stdio", command: "packdeck-nonexistent-mcp-bin", args: [] },
      ...(process.platform === "win32" ? {} : {
        wrapped: { type: "stdio", command: "env", args: ["git", "status"] },
        wrapped_npx: { type: "stdio", command: "env", args: ["npx", "@modelcontextprotocol/server-filesystem"] },
      }),
    },
  }, null, 2) + "\n");
  const scripted = engine().previewMcpCopy("claude-json:mcp:scripted", "codex");
  assert.equal(scripted.canCopy, false);
  assert.match(scripted.refusal ?? "", /^This server runs .* with a script or option instead of an installed program/i);
  const runner = engine().previewMcpCopy("claude-json:mcp:runner", "codex");
  assert.equal(runner.canCopy, false);
  if (process.platform === "win32") {
    assert.match(runner.refusal ?? "", /^This server starts through npx, which downloads code each time and cannot be copied even with Allow package runners turned on\./i);
  } else {
    assert.match(runner.refusal ?? "", /^This server starts through the package runner npx, which downloads code each time\. To copy it, turn on Allow package runners in Settings and pin an exact package version/i);
  }
  const nonOptIn = engine().previewMcpCopy("claude-json:mcp:non_opt_in", "codex");
  assert.equal(nonOptIn.canCopy, false);
  assert.match(nonOptIn.refusal ?? "", /^This server starts through npm exec, which downloads code each time and cannot be copied even with Allow package runners turned on\./i);
  const missing = engine().previewMcpCopy("claude-json:mcp:missing_bin", "codex");
  assert.equal(missing.canCopy, false);
  assert.equal(missing.refusal, "This server runs a program that is not installed on this computer, so it cannot be copied here.");
  if (process.platform !== "win32") {
    const wrapped = engine().previewMcpCopy("claude-json:mcp:wrapped", "codex");
    assert.equal(wrapped.canCopy, false);
    assert.match(wrapped.refusal ?? "", /^This server starts through the wrapper env instead of naming its program directly, so it cannot be copied here\.$/i);
    const wrappedNpx = engine().previewMcpCopy("claude-json:mcp:wrapped_npx", "codex");
    assert.equal(wrappedNpx.canCopy, false);
    assert.match(wrappedNpx.refusal ?? "", /^This server starts through npx, which downloads code each time and cannot be copied even with Allow package runners turned on\./i);
  }
  saveSettings(homes.packdeck, { singleSkillSwitch: "off", packageRunners: "on" });
  const unpinned = engine().previewMcpCopy("claude-json:mcp:runner", "codex");
  assert.equal(unpinned.canCopy, false);
  assert.equal(unpinned.refusal, "This server starts through npx with unpinned package @modelcontextprotocol/server-filesystem; pin an exact version such as name@1.2.3.");
  saveSettings(homes.packdeck, { singleSkillSwitch: "off" });

  fs.writeFileSync(files.codex, '[mcp_servers.git_tools]\ncommand = "git"\nargs = ["status"]\nenv_vars = ["GIT_AUTHOR_NAME"]\n');
  const preGrok = fs.readFileSync(files.grok);
  const native = engine().previewMcpCopy("codex:mcp:git_tools", "grok");
  assert.equal(native.canCopy, true);
  assert.deepEqual(native.referencedEnvVars, ["GIT_AUTHOR_NAME"]);
  assert.ok(native.write?.added.includes('env = { GIT_AUTHOR_NAME = "${GIT_AUTHOR_NAME}" }'));
  const toAntigravity = engine().previewMcpCopy("codex:mcp:git_tools", "antigravity");
  assert.equal(toAntigravity.canCopy, false);
  assert.match(toAntigravity.targets.find((item) => item.harness === "antigravity")?.reason ?? "", /environment variables/i);

  // Confirm copy and verify Restore puts grok back byte for byte.
  engine().applyMcpCopy("codex:mcp:git_tools", "grok", native.previewHash!);
  assert.ok(fs.readFileSync(files.grok, "utf8").includes("[mcp_servers.git_tools]"));
  const notices = engine().restore();
  assert.ok(notices.every((line) => !line.includes("kept the ownership record")), notices.join("\n"));
  assert.deepEqual(fs.readFileSync(files.grok), preGrok);
  const journal = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "translated-mcp.json"), "utf8"));
  assert.equal(journal.entries.length, 0);
});

test("duplicate keys in source JSON/TOML, stashed servers, library servers, and symlinked targets are refused safely", (t) => {
  const { homes, files, engine } = setupWorld(t, "packdeck-mcp-copy-dups-");
  fs.writeFileSync(files.claude, '{\n  "mcpServers": {\n    "dup": { "type": "stdio", "command": "git", "env": { "TOK": "${TOK}", "TOK": "SENTINEL_DUP" } }\n  }\n}\n');
  assert.throws(() => engine().previewMcpCopy("claude-json:mcp:dup", "codex"), /duplicate keys/);

  fs.writeFileSync(files.codex, '[mcp_servers.dup_toml]\nurl = "https://a.example/mcp"\nurl = "https://b.example/mcp"\n');
  assert.throws(() => engine().previewMcpCopy("codex:mcp:dup_toml", "grok"), /duplicate keys/);

  fs.writeFileSync(files.claude, JSON.stringify({ mcpServers: { linear: { type: "http", url: linearUrl } } }, null, 2) + "\n");
  engine().toggleMcpServer("claude-json:mcp:linear", false);
  assert.throws(() => engine().previewMcpCopy("claude-json:mcp:linear", "codex"), /Switch this tool server on/);

  assert.throws(() => engine().previewMcpCopy("lib:missing:server", "codex"), /Only installed tool servers/);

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
