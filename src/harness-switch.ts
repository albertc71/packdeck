import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { agentRegistry } from "./agent-plugins.ts";
import { insideSource, pathsOverlap, routeLeaf } from "./paths.ts";
import { loadPlugins } from "./plugins.ts";
import { PackdeckError, rootSkills, type CliErrorCode } from "./store.ts";
import { editTomlStringArray, readTomlValue, tomlArrayValueItems, tomlStatements } from "./toml-edit.ts";
import { atomicWrite, atomicWriteSettings } from "./transaction.ts";
import type { Homes } from "./types.ts";
import type { RestoreRun } from "./restore-plan.ts";

// The host's reviewed adapters. A plugin names one; it never supplies a file, a key or bytes.
export const templates = {
  "json-disabled-list": { file: "settings.json", format: "json", form: "list", field: "skills.disabled" },
  "json-boolean": { file: "settings.json", format: "json", form: "boolean", field: "skills.<skill>.enabled" },
  "toml-disabled-list": { file: "config.toml", format: "toml", form: "list", field: "skills.disabled" },
  "toml-boolean": { file: "config.toml", format: "toml", form: "boolean", field: "skills.<skill>.enabled" },
} as const;
export type Template = keyof typeof templates;

const settingsNames = ["settings.json", "config.toml"];
const settingsLimit = 256 * 1024;
const skillName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const refuse = (why: string, code: CliErrorCode = "REFUSED") => new PackdeckError(why, code);

export interface Binding {
  agent: string;
  name: string;
  // The Agent's own words for making it read its settings again.
  reload: string;
  template: Template;
  file: string;
  field: string;
  folders: string[];
  identity: string;
}

function identity(dir: string, home: string) {
  const info = routeLeaf(dir, home);
  if (!info?.isDirectory()) throw refuse(`${dir} must be a plain folder without links`);
  return `${info.dev}:${info.ino}`;
}

// The target is derived from the Agent's registered folders, so a moved, shared or built-in harness cannot be named.
export function bindHarness(homes: Homes, destination: string, template: Template): Binding {
  const home = path.resolve(homes.userHome ?? os.homedir());
  const plugins = loadPlugins(homes.packdeck).plugins;
  const plugin = plugins.find((item) => item.id === destination);
  if (!plugin?.manifest) throw refuse(`Settings switches need an Agent you added; ${destination} is not one`);
  const registry = agentRegistry(homes, plugins);
  const resolved = registry.resolved.get(plugin.manifest);
  if (!resolved || registry.unavailable.has(destination)) throw refuse(`${plugin.name}'s folders are missing or changed`);
  const own = resolved.roots.filter((root) => root.manifest);
  const parents = new Set(own.map((root) => path.dirname(root.path)));
  if (parents.size !== 1) throw refuse(`${plugin.name} needs its own skill folders under one settings folder`);
  const [folder] = parents;
  if (folder === home || !insideSource(folder, home)) throw refuse(`${folder} is not a settings folder below your home folder`);
  const builtIn = [homes.packdeck, homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi,
    ...homes.skillRoots.filter((root) => !root.manifest).map((root) => root.path)];
  if (builtIn.some((other) => other !== undefined && pathsOverlap(folder, other))) throw refuse(`${folder} belongs to Packdeck or a built-in harness, whose settings plugins cannot switch`);
  for (const [other, spec] of registry.resolved) {
    if (other !== plugin.manifest && spec.roots.some((root) => root.manifest && pathsOverlap(folder, root.path))) throw refuse(`${folder} is shared with another Agent`);
  }
  return {
    agent: destination, name: plugin.name, reload: plugin.manifest.reload, template, field: templates[template].field,
    file: path.join(folder, templates[template].file), folders: resolved.stamps, identity: identity(folder, home),
  };
}

export function assertHarnessOn(homes: Homes, binding: Binding): void {
  if (!loadPlugins(homes.packdeck).plugins.find((item) => item.id === binding.agent)?.enabled) throw refuse(`Switch ${binding.name} on in Plugins first`);
}

// Read only through a plain route to one unlinked plain file; stamp tells a replaced file from an unchanged one.
function readPlain(file: string): { text: string; stamp: string; mode: number } {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) throw refuse(`${file} does not exist`, "NOT_FOUND");
  if (!info.isFile() || info.nlink !== 1n || fs.realpathSync.native(path.dirname(file)) !== path.dirname(file)) throw refuse(`${file} is linked or redirected; settings must be one plain file`);
  if (info.size > BigInt(settingsLimit)) throw refuse(`${file} is too large to switch safely`);
  const bytes = fs.readFileSync(file);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes)) throw refuse(`${file} is not UTF-8 text`);
  return { text, stamp: `${info.dev}:${info.ino}:${info.ctimeNs}`, mode: Number(info.mode) & 0o777 };
}

export function readSettings(file: string) {
  const folder = path.dirname(file);
  const present = settingsNames.filter((name) => fs.lstatSync(path.join(folder, name), { throwIfNoEntry: false }));
  if (present.length > 1) throw refuse(`${folder} holds both ${present.join(" and ")}, so the settings in use are ambiguous`);
  return readPlain(file);
}

type Node = { start: number; end: number; members?: Map<string, Node>; items?: Node[] };

// JSON.parse keeps the last of two equal keys, so spans are read here and a duplicate is refused.
function jsonTree(text: string): Node {
  JSON.parse(text);
  let at = 0;
  const space = () => { while (/[ \t\r\n]/.test(text[at] ?? "")) at++; };
  const string = () => {
    const start = at;
    for (at++; text[at] !== '"'; at++) if (text[at] === "\\") at++;
    return JSON.parse(text.slice(start, ++at)) as string;
  };
  const value = (): Node => {
    space();
    const start = at;
    if (text[at] === "{" || text[at] === "[") {
      const object = text[at++] === "{";
      const members = new Map<string, Node>();
      const items: Node[] = [];
      for (space(); text[at] !== "}" && text[at] !== "]"; space()) {
        if (object) {
          const key = string();
          if (members.has(key)) throw refuse(`the settings repeat the key ${JSON.stringify(key)}`);
          space();
          at++;
          members.set(key, value());
        } else items.push(value());
        space();
        if (text[at] === ",") at++;
      }
      at++;
      return { start, end: at, ...(object ? { members } : { items }) };
    }
    if (text[at] === '"') string();
    else while (at < text.length && !/[ \t\r\n,\]}]/.test(text[at])) at++;
    return { start, end: at };
  };
  return value();
}

interface Entry { enabled: boolean; write: (enabled: boolean) => string }
const unrecognised = (field: string) => refuse(`the settings do not hold ${field} in the recognised form`);

function jsonEntry(text: string, form: "list" | "boolean", name: string): Entry {
  let tree: Node;
  try { tree = jsonTree(text); }
  catch (error) { throw error instanceof PackdeckError ? error : refuse("the settings are not plain JSON"); }
  const skills = tree.members?.get("skills")?.members;
  const scalar = (node: Node) => JSON.parse(text.slice(node.start, node.end)) as unknown;
  const own = skills?.get(name)?.members?.get("enabled");
  if (form === "boolean") {
    const value = own && scalar(own);
    if (!own || typeof value !== "boolean" || skills!.has("disabled")) throw unrecognised(`skills.${name}.enabled`);
    return { enabled: value, write: (enabled) => text.slice(0, own.start) + String(enabled) + text.slice(own.end) };
  }
  const list = skills?.get("disabled");
  const values = list?.items?.map(scalar);
  if (!list || !values || values.some((item) => typeof item !== "string") || new Set(values).size !== values.length || [...skills!.values()].some((node) => node.members?.has("enabled"))) throw unrecognised("skills.disabled");
  const items = list.items!;
  const index = values.indexOf(name);
  return {
    enabled: index === -1,
    write(enabled) {
      if (enabled === (index === -1)) return text;
      if (!enabled) {
        const item = JSON.stringify(name);
        const last = items.at(-1);
        if (!last) return text.slice(0, list.start + 1) + item + text.slice(list.start + 1);
        // The new item copies what stands before the last one, so a list on several lines stays so.
        const before = text.slice(items.length > 1 ? items.at(-2)!.end : list.start + 1, last.start);
        const gap = before.slice(before.indexOf(",") + 1);
        return text.slice(0, last.end) + "," + (gap || (items.length > 1 ? "" : " ")) + item + text.slice(last.end);
      }
      if (items.length === 1) return text.slice(0, list.start + 1) + text.slice(list.end - 1);
      const [from, to] = index === items.length - 1 ? [items[index - 1].end, items[index].end] : [items[index].start, items[index + 1].start];
      return text.slice(0, from) + text.slice(to);
    },
  };
}

function tomlEntry(text: string, form: "list" | "boolean", name: string): Entry {
  const ownHeader = `[skills.${/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)}]`;
  const headers = new Set<string>();
  const keys = new Set<string>();
  const found = new Map<string, number>();
  let table = "";
  for (const statement of tomlStatements(text)) {
    if ("header" in statement) {
      table = statement.header;
      if (/^\[\[skills[.\]]/.test(table) || (/^\[skills[.\]]/.test(table) && headers.has(table))) throw unrecognised("skills");
      headers.add(table);
      continue;
    }
    if (!statement.keys) throw refuse("the settings hold a line that is not recognised TOML");
    const skillsTable = /^\[skills[.\]]/.test(table);
    if ((table === "" && statement.keys[0] === "skills") || (skillsTable && statement.keys.length > 1)) throw unrecognised("skills");
    if (!skillsTable) continue;
    const key = `${table} ${statement.keys[0]}`;
    if (keys.has(key)) throw refuse(`the settings repeat ${statement.keys[0]} in ${table}`);
    keys.add(key);
    found.set(key, statement.valueStart);
  }
  const own = found.get(`${ownHeader} enabled`);
  if (form === "boolean") {
    const value = own === undefined ? null : /^(true|false)(?=[ \t]*(?:#[^\n]*)?\r?(?:\n|$))/.exec(text.slice(own));
    if (!value || found.has("[skills] disabled") || found.has(`[skills] ${name}`)) throw unrecognised(`skills.${name}.enabled`);
    return { enabled: value[1] === "true", write: (enabled) => text.slice(0, own) + String(enabled) + text.slice(own! + value[1].length) };
  }
  const at = found.get("[skills] disabled");
  if (at === undefined || [...found.keys()].some((key) => key.startsWith("[skills.") && key.endsWith(" enabled")) || [...headers].some((header) => header.startsWith("[skills.disabled"))) throw unrecognised("skills.disabled");
  let raw: string;
  try { raw = readTomlValue(text, at); }
  catch { throw unrecognised("skills.disabled"); }
  const shape = raw.replace(/"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*/g, (token) => (token.startsWith("#") ? "" : "S")).replace(/\s/g, "");
  if (!/^\[(?:S(?:,S)*,?)?\]$/.test(shape) || !/^[ \t]*(?:#[^\n]*)?\r?(?:\n|$)/.test(text.slice(at + raw.length))) throw unrecognised("skills.disabled");
  const values = tomlArrayValueItems(raw);
  if (new Set(values).size !== values.length) throw unrecognised("skills.disabled");
  return {
    enabled: !values.includes(name),
    write(enabled) {
      const next = editTomlStringArray(text, "skills", "disabled", enabled ? [] : [{ value: name, literal: false }], enabled ? [name] : []);
      // The editor ends a last line that had no ending; that byte is not part of the entry.
      return text.endsWith("\n") || !next.endsWith("\n") ? next : next.replace(/\r?\n$/, "");
    },
  };
}

export function switchEntry(text: string, template: Template, name: string): Entry {
  if (!skillName.test(name)) throw refuse(`${JSON.stringify(name)} is not a skill name the settings can hold safely`);
  const { format, form } = templates[template];
  return (format === "json" ? jsonEntry : tomlEntry)(text, form, name);
}

// Only skills in the Agent's own folders are offered, never one another harness also reads.
export function harnessSkills(homes: Homes, binding: Binding) {
  const plugins = loadPlugins(homes.packdeck).plugins;
  const manifest = plugins.find((item) => item.id === binding.agent)?.manifest;
  const resolved = manifest && agentRegistry(homes, plugins).resolved.get(manifest);
  if (!resolved) throw refuse(`${binding.name}'s folders are missing or changed`);
  const skills = resolved.roots.filter((root) => root.manifest).flatMap((root) => rootSkills(root, []));
  if (skills.length > 256) throw refuse(`${binding.name} holds more than 256 skills`);
  return skills.map((skill) => ({
    name: skill.name, directory: skill.directory,
    problem: skill.unreadable ? "SKILL.md could not be read" : skill.isSymlink ? "linked skill folder" : skills.filter((other) => other.name.toLowerCase() === skill.name.toLowerCase()).length > 1 ? "two skills share this name" : null,
  }));
}

// The one changed stretch between two texts, enough to put the earlier bytes back without keeping the file.
export interface Splice { at: number; removed: string; inserted: string }
export function spliceOf(before: string, after: string): Splice {
  let at = 0;
  while (at < before.length && before[at] === after[at]) at++;
  let tail = 0;
  while (tail < before.length - at && tail < after.length - at && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return { at, removed: before.slice(at, before.length - tail), inserted: after.slice(at, after.length - tail) };
}

// The whole lines the change touches, as they were and as they will be.
export function affected(before: string, after: string): { before: string; after: string } {
  const { at, removed, inserted } = spliceOf(before, after);
  const lines = (text: string, length: number) => {
    const start = text.lastIndexOf("\n", at - 1) + 1;
    const end = text.indexOf("\n", at + length);
    return text.slice(start, end === -1 ? text.length : end).replace(/\r$/, "");
  };
  return { before: lines(before, removed.length), after: lines(after, inserted.length) };
}

export const RECORD_FILE = "harness-switches.json";
export interface SwitchRecord {
  id: string;
  template: Template;
  file: string;
  identity: string;
  agent: string;
  agentId?: string;
  skill: string;
  // The state Packdeck wrote; the state before it was the other one.
  enabled: boolean;
  after: string;
  splice: Splice;
}

export function readRecords(home: string): SwitchRecord[] {
  const file = path.join(home, RECORD_FILE);
  if (!fs.existsSync(file)) return [];
  const value = JSON.parse(readPlain(file).text) as { version?: number; switches?: SwitchRecord[] };
  if (value.version !== 1 || !Array.isArray(value.switches)) throw refuse(`${RECORD_FILE} is not a record this version reads`);
  return value.switches;
}

export const recordText = (switches: SwitchRecord[]) => JSON.stringify({ version: 1, switches }, null, 2) + "\n";

export function switchRecord(binding: Binding, skill: string, enabled: boolean, before: string, after: string): SwitchRecord {
  return { id: randomUUID(), template: binding.template, file: binding.file, identity: binding.identity, agent: binding.name, agentId: binding.agent.slice("agent:".length), skill, enabled, after: sha(after), splice: spliceOf(before, after) };
}

function replaceSettings(file: string, text: string, confirm: () => void) {
  atomicWriteSettings(file, text, { confirm });
}

// A display name (all older records have) can belong to several Agents. Full Restore can still use those records
// without a registered Agent, but a scoped write needs the same binding to the same settings directory.
export function switchOwner(record: SwitchRecord, homes: Homes): string | undefined {
  if (!record.agentId) return;
  try {
    const binding = bindHarness(homes, `agent:${record.agentId}`, record.template);
    if (binding.file === record.file && binding.identity === record.identity) return record.agentId;
  } catch { return undefined; }
}

export function restoreSwitches(home: string, switchedAgents: Set<string>, run?: RestoreRun, homes?: Homes): string[] {
  const notices: string[] = [];
  let records: SwitchRecord[];
  try { records = readRecords(home); }
  catch (error) {
    run?.note("kept", "harness skill switches", path.join(home, RECORD_FILE), (error as Error).message);
    return [`Packdeck could not read its record of harness skill switches, so it left those settings as they are: ${(error as Error).message}`];
  }
  if (records.length === 0) return notices;
  const scopedAgent = run?.scope.kind === "agent" ? run.scope.agent : null;
  const left: SwitchRecord[] = [];
  for (const record of records.toReversed()) {
    if (scopedAgent !== null && (!homes || switchOwner(record, homes) !== scopedAgent)) {
      left.unshift(record);
      continue;
    }
    const what = `${record.skill} in ${record.file}`;
    const listed = `${record.agent} switch for ${record.skill}`;
    try {
      const folder = path.dirname(record.file);
      const info = fs.lstatSync(folder);
      if (!info.isDirectory() || `${info.dev}:${info.ino}` !== record.identity || fs.realpathSync.native(folder) !== folder) throw refuse(`${folder} moved or was replaced`);
      const onDisk = readSettings(record.file).text;
      const text = run?.held(record.file) ?? onDisk;
      let next: string;
      if (sha(text) === record.after) {
        const { at, removed, inserted } = record.splice;
        next = text.slice(0, at) + removed + text.slice(at + inserted.length);
      } else {
        const entry = switchEntry(text, record.template, record.skill);
        if (entry.enabled !== record.enabled) {
          run?.note("kept", listed, record.file, "it was changed after Packdeck switched it");
          continue;
        }
        next = entry.write(!record.enabled);
      }
      if (run?.dry) run.leftOut(record.file, next);
      else {
        replaceSettings(record.file, next, () => {
          if (readSettings(record.file).text !== text) throw refuse(`${record.file} changed while Restore ran`, "CONFLICT");
        });
      }
      switchedAgents.add(record.agentId ? `agent:${record.agentId}` : record.agent);
      run?.note("returned", listed, record.file);
    } catch (error) {
      left.unshift(record);
      notices.push(`Packdeck did not restore the ${record.agent} switch for ${what}: ${(error as Error).message}`);
      run?.note("kept", listed, record.file, (error as Error).message);
    }
  }
  if (run?.dry || (scopedAgent !== null && left.length === records.length)) return notices;
  try {
    atomicWrite(path.join(home, RECORD_FILE), recordText(left), undefined, undefined, 0o600);
  } catch (error) {
    notices.push(`Packdeck could not update its record of harness skill switches: ${(error as Error).message}`);
  }
  return notices;
}
