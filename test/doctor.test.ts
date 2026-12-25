import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { overlapFindings, plaintextSecretFields, runDoctor, type DoctorReport } from "../src/doctor.ts";
import { defaultHomes } from "../src/paths.ts";
import { canLinkFiles } from "./link-swap.ts";

// Intent: the goal "read-only packdeck doctor that flags plaintext MCP keys (never printing values), broken
// links, config drift and overlapping skill descriptions, without editing settings".
const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));

const GITHUB_TOKEN = "ghp_9fQ2LmXk81ZrTb4VuWc70HdEoNa35YsPjRtK";
// Joined at run time: GitHub push protection refuses a Slack-shaped literal in source, even a made-up one.
const SLACK_TOKEN = ["xoxb", "1234567890", "abcdefghijKLMNOP"].join("-");
const BEARER = "Qm7vN2xLp9TrWz4HcB8dKf31Ye";
const CLI_KEY = "tvly-Zr8Kq2Nm5Vb7Xc1Wd4Hs9Jt3";
const URL_KEY = "Pw8Rm3Ls6Cx1Bn5Vk9Qz2Td7";
const CODEX_KEY = "cx-live-Hb4Jn8Mq2Ws6Zt1Lp5Xe9Rk3";
const CLIENT_SECRET = "Yq3Lm9Xv2Bn7Tc5Kd1Wf8Hz4";
const DB_PASSWORD = "Rf6Gt2Nh8Jk4Lm1Pq9Sv3";
const BEARER_TOKEN = "Zx5Cv1Bn9Mq3Wr7Ty2Ui6";
const RELAY_TOKEN = "Jw4Hs8Kd2Pf6Lq1Mz5Rb9";
const VAULT_SECRET = "Ue7Nc3Gx9Td5Ya1Wk6Ps2";
const PLANTED = [GITHUB_TOKEN, SLACK_TOKEN, BEARER, CLI_KEY, URL_KEY, CODEX_KEY, CLIENT_SECRET, DB_PASSWORD, BEARER_TOKEN, RELAY_TOKEN, VAULT_SECRET];

function scratch(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-doctor-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function skill(root: string, name: string, description: string, body = "Steps.\n"): string {
  const dir = path.join(root, name);
  write(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n${body}`);
  return dir;
}

// Omit NODE_COMPILE_CACHE and NODE_DISABLE_COMPILE_CACHE so src/bin.js exercises its own cache bootstrap even under test/run-tests.mjs.
function runBin(home: string, argv: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [bin, ...argv], {
    env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, ...extraEnv },
    encoding: "utf8",
    timeout: 30_000,
  });
}

function cli(home: string, args: string[]) {
  return runBin(home, ["doctor", ...args]);
}

// Every file, folder and link under the home, with mtime and each file's bytes hashed.
function digest(dir: string): string {
  const rows: string[] = [];
  const walk = (current: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.lstatSync(full, { bigint: true });
      const rel = path.relative(dir, full);
      if (stat.isSymbolicLink()) rows.push(`l ${rel} ${fs.readlinkSync(full)}`);
      else if (stat.isDirectory()) {
        rows.push(`d ${rel} ${stat.mtimeNs}`);
        walk(full);
      } else rows.push(`f ${rel} ${stat.mode} ${stat.mtimeNs} ${createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`);
    }
  };
  walk(dir);
  return rows.join("\n");
}

// .claude.json is written in a dotfiles folder and linked into the home, as dotfile managers keep it, where the account
// can link files. Codex's config.toml uses each way TOML spells a nested table: dotted keys, a [table] header and an
// inline table.
function plantConfigs(t: TestContext, home: string): void {
  const claudeConfig = path.join(home, ".claude.json");
  const linked = canLinkFiles(t, home);
  const written = linked ? path.join(home, "dotfiles", "claude.json") : claudeConfig;
  write(written, JSON.stringify({
    mcpServers: {
      github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_PERSONAL_ACCESS_TOKEN: GITHUB_TOKEN, GITHUB_API_URL: "https://api.github.com" } },
      docs: { type: "http", url: `https://docs.example.com/mcp?theme=dark&api_key=${URL_KEY}`, headers: { Authorization: `Bearer ${BEARER}` } },
      safe: { command: "node", args: ["server.js"], env: { OPENAI_API_KEY: "${OPENAI_API_KEY}", SERVICE_KEY_FILE: "/home/me/.keys/service.json" }, headers: { Authorization: "Bearer ${DOCS_TOKEN}" } },
      store: { command: "node", args: ["store.js"], env: { DATABASE_URL: `postgres://app:${DB_PASSWORD}@db.internal:5432/app` } },
    },
  }));
  if (linked) fs.symlinkSync(written, claudeConfig, "file");
  write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({
    mcpServers: {
      search: { command: "node", args: ["search.js", "--api-key", CLI_KEY], env: { SLACK_NOTE: SLACK_TOKEN } },
      crm: { url: "https://crm.example.com/mcp", auth: { CLIENT_ID: "crm-desktop", CLIENT_SECRET } },
    },
  }));
  write(path.join(home, ".codex", "config.toml"), `model = "gpt-5"\nmcp_servers.relay.command = "relay-mcp"\nmcp_servers.relay.env.RELAY_TOKEN = "${RELAY_TOKEN}"\n\n[mcp_servers.vault]\ncommand = "vault-mcp"\n\n[mcp_servers.vault.oauth]\nclient_id = "vault-desktop"\nclient_secret = "${VAULT_SECRET}"\n\n[mcp_servers.billing]\ncommand = "billing-mcp"\nargs = ["--token=${CODEX_KEY}"]\n\n[mcp_servers.billing.env]\nBILLING_SECRET = "${"$"}{BILLING_SECRET}"\n\n[mcp_servers.ledger]\nurl = "https://ledger.example.com/mcp"\nbearer_token = "${BEARER_TOKEN}"\n\n[mcp_servers.audit]\nurl = "https://audit.example.com/mcp"\nbearer_token_env_var = "AUDIT_TOKEN"\nenv_http_headers = { "X-Api-Key" = "AUDIT_KEY" }\n`);
}

test("doctor names each plaintext MCP credential's field and prints none of the values", (t) => {
  const home = scratch(t);
  plantConfigs(t, home);
  for (const args of [[], ["--json"]]) {
    const result = cli(home, args);
    assert.equal(result.status, 0, result.stderr);
    for (const value of PLANTED) {
      assert.equal(result.stdout.includes(value), false, `stdout leaked a value for ${args.join(" ") || "text"}`);
      assert.equal(result.stderr.includes(value), false);
    }
  }
  const report = JSON.parse(cli(home, ["--json"]).stdout) as DoctorReport;
  const secrets = report.findings.filter((finding) => finding.kind === "secret").map((finding) => `${finding.server}:${finding.field}`).sort();
  assert.deepEqual(secrets, [
    "billing:args[0] (--token)",
    "crm:auth.CLIENT_SECRET",
    "docs:headers.Authorization",
    "docs:url (query api_key)",
    "github:env.GITHUB_PERSONAL_ACCESS_TOKEN",
    "ledger:bearer_token",
    "relay:env.RELAY_TOKEN",
    "search:args[2] (value of --api-key)",
    "search:env.SLACK_NOTE",
    "store:env.DATABASE_URL (password in address)",
    "vault:oauth.client_secret",
  ]);
});

test("doctor writes nothing, including no Packdeck folder, and --check exits 2 only when something is wrong", (t) => {
  const home = scratch(t);
  write(path.join(home, ".claude", "skills", "calm", "SKILL.md"), "---\nname: calm\ndescription: Keeps release notes short and plain for readers\n---\nBody.\n");
  const before = digest(home);
  const clean = cli(home, ["--check"]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /No problems found/);
  assert.match(clean.stdout, /Checked 0 MCP server entries, 1 skill and 1 folder for links\./);
  assert.equal(digest(home), before);
  assert.equal(fs.existsSync(path.join(home, ".packdeck")), false);

  plantConfigs(t, home);
  const dirty = digest(home);
  assert.equal(cli(home, ["--check"]).status, 2);
  assert.equal(cli(home, []).status, 0);
  assert.equal(cli(home, ["--check", "--json"]).status, 2);
  assert.equal(digest(home), dirty);
  assert.equal(fs.existsSync(path.join(home, ".packdeck")), false);
});

// Intent: running packdeck doctor with an existing ~/.packdeck writes no files there, matching the README's claim.
test("doctor writes no compile-cache or other files when ~/.packdeck or PACKDECK_HOME already exists", (t) => {
  const invocations: Array<{ argv: string[]; format: "text" | "json" | "error"; expectedStatus: (populated: boolean) => number }> = [
    { argv: ["doctor"], format: "text", expectedStatus: () => 0 },
    { argv: ["doctor", "--json"], format: "json", expectedStatus: () => 0 },
    { argv: ["--json", "doctor"], format: "json", expectedStatus: () => 0 },
    { argv: ["doctor", "--check", "--threshold", "0.7"], format: "text", expectedStatus: (populated) => (populated ? 2 : 0) },
    { argv: ["--json", "doctor", "--check"], format: "json", expectedStatus: (populated) => (populated ? 2 : 0) },
    { argv: ["doctor", "--fix"], format: "error", expectedStatus: () => 64 },
  ];
  for (const homeMode of ["default", "custom"] as const) {
    for (const homeState of ["empty", "populated"] as const) {
      const home = scratch(t);
      const packdeckHome = homeMode === "default" ? path.join(home, ".packdeck") : path.join(home, "custom-packdeck");
      const populated = homeState === "populated";
      fs.mkdirSync(packdeckHome, { recursive: true });
      if (populated) {
        write(path.join(packdeckHome, "settings.json"), JSON.stringify({ singleSkillSwitch: "on" }));
        fs.mkdirSync(path.join(packdeckHome, "library"), { recursive: true });
        fs.mkdirSync(path.join(packdeckHome, "compile-cache"), { recursive: true });
        plantConfigs(t, home);
      }
      const extraEnv = homeMode === "custom" ? { PACKDECK_HOME: packdeckHome } : {};
      const before = digest(home);
      const beforeEntries = fs.readdirSync(packdeckHome).sort();
      for (const { argv, format, expectedStatus } of invocations) {
        const label = `${homeMode} ${homeState}: ${argv.join(" ")}`;
        const result = runBin(home, argv, extraEnv);
        assert.equal(result.status, expectedStatus(populated), `${label}: ${result.stderr}`);
        if (format === "json") {
          const report = JSON.parse(result.stdout) as DoctorReport;
          assert.equal(report.summary.error, populated ? 11 : 0, label);
        } else if (format === "text") {
          assert.match(result.stdout, populated ? /11 errors/ : /No problems found/, label);
        } else {
          assert.match(result.stderr, /doctor does not take --fix/, label);
        }
        assert.deepEqual(fs.readdirSync(packdeckHome).sort(), beforeEntries, label);
        if (populated) assert.deepEqual(fs.readdirSync(path.join(packdeckHome, "compile-cache")), [], label);
        else assert.equal(fs.existsSync(path.join(packdeckHome, "compile-cache")), false, label);
        assert.equal(digest(home), before, label);
      }
    }
  }
});

test("doctor reports dangling and looping links at any depth, in every agent, command and prompt folder, and leaves working links, plain files and plain folders alone", (t) => {
  // A junction is the only link a standard Windows account can make, and its target may be missing, so junctions also
  // stand in for links to missing files. Other systems ignore the type.
  const home = scratch(t);
  const skills = path.join(home, ".claude", "skills");
  const real = skill(path.join(home, "elsewhere"), "kept", "Formats changelogs from merged pull requests for readers");
  fs.mkdirSync(skills, { recursive: true });
  fs.symlinkSync(real, path.join(skills, "kept"), "junction");
  fs.symlinkSync(path.join(home, "gone", "skill"), path.join(skills, "lost"), "junction");
  fs.symlinkSync(path.join(skills, "spin-b"), path.join(skills, "spin-a"), "junction");
  fs.symlinkSync(path.join(skills, "spin-a"), path.join(skills, "spin-b"), "junction");
  fs.mkdirSync(path.join(home, ".claude", "agents"), { recursive: true });
  fs.symlinkSync(path.join(home, "gone", "reviewer.md"), path.join(home, ".claude", "agents", "reviewer.md"), "junction");
  write(path.join(skills, "README.md"), "Notes about these skills.\n");
  write(path.join(skills, "drafts", "ideas.txt"), "Not a skill yet.\n");
  write(path.join(home, ".claude", "agents", "writer.md"), "---\nname: writer\n---\nWrites.\n");
  write(path.join(home, ".claude", "agents", "team", "lead.md"), "---\nname: lead\n---\nLeads.\n");
  fs.symlinkSync(path.join(home, "gone", "old-lead.md"), path.join(home, ".claude", "agents", "team", "old-lead.md"), "junction");
  fs.mkdirSync(path.join(real, "refs"));
  fs.symlinkSync(path.join(home, "gone", "style.md"), path.join(real, "refs", "style.md"), "junction");
  // A whole root linked to a dotfiles folder that was removed.
  fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
  fs.symlinkSync(path.join(home, "dotfiles", "gemini-skills"), path.join(home, ".gemini", "config", "skills"), "junction");
  // The same folder reached through two roots is reported once.
  fs.mkdirSync(path.join(home, ".agents", "skills"), { recursive: true });
  fs.symlinkSync(path.join(home, "gone", "shared"), path.join(home, ".agents", "skills", "shared"), "junction");
  fs.mkdirSync(path.join(home, ".kimi"), { recursive: true });
  fs.symlinkSync(path.join(home, ".agents", "skills"), path.join(home, ".kimi", "skills"), "junction");
  for (const folder of [[".pi", "agent", "prompts"], [".grok", "personas"], [".config", "opencode", "agent"], [".kimi", "agents"]]) {
    fs.mkdirSync(path.join(home, ...folder), { recursive: true });
    fs.symlinkSync(path.join(home, "gone", "entry.md"), path.join(home, ...folder, "entry.md"), "junction");
  }

  const links = runDoctor(defaultHomes(home)).findings.filter((finding) => finding.kind === "broken-link").map((finding) => finding.file).sort();
  assert.deepEqual(links, [
    "~/.agents/skills/shared",
    "~/.claude/agents/reviewer.md",
    "~/.claude/agents/team/old-lead.md",
    "~/.claude/skills/kept/refs/style.md",
    "~/.claude/skills/lost",
    "~/.claude/skills/spin-a",
    "~/.claude/skills/spin-b",
    "~/.config/opencode/agent/entry.md",
    "~/.gemini/config/skills",
    "~/.grok/personas/entry.md",
    "~/.kimi/agents/entry.md",
    "~/.pi/agent/prompts/entry.md",
  ]);
});

test("doctor skips Codex's bundled .system skills and names an unreadable skill or folder without dropping the rest of its root", {
  skip: (process.platform === "win32" && "POSIX access bits to deny reads") || (process.getuid?.() === 0 && "root reads files whatever their permissions"),
}, (t) => {
  const home = scratch(t);
  const claude = path.join(home, ".claude", "skills");
  const codex = path.join(home, ".codex", "skills");
  skill(claude, "lint-fix", "Repairs lint errors in a changed file", "Run the formatter first.\n");
  skill(path.join(codex, ".system"), "lint-fix", "Repairs lint errors in a changed file", "Bundled steps.\n");
  fs.symlinkSync(path.join(home, "gone"), path.join(codex, ".system", "retired"));
  const locked = path.join(skill(claude, "locked", "Signs release builds with the team key"), "SKILL.md");
  const sealed = path.join(claude, "sealed");
  write(path.join(sealed, "inner", "SKILL.md"), "---\nname: inner\ndescription: Hidden\n---\n");
  skill(claude, "zebra", "Draws striped progress bars in a terminal", "Draw.\n");
  skill(codex, "zebra", "Draws striped progress bars in a terminal", "Draw them wide.\n");
  fs.chmodSync(locked, 0o000);
  fs.chmodSync(sealed, 0o000);
  let report: DoctorReport;
  try {
    report = runDoctor(defaultHomes(home));
  } finally {
    fs.chmodSync(sealed, 0o755);
    fs.chmodSync(locked, 0o644);
  }
  assert.deepEqual(report.findings.filter((finding) => finding.severity !== "info").map((finding) => [finding.kind, finding.file ?? finding.message]), [
    ["drift", "Skill zebra has 2 copies whose SKILL.md differs, in the roots claude, codex"],
    ["unreadable", "~/.claude/skills/locked/SKILL.md"],
    ["unreadable", "~/.claude/skills/sealed"],
  ]);
  assert.equal(report.scanned.skills, 3);
});

test("doctor reports an MCP server defined differently across harnesses and a skill whose copies differ", (t) => {
  const home = scratch(t);
  write(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: {
    same: { command: "node", args: ["same.js"] },
    split: { command: "node", args: ["v1.js"], env: { REGION: "eu" } },
    remote: { type: "http", url: "https://remote.example.com/mcp", headers: { Authorization: "Bearer ${REMOTE_TOKEN}", "X-Api-Key": "${REMOTE_KEY}" } },
    local: { command: "node", args: ["local.js"], env: { LOCAL_HOME: "${LOCAL_HOME}" } },
  } }));
  write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {
    same: { command: "node", args: ["same.js"] },
    split: { command: "node", args: ["v2.js"], env: { REGION: "us", EXTRA: "1" } },
  } }));
  // Codex spells the same headers and variables its own way; these match the Claude entries above.
  write(path.join(home, ".codex", "config.toml"), [
    '[mcp_servers.split]\ncommand = "node"\nargs = ["v2.js"]\n',
    '[mcp_servers.remote]\nurl = "https://remote.example.com/mcp"\nbearer_token_env_var = "REMOTE_TOKEN"\nenv_http_headers = { "x-api-key" = "REMOTE_KEY" }\n',
    '[mcp_servers.local]\ncommand = "node"\nargs = ["local.js"]\nenv_vars = ["LOCAL_HOME"]\n',
  ].join("\n"));
  skill(path.join(home, ".claude", "skills"), "lint-fix", "Repairs lint errors in a changed file", "Run the formatter first.\n");
  skill(path.join(home, ".codex", "skills"), "lint-fix", "Repairs lint errors in a changed file", "Run the linter first.\n");
  const shared = skill(path.join(home, ".claude", "skills"), "twin", "Writes a daily standup summary from commits");
  fs.mkdirSync(path.join(home, ".codex", "skills"), { recursive: true });
  fs.symlinkSync(shared, path.join(home, ".codex", "skills", "twin"), "junction");

  const drift = runDoctor(defaultHomes(home)).findings.filter((finding) => finding.kind === "drift");
  assert.deepEqual(drift.map((finding) => finding.message), [
    "MCP server split is defined differently in claude, codex, cursor: args, env names differ",
    "Skill lint-fix has 2 copies whose SKILL.md differs, in the roots claude, codex",
  ]);
});

test("doctor reports near-identical descriptions once, honours --threshold, and ignores one skill seen through two roots or copied whole", (t) => {
  const home = scratch(t);
  const claude = path.join(home, ".claude", "skills");
  skill(claude, "pdf-extract", "Extract text and tables from PDF documents and scanned invoices");
  skill(path.join(home, ".codex", "skills"), "pdf-extract", "Extract text and tables from PDF documents and scanned invoices");
  skill(claude, "pdf-reader", "Extract text and tables from PDF documents and scanned receipts");
  skill(claude, "color-theme", "Pick accessible color palettes for dark mode dashboards");
  const linked = skill(path.join(home, "stash"), "release-notes", "Draft release notes from merged pull requests and issue labels");
  fs.symlinkSync(linked, path.join(home, ".codex", "skills", "release-notes"), "junction");
  fs.symlinkSync(linked, path.join(claude, "release-notes"), "junction");

  const homes = defaultHomes(home);
  const overlaps = runDoctor(homes).findings.filter((finding) => finding.kind === "overlap");
  assert.equal(overlaps.length, 1);
  assert.deepEqual(overlaps[0].skills, ["pdf-extract", "pdf-reader"]);
  assert.ok((overlaps[0].similarity ?? 0) >= 0.6);
  assert.equal(runDoctor(homes, { threshold: 0.99 }).findings.filter((finding) => finding.kind === "overlap").length, 0);
});

test("overlapFindings skips skills without a usable description and pairs sharing only common words", () => {
  const skills = [
    { name: "a", description: "" },
    { name: "b", description: "" },
    { name: "c", description: "Use this skill when working with files and the project" },
    { name: "d", description: "Use this skill when working with git and the project" },
    { name: "e", description: "Render protein structures from crystallography data files" },
  ];
  assert.deepEqual(overlapFindings(skills, 0.6), []);
});

test("overlapFindings reports a pair of names once, at its closest match, when one name has copies that drifted apart", () => {
  const findings = overlapFindings([
    { name: "pdf-extract", description: "Extract text and tables from PDF documents and scanned invoices" },
    { name: "pdf-extract", description: "Extract text and tables from PDF documents and scanned receipts" },
    { name: "pdf-reader", description: "Extract text and tables from PDF documents and scanned receipts" },
  ], 0.6);
  assert.deepEqual(findings.map((finding) => [finding.skills, finding.similarity]), [[["pdf-extract", "pdf-reader"], 1]]);
});

// Worked by hand: with the copy counted once there are two skills, so the four shared words weigh ln(1 + 2/2) each
// and echo and foxtrot ln(1 + 2/1) each: 4·ln 2 / (4·ln 2 + 2·ln 3) = 0.558. Counting the copy twice gives 0.546.
test("overlapFindings counts copies of one skill with the same description once", () => {
  const findings = overlapFindings([
    { name: "first", description: "alpha bravo charlie delta echo" },
    { name: "first", description: "alpha bravo charlie delta echo" },
    { name: "second", description: "alpha bravo charlie delta foxtrot" },
  ], 0.5);
  assert.deepEqual(findings.map((finding) => [finding.skills, finding.similarity]), [[["first", "second"], 0.558]]);
});

// Each of these is a setting real MCP servers carry; flagging them would fail --check with nothing to fix.
test("references, key file paths, token counts, modes and package names are not credentials", () => {
  assert.deepEqual(plaintextSecretFields({
    env: {
      API_TOKEN: "$API_TOKEN", DB_PASSWORD: "${DB_PASSWORD}", OPENCODE_KEY: "{env:OPENCODE_KEY}", TLS_KEY_FILE: "C:\\keys\\tls.pem", PRIVATE_KEY_PATH: "/etc/key.pem", DEBUG: "true",
      MAX_OUTPUT_TOKENS: "8000", AUTH_MODE: "oauth", AWS_PROFILE: "default", OPENAI_BASE_URL: "https://api.openai.com/v1", KEYBOARD_LAYOUT: "us", TOKEN_URL: "https://auth.example.com/token",
      SENTRY_ACCESS_TOKEN: "COPILOT_MCP_SENTRY_ACCESS_TOKEN",
    },
    headers: { Authorization: "Bearer ${TOKEN}", "X-Trace": "abc" },
    url: "https://example.com/mcp?token=${TOKEN}&page=2",
    args: [
      "-y", "@acme/sk-mcp-server-extended", "--api-key", "${KEY}", "--port", "8080", "--password=$PASSWORD", "--token-file", "/run/secrets/token", "--auth-token", "--verbose",
      "--env=PATH=/usr/local/bin", "--env=API_KEY=${API_KEY}", "--header=X-Trace: abc", "--header=Authorization: Bearer ${TOKEN}", "--url=https://example.com/mcp?page=2",
    ],
    oauth: { clientId: "desktop-app", scopes: ["read", "write"] },
    bearer_token_env_var: "AUDIT_TOKEN",
    env_http_headers: { Authorization: "AUDIT_TOKEN" },
  }), []);
});

// A credential written where a name belongs, or joined to a name by = or :, must not reach the label either.
test("a field label never carries any part of the value beside it", () => {
  const value = "Kp4Rt8Wz2Qm6=Lx9:Vb3Nc7";
  const fields = plaintextSecretFields({
    args: [`--token=${value}`, `Authorization: Bearer ${value}`],
    env: { [`ghp_${"Ab12Cd34Ef56Gh78Ij90Kl12"}`]: "on", PLAIN: `sk-${value.replace(/[=:]/g, "")}ABCDEFG` },
  });
  assert.deepEqual(fields, ["args[0] (--token)", "args[1] (Authorization header)", "env.(name withheld)", "env.PLAIN"]);
  for (const field of fields) for (const part of value.split(/[=:]/)) assert.equal(field.includes(part), false, field);
});

// docker run -e NAME=value, mcp-remote --header=..., and wrappers that take the server's address as --url=.
test("a credential inside a flag's value, or in a list named for credentials, is named", () => {
  assert.deepEqual(plaintextSecretFields({
    args: [
      "--url=https://bot:Hq5Wn2Lx8Rt4Vc7Bd1@mcp.example.com/v1",
      "--header=Authorization: Bearer Ns3Yk9Pm1Gw6Jd2Tf8",
      "--env=STRIPE_SECRET_KEY=Lp2Xr7Cv4Bh9Qn5Wm3",
      "-e",
      "LINEAR_API_KEY=Fz6Ks1Dt8Hm3Rv9Pq4",
    ],
    api_keys: ["Wc8Jn4Tb2Ys7Gx5Lk1"],
  }), [
    "args[0] (password in address in --url)",
    "args[1] (Authorization header in --header)",
    "args[2] (STRIPE_SECRET_KEY in --env)",
    "args[4] (LINEAR_API_KEY)",
    "api_keys[0]",
  ]);
});

// A config file is outside input: a table named __proto__ must be read as that name, not as JavaScript's prototype.
test("a Codex table named __proto__ is checked like any other, and reading it changes nothing outside the report", (t) => {
  const home = scratch(t);
  const keys = Object.getOwnPropertyNames(Object.prototype);
  t.after(() => {
    for (const key of Object.getOwnPropertyNames(Object.prototype)) if (!keys.includes(key)) delete (Object.prototype as Record<string, unknown>)[key];
  });
  write(path.join(home, ".codex", "config.toml"), [
    '[mcp_servers.__proto__]\ncommand = "proto-mcp"\napi_token = "Hk3Lm8Pq2Rs7Tv4Wx9"\n',
    '[mcp_servers.billing]\ncommand = "billing-mcp"\n',
    '[mcp_servers.billing.__proto__]\nclient_secret = "Gd5Nw1Xc6Bj9Ty3Fz7"\n',
  ].join("\n"));
  const secrets = runDoctor(defaultHomes(home)).findings.filter((finding) => finding.kind === "secret").map((finding) => `${finding.server}:${finding.field}`).sort();
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype), keys);
  assert.deepEqual(secrets, ["__proto__:api_token", "billing:__proto__.client_secret"]);
});

test("an unreadable or unparseable MCP file is named as unchecked instead of skipped silently", (t) => {
  const home = scratch(t);
  write(path.join(home, ".cursor", "mcp.json"), "{ not json");
  write(path.join(home, ".codex", "config.toml"), '[mcp_servers.billing]\ncommand = "billing-mcp"\nthis line is not toml\n');
  const findings = runDoctor(defaultHomes(home)).findings;
  assert.deepEqual(findings.map((finding) => [finding.kind, finding.file]), [["unreadable", "~/.cursor/mcp.json"], ["unreadable", "~/.codex/config.toml"]]);
});

test("an MCP file the doctor may not open, and each folder beside it, is named as unchecked", {
  skip: (process.platform === "win32" && "POSIX access bits to deny reads") || (process.getuid?.() === 0 && "root reads files whatever their permissions"),
}, (t) => {
  const home = scratch(t);
  write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { search: { command: "node" } } }));
  fs.chmodSync(path.join(home, ".cursor"), 0o000);
  let findings: DoctorReport["findings"];
  try {
    findings = runDoctor(defaultHomes(home)).findings;
  } finally {
    fs.chmodSync(path.join(home, ".cursor"), 0o755);
  }
  assert.deepEqual(findings.map((finding) => [finding.kind, finding.file]), [
    ["unreadable", "~/.cursor/mcp.json"],
    ["unreadable", "~/.cursor/skills"],
    ["unreadable", "~/.cursor/agents"],
    ["unreadable", "~/.cursor/commands"],
    ["unreadable", "~/.cursor/hooks"],
  ]);
});

test("doctor refuses an unknown option, a threshold without a number in range or given twice, and names unreadable Packdeck settings", (t) => {
  const home = scratch(t);
  const unknown = cli(home, ["--fix"]);
  assert.equal(unknown.status, 64);
  assert.match(unknown.stderr, /doctor does not take --fix/);
  for (const args of [["--threshold"], ["--threshold", "high"], ["--threshold", "0"], ["--threshold", "--check"]]) {
    const refused = cli(home, args);
    assert.equal(refused.status, 64, args.join(" "));
    assert.match(refused.stderr, /--threshold needs a number above 0 and at most 1/);
  }
  const twice = cli(home, ["--threshold", "0.5", "--threshold", "0.9"]);
  assert.equal(twice.status, 64);
  assert.match(twice.stderr, /--threshold is given more than once/);
  write(path.join(home, ".packdeck", "settings.json"), "{ not json");
  const report = JSON.parse(cli(home, ["--json"]).stdout) as DoctorReport;
  assert.deepEqual(report.findings.map((finding) => [finding.kind, finding.file]), [["unreadable", "~/.packdeck/settings.json"]]);
});

// Intent: keeping Packdeck's closed .packdeck-move working folder beside agents, commands, hooks and skills roots must not
// produce false doctor warnings, while a real unreadable sibling folder is still reported.
test("doctor skips Packdeck's closed .packdeck-move folder in agent, command, hook and skill roots", (t) => {
  const home = scratch(t);
  const homes = defaultHomes(home);
  const roots = [
    path.join(homes.gemini, "agents"),
    path.join(homes.claude, "commands"),
    path.join(homes.claude, "hooks"),
    path.join(homes.claude, "skills"),
  ];
  const moveFolders = roots.map((root) => path.join(root, ".packdeck-move"));
  const posixClosed = process.platform !== "win32" && process.getuid?.() !== 0;
  const closedSibling = path.join(homes.gemini, "agents", "locked-subagent");
  for (const folder of moveFolders) {
    write(path.join(folder, "stamp"), "");
    // Unclosed frontmatter would emit a yaml finding on every platform if doctor descended into .packdeck-move.
    write(path.join(folder, "partial.md"), "---\nname: [broken\n");
    if (posixClosed) fs.chmodSync(folder, 0o1300);
  }
  if (posixClosed) {
    fs.mkdirSync(closedSibling, { recursive: true });
    fs.chmodSync(closedSibling, 0o000);
  }
  let findings: DoctorReport["findings"];
  try {
    findings = runDoctor(homes).findings;
  } finally {
    if (posixClosed) {
      fs.chmodSync(closedSibling, 0o755);
      for (const folder of moveFolders) fs.chmodSync(folder, 0o755);
    }
  }
  assert.deepEqual(
    findings.map((finding) => [finding.kind, finding.file]),
    posixClosed ? [["unreadable", "~/.gemini/config/agents/locked-subagent"]] : [],
  );
});
