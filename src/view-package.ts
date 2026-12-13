import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { frame, maxModule } from "../runner/protocol.ts";
import { templates } from "./harness-switch.ts";
import { builtins } from "./plugins.ts";
import { PackdeckError } from "./store.ts";

const reserved = new Set(builtins().flatMap(({ id, name }) => [id.split(":")[1], name.toLowerCase().replace(/[^a-z0-9]+/g, "-")]));
export function slug(id: string) {
  if (typeof id !== "string" || !/^code:[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || id.length > 53 || reserved.has(id.slice(5))) {
    throw new PackdeckError("Expected a unique code:name, not a built-in name");
  }
  return id.slice(5);
}

export function bounded(file: string, limit: number) {
  const info = fs.lstatSync(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.size > limit) throw new PackdeckError("Expected a bounded plain file without links");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(Number(info.size));
    const n = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const after = fs.fstatSync(fd, { bigint: true });
    if (n !== bytes.length || info.dev !== after.dev || info.ino !== after.ino || info.ctimeNs !== after.ctimeNs || info.size !== after.size) {
      throw new PackdeckError("File changed during review");
    }
    return { bytes, stamp: `${info.dev}:${info.ino}:${info.ctimeNs}` };
  } finally { fs.closeSync(fd); }
}

export const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const manifestLimit = 4096;
const moduleNames = { view: "view.wasm", harness: "harness.wasm" } as const;
export type PackagePoint = keyof typeof moduleNames;

// Each point has one exact contract: fixed permission, fixed destination shape and no other field.
function contractOf(value: Record<string, unknown>) {
  const { id, version, point, destination, template } = value;
  if (point !== "harness") return { schema: 1, id, version, point: "view", permissions: ["skills:status"], destination: "library" };
  if (typeof destination !== "string" || !/^agent:[a-z][a-z0-9-]{0,47}$/.test(destination) || typeof template !== "string" || !Object.hasOwn(templates, template)) return null;
  return { schema: 1, id, version, point, permissions: ["skill:switch"], destination, template };
}
function check(origin: string, installation: string, manifest: Buffer, module: Buffer) {
  if (typeof origin !== "string" || origin.length > 4096 || !path.isAbsolute(origin) || path.resolve(origin) !== origin ||
      typeof installation !== "string" || !/^[a-f0-9-]{36}$/.test(installation) || manifest.length > manifestLimit || module.length > maxModule ||
      !module.subarray(0, 8).equals(Buffer.of(0, 97, 115, 109, 1, 0, 0, 0))) throw new PackdeckError("Invalid local WebAssembly package");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(manifest);
  const value = JSON.parse(text);
  const { id, version } = value;
  slug(id);
  const contract = contractOf(value);
  // Canonical bytes exclude duplicate keys, aliases, additional privileges and ambiguous encodings.
  if (typeof version !== "string" || !/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/.test(version) ||
      !contract || text !== JSON.stringify(contract)) throw new PackdeckError("Expected a compact v1 skill status view or settings switch manifest, with no other fields");
  const point = contract.point as PackagePoint;
  const digest = hash(Buffer.concat([Buffer.from("Packdeck package v1\0"), frame(Buffer.from("manifest.json")), frame(manifest), frame(Buffer.from(moduleNames[point])), frame(module)]));
  return { contract, digest, module, origin, installation };
}

export function copyPackage(origin: string) {
  if (typeof origin !== "string" || !path.isAbsolute(origin) || path.resolve(origin) !== origin || fs.realpathSync.native(origin) !== origin) {
    throw new PackdeckError("Choose an absolute local folder without links");
  }
  const before = fs.lstatSync(origin, { bigint: true });
  const dir = fs.opendirSync(origin);
  const entries: string[] = [];
  try {
    for (let item; (item = dir.readSync());) {
      if (entries.length >= 2 || !item.isFile()) throw new PackdeckError("Choose only manifest.json and its one .wasm file, without links");
      entries.push(item.name);
    }
  } finally { dir.closeSync(); }
  const wasm = Object.values(moduleNames).find((name) => JSON.stringify(entries.sort()) === JSON.stringify(["manifest.json", name].sort()));
  if (!wasm) throw new PackdeckError("Expected manifest.json with view.wasm or harness.wasm only");
  const manifest = bounded(path.join(origin, "manifest.json"), manifestLimit).bytes;
  const module = bounded(path.join(origin, wasm), maxModule).bytes;
  const after = fs.lstatSync(origin, { bigint: true });
  if (!before.isDirectory() || before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs || fs.realpathSync.native(origin) !== origin) {
    throw new PackdeckError("Package changed during import");
  }
  const installation = randomUUID();
  const { contract } = check(origin, installation, manifest, module);
  if (moduleNames[contract.point as PackagePoint] !== wasm) throw new PackdeckError(`A ${contract.point} package needs ${moduleNames[contract.point as PackagePoint]}`);
  return { id: contract.id as string, destination: contract.destination as string, template: (contract as { template?: string }).template, data: encode(origin, installation, manifest, module) };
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
