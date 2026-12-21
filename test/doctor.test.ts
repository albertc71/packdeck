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
const PLANTED = [GITHUB_TOKEN, SLACK_TOKEN, BEARER, CLI_KEY, URL_KEY, CODEX_KEY, CLIENT_SECRET, DB_PASSWORD, BEARER_TOKEN];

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

function cli(home: string, args: string[]) {
  return spawnSync(process.execPath, [bin, "doctor", ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home },
    encoding: "utf8",
    timeout: 30_000,
  });
}

// Every file, folder and link under the home, with each file's bytes hashed.
function digest(dir: string): string {
  const rows: string[] = [];
  const walk = (current: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.lstatSync(full);
      const rel = path.relative(dir, full);
      if (stat.isSymbolicLink()) rows.push(`l ${rel} ${fs.readlinkSync(full)}`);
      else if (stat.isDirectory()) {
        rows.push(`d ${rel}`);
        walk(full);
      } else rows.push(`f ${rel} ${stat.mode} ${createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`);
    }
  };
  walk(dir);
  return rows.join("\n");
}

// .claude.json is written in a dotfiles folder and linked into the home, as dotfile managers keep it.
function plantConfigs(home: string): void {
  write(path.join(home, "dotfiles", "claude.json"), JSON.stringify({
    mcpServers: {
      github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_PERSONAL_ACCESS_TOKEN: GITHUB_TOKEN, GITHUB_API_URL: "https://api.github.com" } },
      docs: { type: "http", url: `https://docs.example.com/mcp?theme=dark&api_key=${URL_KEY}`, headers: { Authorization: `Bearer ${BEARER}` } },
      safe: { command: "node", args: ["server.js"], env: { OPENAI_API_KEY: "${OPENAI_API_KEY}", SERVICE_KEY_FILE: "/home/me/.keys/service.json" }, headers: { Authorization: "Bearer ${DOCS_TOKEN}" } },
      store: { command: "node", args: ["store.js"], env: { DATABASE_URL: `postgres://app:${DB_PASSWORD}@db.internal:5432/app` } },
    },
  }));
  fs.symlinkSync(path.join(home, "dotfiles", "claude.json"), path.join(home, ".claude.json"));
  write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({
    mcpServers: {
      search: { command: "node", args: ["search.js", "--api-key", CLI_KEY], env: { SLACK_NOTE: SLACK_TOKEN } },
      crm: { url: "https://crm.example.com/mcp", auth: { CLIENT_ID: "crm-desktop", CLIENT_SECRET } },
    },
  }));
  write(path.join(home, ".codex", "config.toml"), `model = "gpt-5"\n\n[mcp_servers.billing]\ncommand = "billing-mcp"\nargs = ["--token=${CODEX_KEY}"]\n\n[mcp_servers.billing.env]\nBILLING_SECRET = "${"$"}{BILLING_SECRET}"\n\n[mcp_servers.ledger]\nurl = "https://ledger.example.com/mcp"\nbearer_token = "${BEARER_TOKEN}"\n\n[mcp_servers.audit]\nurl = "https://audit.example.com/mcp"\nbearer_token_env_var = "AUDIT_TOKEN"\nenv_http_headers = { "X-Api-Key" = "AUDIT_KEY" }\n`);
}

test("doctor names each plaintext MCP credential's field and prints none of the values", (t) => {
  const home = scratch(t);
  plantConfigs(home);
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
    "search:args[2] (value of --api-key)",
    "search:env.SLACK_NOTE",
    "store:env.DATABASE_URL (password in address)",
  ]);
});

test("doctor writes nothing, including no Packdeck folder, and --check exits 2 only when something is wrong", (t) => {
  const home = scratch(t);
  write(path.join(home, ".claude", "skills", "calm", "SKILL.md"), "---\nname: calm\ndescription: Keeps release notes short and plain for readers\n---\nBody.\n");
  const before = digest(home);
  const clean = cli(home, ["--check"]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /No problems found/);
  assert.equal(digest(home), before);
  assert.equal(fs.existsSync(path.join(home, ".packdeck")), false);

  plantConfigs(home);
  const dirty = digest(home);
  assert.equal(cli(home, ["--check"]).status, 2);
  assert.equal(cli(home, []).status, 0);
  assert.equal(cli(home, ["--check", "--json"]).status, 2);
  assert.equal(digest(home), dirty);
  assert.equal(fs.existsSync(path.join(home, ".packdeck")), false);
});

test("doctor reports dangling and looping links and leaves working links, plain files and plain folders alone", (t) => {
  const home = scratch(t);
  const skills = path.join(home, ".claude", "skills");
  const real = skill(path.join(home, "elsewhere"), "kept", "Formats changelogs from merged pull requests for readers");
  fs.mkdirSync(skills, { recursive: true });
  fs.symlinkSync(real, path.join(skills, "kept"));
  fs.symlinkSync(path.join(home, "gone", "skill"), path.join(skills, "lost"));
  fs.symlinkSync(path.join(skills, "spin-b"), path.join(skills, "spin-a"));
  fs.symlinkSync(path.join(skills, "spin-a"), path.join(skills, "spin-b"));
  fs.mkdirSync(path.join(home, ".claude", "agents"), { recursive: true });
  fs.symlinkSync(path.join(home, "gone", "reviewer.md"), path.join(home, ".claude", "agents", "reviewer.md"));
  write(path.join(skills, "README.md"), "Notes about these skills.\n");
  write(path.join(skills, "drafts", "ideas.txt"), "Not a skill yet.\n");
  write(path.join(home, ".claude", "agents", "writer.md"), "---\nname: writer\n---\nWrites.\n");
  write(path.join(home, ".claude", "agents", "team", "lead.md"), "---\nname: lead\n---\nLeads.\n");

  const links = runDoctor(defaultHomes(home)).findings.filter((finding) => finding.kind === "broken-link").map((finding) => finding.file).sort();
  assert.deepEqual(links, ["~/.claude/agents/reviewer.md", "~/.claude/skills/lost", "~/.claude/skills/spin-a", "~/.claude/skills/spin-b"]);
});

test("doctor reports an MCP server defined differently across harnesses and a skill whose copies differ", (t) => {
  const home = scratch(t);
  write(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: {
    same: { command: "node", args: ["same.js"] },
    split: { command: "node", args: ["v1.js"], env: { REGION: "eu" } },
  } }));
  write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {
    same: { command: "node", args: ["same.js"] },
    split: { command: "node", args: ["v2.js"], env: { REGION: "us", EXTRA: "1" } },
  } }));
  write(path.join(home, ".codex", "config.toml"), '[mcp_servers.split]\ncommand = "node"\nargs = ["v2.js"]\n');
  skill(path.join(home, ".claude", "skills"), "lint-fix", "Repairs lint errors in a changed file", "Run the formatter first.\n");
  skill(path.join(home, ".codex", "skills"), "lint-fix", "Repairs lint errors in a changed file", "Run the linter first.\n");
  const shared = skill(path.join(home, ".claude", "skills"), "twin", "Writes a daily standup summary from commits");
  fs.mkdirSync(path.join(home, ".codex", "skills"), { recursive: true });
  fs.symlinkSync(shared, path.join(home, ".codex", "skills", "twin"));

  const drift = runDoctor(defaultHomes(home)).findings.filter((finding) => finding.kind === "drift");
  assert.deepEqual(drift.map((finding) => finding.message), [
    "MCP server split is defined differently in claude, codex, cursor: args, env names differ",
    "Skill lint-fix has 2 copies whose SKILL.md differs, in the roots claude, codex",
  ]);
});

test("doctor reports near-identical descriptions once, honours --threshold, and ignores one skill seen through two roots", (t) => {
  const home = scratch(t);
  const claude = path.join(home, ".claude", "skills");
  skill(claude, "pdf-extract", "Extract text and tables from PDF documents and scanned invoices");
  skill(claude, "pdf-reader", "Extract text and tables from PDF documents and scanned receipts");
  skill(claude, "color-theme", "Pick accessible color palettes for dark mode dashboards");
  const linked = skill(path.join(home, "stash"), "release-notes", "Draft release notes from merged pull requests and issue labels");
  fs.mkdirSync(path.join(home, ".codex", "skills"), { recursive: true });
  fs.symlinkSync(linked, path.join(home, ".codex", "skills", "release-notes"));
  fs.symlinkSync(linked, path.join(claude, "release-notes"));

  const homes = defaultHomes(home);
  const overlaps = runDoctor(homes).findings.filter((finding) => finding.kind === "overlap");
  assert.equal(overlaps.length, 1);
  assert.deepEqual(overlaps[0].skills, ["pdf-extract", "pdf-reader"]);
  assert.ok((overlaps[0].similarity ?? 0) >= 0.6);
  assert.equal(runDoctor(homes, { threshold: 0.99 }).findings.filter((finding) => finding.kind === "overlap").length, 0);
});

test("overlapFindings skips skills without a usable description and pairs sharing only common words", () => {
  const skills = [
    { name: "a", real: "/a", description: "" },
    { name: "b", real: "/b", description: "" },
    { name: "c", real: "/c", description: "Use this skill when working with files and the project" },
    { name: "d", real: "/d", description: "Use this skill when working with git and the project" },
    { name: "e", real: "/e", description: "Render protein structures from crystallography data files" },
  ];
  assert.deepEqual(overlapFindings(skills, 0.6), []);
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
    args: ["-y", "@acme/sk-mcp-server-extended", "--api-key", "${KEY}", "--port", "8080", "--password=$PASSWORD", "--token-file", "/run/secrets/token", "--auth-token", "--verbose"],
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

test("an unreadable MCP file is named as unchecked instead of skipped silently", (t) => {
  const home = scratch(t);
  write(path.join(home, ".cursor", "mcp.json"), "{ not json");
  const findings = runDoctor(defaultHomes(home)).findings;
  assert.deepEqual(findings.map((finding) => [finding.kind, finding.file]), [["unreadable", "~/.cursor/mcp.json"]]);
});

test("doctor refuses an unknown option or a threshold without a number, and names unreadable Packdeck settings", (t) => {
  const home = scratch(t);
  const unknown = cli(home, ["--fix"]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /doctor does not take --fix/);
  const bare = cli(home, ["--threshold"]);
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /--threshold needs a number/);
  write(path.join(home, ".packdeck", "settings.json"), "{ not json");
  const report = JSON.parse(cli(home, ["--json"]).stdout) as DoctorReport;
  assert.deepEqual(report.findings.map((finding) => [finding.kind, finding.file]), [["unreadable", "~/.packdeck/settings.json"]]);
});
