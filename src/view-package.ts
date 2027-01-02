import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { frame, maxModule } from "../runner/protocol.ts";
import { templates } from "./harness-switch.ts";
import { checkLink, privateName } from "./net-guard.ts";
import { builtins } from "./plugins.ts";
import { PackdeckError } from "./store.ts";

const reserved = new Set(builtins().flatMap(({ id, name }) => [id.split(":")[1], name.toLowerCase().replace(/[^a-z0-9]+/g, "-")]));
export function slug(id: string) {
  if (typeof id !== "string" || !/^code:[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || id.length > 53 || reserved.has(id.slice(5))) {
    throw new PackdeckError("Expected a unique code:name, not a built-in name", "INVALID_USAGE");
  }
  return id.slice(5);
}

export function bounded(file: string, limit: number) {
  const info = fs.lstatSync(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.size > limit) throw new PackdeckError("Expected a bounded plain file without links", "REFUSED");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(Number(info.size));
    const n = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const after = fs.fstatSync(fd, { bigint: true });
    if (n !== bytes.length || info.dev !== after.dev || info.ino !== after.ino || info.ctimeNs !== after.ctimeNs || info.size !== after.size) {
      throw new PackdeckError("File changed during review", "CONFLICT");
    }
    return { bytes, stamp: `${info.dev}:${info.ino}:${info.ctimeNs}` };
  } finally { fs.closeSync(fd); }
}

export const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const manifestLimit = 4096;
export const kinds = ["view", "route", "source", "harness"] as const;
export type Kind = typeof kinds[number];
const moduleName = (point: Kind) => `${point}.wasm`;

// A route may name only these backends, and only models spelled as each provider's own: no other program,
// address or alias can stand behind one of these choices.
const models = {
  codex: /^gpt-[0-9][a-z0-9.-]{0,60}$/,
  "claude-code": /^(?:opus|sonnet|haiku|fable|claude-(?:opus|sonnet|haiku|fable)-[0-9][a-z0-9-]{0,60})$/,
};
export type Choice = { backend: keyof typeof models; model: string };

// Each point has one fixed permission and one kind of destination; the manifest says nothing else.
const expected = "Expected a compact v1 view, route, source or harness manifest, with no other fields";
function contractOf(point: unknown, destination: unknown, template: unknown) {
  const invalid = () => new PackdeckError(expected, "INVALID_USAGE");
  if (point === "view" && destination === "library") return { point, permissions: ["skills:status"], destination };
  if (point === "route" && Array.isArray(destination) && destination.length >= 1 && destination.length <= 8) {
    const choices = destination.map((choice): Choice => {
      const { backend, model } = (choice ?? {}) as Record<string, unknown>;
      if (typeof backend !== "string" || !Object.hasOwn(models, backend) || typeof model !== "string" || !models[backend as keyof typeof models].test(model)) {
        throw new PackdeckError("A route may offer only Codex gpt models and Claude Code Claude models", "REFUSED");
      }
      return { backend: backend as keyof typeof models, model };
    });
    if (new Set(choices.map((choice) => JSON.stringify(choice))).size !== choices.length) throw invalid();
    return { point, permissions: ["request:purpose"], destination: choices };
  }
  if (point === "source" && typeof destination === "string") {
    if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(destination) ||
        checkLink(`https://${destination}`).hostname !== destination || privateName(destination)) throw new PackdeckError("A source parser names one public host", "REFUSED");
    return { point, permissions: ["link:public"], destination };
  }
  if (point === "harness" && typeof destination === "string" && /^agent:[a-z][a-z0-9-]{0,47}$/.test(destination) && typeof template === "string" && Object.hasOwn(templates, template)) {
    return { point, permissions: ["skill:switch"], destination, template };
  }
  throw invalid();
}

function check(origin: string, installation: string, manifest: Buffer, module: Buffer) {
  if (typeof origin !== "string" || origin.length > 4096 || !path.isAbsolute(origin) || path.resolve(origin) !== origin ||
      typeof installation !== "string" || !/^[a-f0-9-]{36}$/.test(installation) || manifest.length > manifestLimit || module.length > maxModule ||
      !module.subarray(0, 8).equals(Buffer.of(0, 97, 115, 109, 1, 0, 0, 0))) throw new PackdeckError("Invalid local WebAssembly package", "INVALID_USAGE");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(manifest);
  const { id, version, point, destination, template } = JSON.parse(text);
  slug(id);
  const contract = { schema: 1, id: id as string, version: version as string, ...contractOf(point, destination, template) };
  // Canonical bytes exclude duplicate keys, aliases, additional privileges and ambiguous encodings.
  if (typeof version !== "string" || !/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/.test(version) ||
      text !== JSON.stringify(contract)) throw new PackdeckError(expected, "INVALID_USAGE");
  const digest = hash(Buffer.concat([Buffer.from("Packdeck package v1\0"), frame(Buffer.from("manifest.json")), frame(manifest), frame(Buffer.from(moduleName(contract.point as Kind))), frame(module)]));
  return { contract, digest, module, origin, installation };
}

const only = "Choose a folder holding only manifest.json and the view.wasm, route.wasm, source.wasm or harness.wasm its manifest names, without links";

export function copyPackage(origin: string) {
  if (typeof origin !== "string" || !path.isAbsolute(origin) || path.resolve(origin) !== origin || fs.realpathSync.native(origin) !== origin) {
    throw new PackdeckError("Choose an absolute local folder without links", "REFUSED");
  }
  const before = fs.lstatSync(origin, { bigint: true });
  const dir = fs.opendirSync(origin);
  const entries: string[] = [];
  try {
    for (let item; (item = dir.readSync());) {
      if (entries.length >= 2 || !item.isFile()) throw new PackdeckError(only, "INVALID_USAGE");
      entries.push(item.name);
    }
  } finally { dir.closeSync(); }
  const point = kinds.find((kind) => JSON.stringify([...entries].sort()) === JSON.stringify(["manifest.json", moduleName(kind)].sort()));
  if (!point) throw new PackdeckError(only, "INVALID_USAGE");
  const manifest = bounded(path.join(origin, "manifest.json"), manifestLimit).bytes;
  const module = bounded(path.join(origin, moduleName(point)), maxModule).bytes;
  const after = fs.lstatSync(origin, { bigint: true });
  if (!before.isDirectory() || before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs || fs.realpathSync.native(origin) !== origin) {
    throw new PackdeckError("Package changed during import", "CONFLICT");
  }
  const installation = randomUUID();
  const { contract } = check(origin, installation, manifest, module);
  if (contract.point !== point) throw new PackdeckError(only, "INVALID_USAGE");
  const { destination, template } = contract as { destination: unknown; template?: string };
  return { id: contract.id as string, destination: destination as string, template, data: encode(origin, installation, manifest, module) };
}

function encode(origin: string, installation: string, manifest: Buffer, module: Buffer) {
  return JSON.stringify({ origin, installation, manifest: manifest.toString("base64"), module: module.toString("base64") });
}

export function installed(home: string, file: string, id: string) {
  const { bytes, stamp } = bounded(file, 7 * 1024 * 1024);
  const record = JSON.parse(bytes.toString());
  const { origin, installation } = record;
  const manifest = Buffer.from(record.manifest, "base64");
  const module = Buffer.from(record.module, "base64");
  const pkg = check(origin, installation, manifest, module);
  if (pkg.contract.id !== id || !bytes.equals(Buffer.from(encode(origin, installation, manifest, module)))) throw new PackdeckError("Damaged installation");
  const scope = { ...pkg.contract, origin, installation, home, policy: 1, digest: pkg.digest, stamp };
  return { scope, module };
}
