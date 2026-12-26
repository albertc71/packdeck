import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { healthNeeds } from "../desktop/src/panel/health-needs.ts";
import { formatDoctorText, runDoctor } from "../src/doctor.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";

// Intent: the goal "flags plaintext MCP keys (never printing values) ... without editing settings". Rules checked
// over generated settings, with a fixed seed so every run tries the same cases:
// 1. Whatever field of an MCP server holds a literal credential, the doctor names that field and prints no part of
//    the value, in text or JSON.
// 2. A field that only refers to an environment variable is never named.
// 3. The doctor leaves every file under the home byte-identical.
// The approved plan for health problems on Home adds, for the answer Home and every other screen draw from:
// 4. Whatever the settings hold, sound or damaged by a slip, neither that answer nor Home's rows hold any part of a
//    value, each damaged file is named, a sound one is not, and no file changes.
const SEED = 0x5eed_d0c7;
const CASES = 250;

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

type Harness = "claude" | "cursor" | "codex" | "opencode";
type Placement =
  | "env-named" | "env-shaped" | "header" | "flag-value" | "flag-assigned" | "arg-header" | "flag-env" | "flag-header" | "flag-url"
  | "url-query" | "url-password" | "nested" | "top-level" | "key-list";
const PLACEMENTS: Placement[] = [
  "env-named", "env-shaped", "header", "flag-value", "flag-assigned", "arg-header", "flag-env", "flag-header", "flag-url",
  "url-query", "url-password", "nested", "top-level", "key-list",
];
const SECRET_NAMES = ["API_KEY", "GITHUB_TOKEN", "DB_PASSWORD", "CLIENT_SECRET", "STRIPE_SECRET_KEY", "LINEAR_API_KEY", "SENTRY_AUTH_TOKEN", "X_AUTH"];
const PLAIN_NAMES = ["NOTE", "WORKSPACE", "LABEL", "OWNER"];
const PREFIXES = ["ghp_", "xoxb-", "github_pat_", "glpat-", "hf_", "npm_", "xai-"];
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

interface Server {
  name: string;
  entry: Record<string, unknown>;
  expected: string[];
  values: string[];
}

function generate(next: () => number): Map<Harness, Server[]> {
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
  const word = (length: number): string => Array.from({ length }, () => pick([...ALPHABET])).join("");
  // Real keys mix cases and digits; some carry = or : inside, as base64 and joined keys do.
  const value = (): string => {
    const body = word(18 + Math.floor(next() * 18));
    return next() < 0.3 ? `${body.slice(0, 9)}${pick(["=", ":", "-", "."])}${body.slice(9)}` : body;
  };
  const shaped = (): string => `${pick(PREFIXES)}${word(36)}`;
  const reference = (name: string): string => pick([`\${${name}}`, `$${name}`, `{env:${name}}`]);
  const byHarness = new Map<Harness, Server[]>();
  let serial = 0;
  for (let count = 1 + Math.floor(next() * 4); count > 0; count -= 1) {
    const harness = pick(["claude", "cursor", "codex", "opencode"] as const);
    const envKey = harness === "opencode" ? "environment" : "env";
    const headerKey = harness === "codex" ? "http_headers" : "headers";
    const argvKey = harness === "opencode" ? "command" : "args";
    const argv: string[] = harness === "opencode" ? ["node", "server.js"] : ["server.js"];
    const env: Record<string, string> = {};
    const headers: Record<string, string> = {};
    const entry: Record<string, unknown> = harness === "opencode" ? { type: "local" } : { command: "node" };
    const server: Server = { name: `srv${(serial += 1)}${word(3)}`, entry, expected: [], values: [] };
    let usedUrl = false;
    for (let planted = 1 + Math.floor(next() * 3); planted > 0; planted -= 1) {
      const n = planted;
      const placement = pick(PLACEMENTS);
      const secret = placement === "env-shaped" ? shaped() : value();
      if ((placement === "url-query" || placement === "url-password") && usedUrl) continue;
      server.values.push(secret);
      if (placement === "env-named") {
        const name = `${pick(SECRET_NAMES)}_${n}`;
        env[name] = secret;
        server.expected.push(`${envKey}.${name}`);
      } else if (placement === "env-shaped") {
        const name = `${pick(PLAIN_NAMES)}_${n}`;
        env[name] = secret;
        server.expected.push(`${envKey}.${name}`);
      } else if (placement === "header") {
        const name = pick(["Authorization", "X-Api-Key"]);
        headers[name] = name === "Authorization" ? `Bearer ${secret}` : secret;
        server.expected.push(`${headerKey}.${name}`);
      } else if (placement === "flag-value") {
        const flag = pick(["--api-key", "--token", "--password", "--client-secret"]);
        argv.push(flag, secret);
        server.expected.push(`${argvKey}[${argv.length - 1}] (value of ${flag})`);
      } else if (placement === "flag-assigned") {
        const flag = pick(["--api-key", "--token", "--secret"]);
        argv.push(`${flag}=${secret}`);
        server.expected.push(`${argvKey}[${argv.length - 1}] (${flag})`);
      } else if (placement === "arg-header") {
        argv.push("--header", `Authorization: Bearer ${secret}`);
        server.expected.push(`${argvKey}[${argv.length - 1}] (Authorization header)`);
      } else if (placement === "flag-env") {
        const name = `${pick(SECRET_NAMES)}_${n}`;
        argv.push(`--env=${name}=${secret}`);
        server.expected.push(`${argvKey}[${argv.length - 1}] (${name} in --env)`);
      } else if (placement === "flag-header") {
        argv.push(`--header=Authorization: Bearer ${secret}`);
        server.expected.push(`${argvKey}[${argv.length - 1}] (Authorization header in --header)`);
      } else if (placement === "flag-url") {
        argv.push(`--url=https://bot:${encodeURIComponent(secret)}@mcp.example.com/v1`);
        server.expected.push(`${argvKey}[${argv.length - 1}] (password in address in --url)`);
      } else if (placement === "url-query") {
        usedUrl = true;
        const name = pick(["api_key", "token", "access_token"]);
        entry.url = `https://mcp.example.com/v1?region=eu&${name}=${encodeURIComponent(secret)}`;
        server.expected.push(`url (query ${name})`);
      } else if (placement === "url-password") {
        usedUrl = true;
        entry.url = `https://bot:${encodeURIComponent(secret)}@mcp.example.com/v1`;
        server.expected.push("url (password in address)");
      } else if (placement === "key-list") {
        entry.api_keys = [secret];
        server.expected.push("api_keys[0]");
      } else if (placement === "nested") {
        entry.oauth = { clientId: `app-${word(6)}`, clientSecret: secret };
        server.expected.push("oauth.clientSecret");
      } else {
        entry.bearer_token = secret;
        server.expected.push("bearer_token");
      }
    }
    // Decoys a correct audit must leave unnamed.
    env.SAFE_TOKEN = reference("SAFE_TOKEN");
    env.MAX_OUTPUT_TOKENS = "8000";
    if (!("Authorization" in headers)) headers.Authorization = `Bearer ${reference("DOCS_TOKEN")}`;
    argv.push("--api-key", reference("API_KEY"));
    entry[envKey] = env;
    entry[headerKey] = headers;
    entry[argvKey] = argv;
    // A field planted twice holds only its last value and is named once.
    server.expected = [...new Set(server.expected)];
    byHarness.set(harness, [...(byHarness.get(harness) ?? []), server]);
  }
  return byHarness;
}

function toml(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(toml).join(", ")}]`;
  return `{ ${Object.entries(value as Record<string, unknown>).map(([key, inner]) => `${JSON.stringify(key)} = ${toml(inner)}`).join(", ")} }`;
}

// Codex reads a nested table written inline, as dotted keys under the server's header, or as its own [table].
function codexServer(server: Server, next: () => number): string {
  // A number written the way only TOML allows is no damage, nor is a script in triple quotes.
  const head = [`[mcp_servers.${server.name}]`, "tool_timeout_sec = 3_600", `wrapper = ["sh", "-c", """echo "one, two" # three"""]`];
  const dotted: string[] = [];
  const tables: string[] = [];
  for (const [key, inner] of Object.entries(server.entry)) {
    const form = inner && typeof inner === "object" && !Array.isArray(inner) ? ["inline", "dotted", "table"][Math.floor(next() * 3)] : "inline";
    const pairs = Object.entries((inner ?? {}) as Record<string, unknown>);
    if (form === "inline") head.push(`${key} = ${toml(inner)}`);
    else if (form === "dotted") dotted.push(...pairs.map(([name, value]) => `${key}.${JSON.stringify(name)} = ${toml(value)}`));
    else tables.push("", `[mcp_servers.${server.name}.${key}]`, ...pairs.map(([name, value]) => `${JSON.stringify(name)} = ${toml(value)}`));
  }
  return [...head, ...dotted, ...tables, ""].join("\n");
}

function writeHome(home: string, servers: Map<Harness, Server[]>, next: () => number): void {
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const map = (list: Server[]) => Object.fromEntries(list.map((server) => [server.name, server.entry]));
  for (const [harness, list] of servers) {
    if (harness === "claude") write(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: map(list) }, null, 2));
    if (harness === "cursor") write(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: map(list) }, null, 2));
    if (harness === "opencode") write(path.join(home, ".config", "opencode", "opencode.json"), JSON.stringify({ mcp: map(list) }, null, 2));
    if (harness === "codex") write(path.join(home, ".codex", "config.toml"), list.map((server) => codexServer(server, next)).join("\n"));
  }
}

function digest(dir: string): string {
  const rows: string[] = [];
  const walk = (current: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        rows.push(`d ${full}`);
        walk(full);
      } else rows.push(`f ${full} ${stat.mode} ${createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`);
    }
  };
  walk(dir);
  return rows.join("\n");
}

function printsNoPart(printed: string, servers: Map<Harness, Server[]>, where: string): void {
  for (const secret of [...servers.values()].flat().flatMap((server) => server.values)) {
    for (const form of new Set([secret, encodeURIComponent(secret)])) {
      for (let start = 0; start + 8 <= form.length; start += 1) {
        assert.equal(printed.includes(form.slice(start, start + 8)), false, `${where} printed part of a planted value`);
      }
    }
  }
}

test(`property (seed ${SEED}, ${CASES} cases): each planted credential's field is named, no part of a value is printed, references are not named and nothing is written`, (t) => {
  const next = random(SEED);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-doctor-property-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (let index = 0; index < CASES; index += 1) {
    const home = path.join(root, `case-${index}`);
    fs.mkdirSync(home);
    const servers = generate(next);
    writeHome(home, servers, next);
    const before = digest(home);
    const report = runDoctor(defaultHomes(home));
    const printed = `${formatDoctorText(report)}\n${JSON.stringify(report)}`;
    const where = `case ${index}`;

    const found = report.findings.filter((finding) => finding.kind === "secret").map((finding) => `${finding.server}:${finding.field}`).sort();
    const expected = [...servers.values()].flat().flatMap((server) => server.expected.map((field) => `${server.name}:${field}`)).sort();
    assert.deepEqual(found, expected, where);

    printsNoPart(printed, servers, where);
    assert.equal(digest(home), before, `${where} changed the home`);
  }
});

const FILES: Record<Harness, string> = { claude: ".claude.json", cursor: ".cursor/mcp.json", codex: ".codex/config.toml", opencode: ".config/opencode/opencode.json" };

type Damage = (text: string, harness: Harness, values: string[], next: () => number) => string;

// Slips a person makes while editing by hand. JSON.parse quotes the text around the first unquoted value in its error.
const DAMAGE: Record<string, Damage> = {
  "a value without its quotes": (text, _harness, values) => {
    const quoted = values.map((value) => JSON.stringify(value)).find((value) => text.includes(value));
    return quoted ? text.replace(quoted, quoted.slice(1, -1)) : text;
  },
  "a missing comma": (text) => text.replace('"server.js",', '"server.js"'),
  "text left after a value": (text, harness, _values, next) => {
    const ends = [...text.matchAll(harness === "codex" ? / = .*$/gm : /[\]}]/g)].map(({ 0: found, index }) => index + found.length);
    const at = ends[Math.floor(next() * ends.length)];
    return `${text.slice(0, at)} "left over"${text.slice(at)}`;
  },
  // Codex settings that end between two lines are sound, so the cut falls inside the next table's header.
  "a cut-off end": (text) => `${text.trimEnd().slice(0, -1)}\n[[`,
};

test(`property (seed ${SEED}, ${CASES} cases): the answer Home draws from holds no part of a planted value, and names each settings file with a lost quote, a lost comma, text left after a value or a cut-off end`, (t) => {
  const next = random(SEED);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-health-property-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tried = new Map<string, number>();
  for (let index = 0; index < CASES; index += 1) {
    const home = path.join(root, `case-${index}`);
    fs.mkdirSync(home);
    const servers = generate(next);
    writeHome(home, servers, next);
    const damaged: string[] = [], slips: string[] = [];
    for (const [harness, list] of servers) {
      const file = path.join(home, FILES[harness]), text = fs.readFileSync(file, "utf8");
      const slip = Object.keys(DAMAGE)[Math.floor(next() * 8)];
      const broken = slip ? DAMAGE[slip](text, harness, list.flatMap((server) => server.values), next) : text;
      if (broken === text) continue;
      fs.writeFileSync(file, broken);
      damaged.push(`~/${FILES[harness]}`);
      slips.push(`${harness}: ${slip}`);
      tried.set(slips.at(-1)!, (tried.get(slips.at(-1)!) ?? 0) + 1);
    }
    const where = `case ${index}${slips.length ? ` (${slips.join(", ")})` : ""}`;
    const before = digest(home), homes = defaultHomes(home);
    const requests = createPanelRequests(openEngine({ home: path.join(root, `packdeck-${index}`), homes, allowRoots: [], registerWithCli: false }));
    const report = requests["packdeck.doctor"]({ folders: false });
    printsNoPart(`${JSON.stringify(report)}\n${JSON.stringify(healthNeeds({ health: { report, error: "" }, mcpServers: [] }))}`, servers, where);
    assert.deepEqual(report.unread.map(({ file }) => file.replaceAll("\\", "/")).sort(), damaged.sort(), where);
    assert.equal(digest(home), before, `${where} changed the home`);
  }
  assert.ok(tried.size === 16 && Math.min(...tried.values()) >= 5, `each slip in each agent's file: ${JSON.stringify([...tried])}`);
});
