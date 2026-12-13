import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openEngine } from "../src/engine.ts";
import { codeViews } from "../src/code-views.ts";
import { homesFromEnv } from "../src/paths.ts";

export const id = "code:orbit-switches";
export const manifestFor = (template: string, destination = "agent:orbit") =>
  ({ schema: 1, id, version: "1.0.0", point: "harness", permissions: ["skill:switch"], destination, template });

const leb = (value: number): number[] => (value < 64 ? [value] : [(value & 127) | 128, ...leb(value >> 7)]);
const unsigned = (value: number): number[] => (value < 128 ? [value] : [(value & 127) | 128, ...unsigned(value >>> 7)]);
const sized = (bytes: number[]) => [...unsigned(bytes.length), ...bytes];
const name = (text: string) => sized([...Buffer.from(text)]);
const int = (value: number) => [0x41, ...leb(value)];
const copy = [0xfc, 0x0a, 0x00, 0x00];

// A real module for the real worker. The host's input is {"skill":"<32 hex>","current":<bool>,"desired":<not current>,...}:
// the first 43 bytes name the skill and byte 54 starts the current state. Member keeps that literal as the new
// membership; boolean writes its opposite as the new value.
export function switchModule(field: "member" | "boolean"): Buffer {
  const member = ',"member":';
  const values = [',"value":false}', ',"value":true}'];
  const current = [...int(54), 0x2d, 0x00, 0x00];
  // Read once into a local: the copies below overwrite byte 54.
  const remember = [...current, ...int("t".charCodeAt(0)), 0x46, 0x21, 0x01];
  const isTrue = [0x20, 0x01];
  const length = [...int(4), ...int(5), ...isTrue, 0x1b];
  const body = [...remember, ...(field === "member" ? [
    ...int(43), ...int(1024), ...int(member.length), ...copy,
    ...int(53), ...int(54), ...length, ...copy,
    ...int(53), ...length, 0x6a, ...int("}".charCodeAt(0)), 0x3a, 0x00, 0x00,
    ...int(54), ...length, 0x6a, 0xad,
  ] : [
    ...int(43), ...int(1024), ...int(1056), ...isTrue, 0x1b, ...int(values[0].length), ...int(values[1].length), ...isTrue, 0x1b, ...copy,
    ...int(43), ...int(values[0].length), ...int(values[1].length), ...isTrue, 0x1b, 0x6a, 0xad,
  ])];
  const data = field === "member" ? [[1024, member] as const] : [[1024, values[0]] as const, [1056, values[1]] as const];
  const section = (kind: number, bytes: number[]) => [kind, ...sized(bytes)];
  return Buffer.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [1, 0x60, 1, 0x7f, 1, 0x7e]),
    ...section(3, [1, 0]),
    ...section(5, [1, 0, 1]),
    ...section(7, [2, ...name("memory"), 2, 0, ...name("packdeck_v1"), 0, 0]),
    ...section(10, [1, ...sized([1, 1, 0x7f, ...body, 0x0b])]),
    ...section(11, [data.length, ...data.flatMap(([at, text]) => [0, ...int(at), 0x0b, ...name(text)])]),
  ]);
}

export function switchPackage(root: string, template = "json-disabled-list", folderName = "orbit-switches") {
  const folder = path.join(root, folderName);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifestFor(template)));
  fs.writeFileSync(path.join(folder, "harness.wasm"), switchModule(template.endsWith("list") ? "member" : "boolean"));
  return folder;
}

// The grant and worker are Linux x64 only, as for every local code plugin.
export const only = { skip: process.platform !== "linux" || process.arch !== "x64" };
export type Views = ReturnType<typeof codeViews>;
export type Invoke = Parameters<Views["open"]>[1];

// Stands in for the sandbox only: the fixture's real module runs in this process.
export const guest: Invoke = async (module, _point, _generation, input, _signal, dispatch) => {
  await null; // the worker asks for its input only after the launch returns
  dispatch!(() => {});
  const { instance } = await WebAssembly.instantiate(module as Uint8Array<ArrayBuffer>);
  const memory = instance.exports.memory as WebAssembly.Memory;
  new Uint8Array(memory.buffer).set(input);
  const out = (instance.exports.packdeck_v1 as (length: number) => bigint)(input.byteLength);
  return JSON.parse(Buffer.from(memory.buffer, Number(out >> 32n), Number(out & 0xffffffffn)).toString());
};
export const answering = (reply: (input: { skill: string; current: boolean; desired: boolean }) => object): Invoke =>
  async (_module, _point, _generation, input, _signal, dispatch) => { await null; dispatch!(() => {}); return reply(JSON.parse(Buffer.from(input).toString())); };

export const settingsFile = (template: string) => (template.startsWith("json") ? "settings.json" : "config.toml");
export const listed = '{\n  "skills": {\n    "disabled": []\n  }\n}\n';

export function scratch(t: import("node:test").TestContext, template = "json-disabled-list", settings = listed, skills = ["alpha", "beta"]) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-harness-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env: Record<string, string> = { HOME: dir, PACKDECK_HOME: path.join(dir, "packdeck") };
  for (const name of ["CLAUDE", "CODEX", "GEMINI", "GROK", "PI"]) env[`PACKDECK_${name}_HOME`] = path.join(dir, `.${name.toLowerCase()}`);
  for (const name of ["CLAUDE", "AGENTS", "GROK", "CODEX", "GEMINI", "CURSOR", "CURSOR_SYSTEM", "PI", "COPILOT", "KIMI", "KIMI_CODE", "CONFIG_AGENTS", "OPENCODE"]) env[`PACKDECK_${name}_SKILLS`] = path.join(dir, "builtin", name.toLowerCase());
  const homes = homesFromEnv(env, dir);
  const orbit = path.join(dir, ".orbit");
  for (const name of skills) {
    fs.mkdirSync(path.join(orbit, "skills", name), { recursive: true });
    fs.writeFileSync(path.join(orbit, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\nDo ${name}.\n`);
  }
  const file = path.join(orbit, settingsFile(template));
  fs.writeFileSync(file, settings);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
  engine.plugins.apply({ operations: [{ op: "add", id: "agent:orbit", manifest: { id: "orbit", name: "Orbit", skills: [{ path: path.join(orbit, "skills"), switch: "quarantine" }], reload: "restart Orbit" } }] });
  const views = codeViews(homes.packdeck, () => homes);
  const read = () => fs.readFileSync(file, "utf8");
  const approve = () => {
    views.add(switchPackage(dir, template));
    views.review(id).apply();
  };
  const preview = (name: string, invoke = guest) => {
    const offered = views.switches(id);
    return offered.propose(offered.rows.find((row) => row.name === name)!.ref, invoke, new AbortController().signal);
  };
  const flip = async (name: string) => (await preview(name)).apply();
  return { dir, env, homes, home: homes.packdeck, orbit, file, engine, views, read, approve, preview, flip };
}
