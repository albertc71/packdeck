import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { crc32 } from "node:zlib";
import { SaxesParser } from "saxes";
import { fetchPublic, type NetworkOptions } from "./net-guard.ts";
import { resolvedPlace } from "./paths.ts";
import { checkWriteRoute, ensurePluginDirectory, replacePluginPath } from "./plugin-writes.ts";
import { atomicWrite } from "./transaction.ts";

export const LOGO_LIMIT = 256 * 1024;
const shapes = new Set(["path", "rect", "circle", "ellipse", "polygon", "polyline", "line"]);
const containers = new Set(["svg", "g", "defs", "linearGradient", "radialGradient", "stop", "clipPath"]);
const attributes = new Set("id viewBox width height x y x1 x2 y1 y2 cx cy r rx ry fx fy d points opacity transform fill-rule fill-opacity stroke-width stroke-linecap stroke-linejoin stroke-miterlimit stroke-opacity stroke-dasharray stroke-dashoffset offset gradientUnits gradientTransform preserveAspectRatio".split(" "));
const paint = new Set(["fill", "stroke", "stop-color", "clip-path"]);

// Rebuild only static geometry. Never copy text, styles, namespace declarations, links or animation, even from
// an otherwise valid SVG. Attribute values have already been entity-decoded by the XML parser.
function staticSvg(bytes: Buffer): Buffer | undefined {
  const xml = new SaxesParser();
  const out: string[] = [];
  let depth = 0, skip = 0, drawn = false;
  xml.on("doctype", () => { throw new Error("no document type in logos"); });
  xml.on("opentag", ({ name, attributes: attrs }) => {
    if (++depth > 64 || (depth === 1 && name !== "svg")) throw new Error("not a logo");
    if (skip || (!containers.has(name) && !shapes.has(name))) { skip++; return; }
    drawn ||= shapes.has(name);
    out.push(`<${name}`, depth === 1 ? ' xmlns="http://www.w3.org/2000/svg"' : "");
    for (const [key, value] of Object.entries(attrs)) {
      if (paint.has(key)) {
        if (!/^(?:#[a-f\d]{3,8}|[a-z]+|(?:rgb|hsl)a?\([\d.,% /+-]+\)|url\(#[\w.-]+\))$/i.test(value)) continue;
      } else if (!attributes.has(key) || !/^[\w.,% +()\t\n\r-]+$/.test(value)) continue;
      out.push(` ${key}="${value}"`);
    }
    out.push(">");
  });
  xml.on("closetag", ({ name }) => { depth--; if (skip) skip--; else out.push(`</${name}>`); });
  xml.write(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).close();
  if (drawn) return Buffer.from(out.join(""));
}

function png(bytes: Buffer): boolean {
  if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return false;
  let pixels = false;
  for (let i = 8; i + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(i), end = i + 8 + size;
    if (end + 4 > bytes.length || crc32(bytes.subarray(i + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const kind = bytes.toString("latin1", i + 4, i + 8);
    if (i === 8 && (kind !== "IHDR" || size !== 13 || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20))) return false;
    if (kind === "IDAT" && size) pixels = true;
    if (kind === "IEND") return size === 0 && pixels && end + 4 === bytes.length;
    i = end + 4;
  }
  return false;
}

function webp(bytes: Buffer): boolean {
  if (bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WEBP" || bytes.readUInt32LE(4) + 8 !== bytes.length) return false;
  let pixels = false;
  for (let i = 12; i < bytes.length;) {
    const size = bytes.readUInt32LE(i + 4), kind = bytes.toString("latin1", i, i + 4);
    if ((kind === "VP8L" && size >= 5 && bytes[i + 8] === 47) ||
        (kind === "VP8 " && size >= 10 && bytes.readUIntBE(i + 11, 3) === 0x9d012a) ||
        (kind === "ANMF" && size > 24)) pixels = true;
    i += 8 + size + size % 2;
    if (i > bytes.length) return false;
  }
  return pixels;
}

export function image(bytes: Buffer): string | undefined {
  if (!bytes.length || bytes.length > LOGO_LIMIT) return;
  try {
    const type = png(bytes) ? "png" : webp(bytes) ? "webp" : "svg+xml";
    const clean = type === "svg+xml" ? staticSvg(bytes) : bytes;
    if (clean && clean.length <= LOGO_LIMIT) return `data:image/${type};base64,${clean.toString("base64")}`;
  } catch { return undefined; }
}

export function checkedLogo(value?: string | null): string | undefined {
  if (!value || value.length > 350000 || !/^data:image\/(png|webp|svg\+xml);base64,[a-z0-9+/]+=*$/i.test(value)) return;
  const decoded = image(Buffer.from(value.slice(value.indexOf(",") + 1), "base64"));
  return decoded?.split(";", 1)[0] === value.split(";", 1)[0] ? decoded : undefined;
}

// The caller's signal, such as a cancelled Send's, ends the fetch at once, as the 10 s limit does.
export async function fetchLogo(link: string, network?: NetworkOptions, signal?: AbortSignal): Promise<string | null> {
  const limit = AbortSignal.timeout(10000);
  try {
    return image((await fetchPublic(link, network, { maxBytes: LOGO_LIMIT, signal: signal ? AbortSignal.any([signal, limit]) : limit })).bytes) ?? null;
  } catch { return null; }
}

export const logoPath = (home: string, id: string) => path.join(home, "agents", id, "logo");
export const logoHash = (uri: string) => createHash("sha256").update(uri).digest("hex");

export function readLogo(home: string, id: string, hash: string): string | undefined {
  try {
    const base = resolvedPlace(home);
    if (base === null) return undefined;
    const file = logoPath(base, id);
    checkWriteRoute(file);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > LOGO_LIMIT) return;
    const logo = image(fs.readFileSync(file));
    if (logo && logoHash(logo) === hash) return logo;
  } catch { return undefined; }
}

export function saveLogo(home: string, id: string, uri?: string): void {
  const base = resolvedPlace(home);
  if (base === null) throw new Error(`${home} is reached through a link or could not be checked`);
  const file = logoPath(base, id);
  checkWriteRoute(file);
  if (!uri) {
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) replacePluginPath(file);
    return;
  }
  ensurePluginDirectory(path.dirname(file));
  atomicWrite(file, Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64"), () => {
    if (resolvedPlace(home) !== base) throw new Error(`${home} is reached through a link or moved while Packdeck was writing it`);
  });
}
