import { randomBytes, timingSafeEqual } from "node:crypto";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { PackdeckError } from "./store.ts";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Buffer>;
  close(): void;
}

// The transport receives an address that has already passed the public-address check, and must
// connect to exactly that address so a second DNS answer cannot point the request elsewhere.
export type Transport = (url: URL, address: ResolvedAddress, signal: AbortSignal) => Promise<TransportResponse>;

export interface NetworkOptions {
  lookup?: (host: string) => Promise<ResolvedAddress[]>;
  transport?: Transport;
  // Opens the https connection that carries Git's requests to the checked address; like transport,
  // it must connect to exactly that address.
  connect?: (address: ResolvedAddress, port: number, servername: string | undefined) => tls.TLSSocket;
}

export const FETCH_LIMIT_BYTES = 100 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 120000;
const MAX_REDIRECTS = 5;

function ipv4Number(address: string): number {
  return address.split(".").reduce((total, part) => total * 256 + Number(part), 0);
}

function inV4(address: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((ipv4Number(address) & mask) >>> 0) === ((ipv4Number(base) & mask) >>> 0);
}

const privateV4: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];

export function expandV6(address: string): number[] | null {
  let text = address.toLowerCase().replace(/%.*$/, "");
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    if (!net.isIPv4(v4[1])) return null;
    const value = ipv4Number(v4[1]);
    text = text.slice(0, -v4[1].length) + `${(value >>> 16).toString(16)}:${(value & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail].map((group) => parseInt(group, 16));
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null;
}

export function isPublicAddress(address: string): boolean {
  if (net.isIPv4(address)) return !privateV4.some(([base, bits]) => inV4(address, base, bits));
  if (!net.isIPv6(address)) return false;
  const groups = expandV6(address);
  if (!groups) return false;
  const embedded = (high: number, low: number) => `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`;
  if (groups.slice(0, 5).every((group) => group === 0) && (groups[5] === 0xffff || groups[5] === 0)) {
    // ::ffff:a.b.c.d and the deprecated ::a.b.c.d both reach an IPv4 address; :: and ::1 fall in 0.0.0.0/8.
    return isPublicAddress(embedded(groups[6], groups[7]));
  }
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) return isPublicAddress(embedded(groups[6], groups[7]));
  if (groups[0] === 0x2002) return isPublicAddress(embedded(groups[1], groups[2]));
  // 2001::/23 holds protocol assignments, mostly not globally reachable (Teredo, benchmarking, the retired ORCHID).
  // The IANA registry marks these more-specific entries in it globally reachable, so they stay public: the PCP, TURN
  // and DNS-SD SRP anycast addresses 2001:1::1-3, AMT 2001:3::/32, AS112 2001:4:112::/48, ORCHIDv2 2001:20::/28
  // and drone remote ID 2001:30::/28. 3fff::/20 is the second documentation prefix.
  if (groups[0] === 0x2001 && groups[1] < 0x200) {
    const anycast = groups[1] === 1 && groups.slice(2, 7).every((group) => group === 0) && groups[7] >= 1 && groups[7] <= 3;
    return anycast || groups[1] === 3 || (groups[1] === 4 && groups[2] === 0x112) || (groups[1] >= 0x20 && groups[1] <= 0x3f);
  }
  if (groups[0] === 0x3fff && groups[1] < 0x1000) return false;
  if ((groups[0] & 0xfe00) === 0xfc00) return false;
  if ((groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xffc0) === 0xfec0) return false;
  if ((groups[0] & 0xff00) === 0xff00) return false;
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false;
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return false;
  return (groups[0] & 0xe000) === 0x2000;
}

// Stricter than checkLink, for a host a code parser is given or names. The network this computer is on answers a
// name without a dot and its home.arpa. A name ending in a dot is refused too, so no second spelling of a private
// name passes these checks.
export function privateName(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, "");
  return !net.isIP(name) && (!name.includes(".") || name.endsWith(".") || name === "home.arpa" || name.endsWith(".home.arpa"));
}

export function checkLink(value: string | URL): URL {
  let url: URL;
  try {
    url = typeof value === "string" ? new URL(value) : value;
  } catch {
    throw new PackdeckError("enter a public https link", "INVALID_USAGE");
  }
  if (url.protocol !== "https:") throw new PackdeckError(`${url.protocol.replace(/:$/, "")} links are refused; use a public https link`, "REFUSED");
  if (url.username || url.password) throw new PackdeckError("links with credentials are refused", "REFUSED");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) throw new PackdeckError("private and loopback addresses are refused", "REFUSED");
  if (net.isIP(host) && !isPublicAddress(host)) throw new PackdeckError("private and loopback addresses are refused", "REFUSED");
  return url;
}

async function systemLookup(host: string): Promise<ResolvedAddress[]> {
  const found = await dns.promises.lookup(host, { all: true, verbatim: true });
  return found.map((entry) => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 }));
}

export async function resolvePublic(url: URL, network: NetworkOptions = {}, signal?: AbortSignal): Promise<ResolvedAddress> {
  // Racing the lookup against an abort that already happened would still start it and send the
  // hostname to the resolver, so a stage cancelled before this point stops here instead.
  if (signal?.aborted) throw stopReason(signal);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) return { address: host, family: net.isIPv6(host) ? 6 : 4 };
  let addresses: ResolvedAddress[];
  let stopped: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    stopped = () => reject(new PackdeckError("import stopped"));
    if (signal?.aborted) stopped();
    signal?.addEventListener("abort", stopped, { once: true });
  });
  try {
    addresses = await Promise.race([(network.lookup ?? systemLookup)(host), aborted]);
  } catch (error) {
    if (signal?.aborted) throw stopReason(signal);
    throw new PackdeckError(`${host} could not be found`);
  } finally {
    if (stopped) signal?.removeEventListener("abort", stopped);
    aborted.catch(() => {});
  }
  if (addresses.length === 0) throw new PackdeckError(`${host} could not be found`);
  // Every answer must be public: a name that also points at a private address is refused outright.
  if (addresses.some((entry) => !isPublicAddress(entry.address))) throw new PackdeckError(`${host} points at a private or loopback address`, "REFUSED");
  return addresses[0];
}

const defaultConnect = (address: ResolvedAddress, port: number, servername: string | undefined) => {
  const options = { host: address.address, port, family: address.family, servername };
  return tls.connect(options);
};

const defaultTransport: Transport = (url, address, signal) => new Promise((resolve, reject) => {
  const request = https.request(url, {
    method: "GET",
    signal,
    agent: false,
    servername: net.isIP(url.hostname.replace(/^\[|\]$/g, "")) ? undefined : url.hostname,
    lookup: (_host, options, callback) => {
      if ((options as { all?: boolean }).all) (callback as unknown as (error: null, addresses: { address: string; family: number }[]) => void)(null, [address]);
      else callback(null, address.address, address.family);
    },
    headers: { "user-agent": "packdeck", accept: "*/*", "accept-encoding": "identity" },
  }, (response) => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: response, close: () => response.destroy() }));
  request.on("error", reject);
  request.end();
});

// The same network with each lookup, request and Git connection started through allow, which throws to refuse it.
export function guardedNetwork(network: NetworkOptions, allow: <T>(start: () => T) => T): NetworkOptions {
  return {
    lookup: (host) => allow(() => (network.lookup ?? systemLookup)(host)),
    transport: (url, address, signal) => allow(() => (network.transport ?? defaultTransport)(url, address, signal)),
    connect: (address, port, servername) => allow(() => (network.connect ?? defaultConnect)(address, port, servername)),
  };
}

export interface FetchedFile {
  url: URL;
  bytes: Buffer;
}

// A stage's signal aborts with a PackdeckError naming why: cancelled, or past the stage's deadline.
export function stopReason(signal: AbortSignal): PackdeckError {
  return signal.reason instanceof PackdeckError ? signal.reason : new PackdeckError("download took too long");
}

export interface Tunnel {
  // Where Git sends its requests for the repository, in place of the repository's own address.
  url: string;
  // The Authorization header's value every request must carry.
  authorization: string;
  // The bytes the source has sent through every request so far.
  readonly received: number;
  // From now on, holds what the source sends in answer to a request that can bring a pack once
  // `bytes` of that answer have arrived, until release, so Git can finish nothing past that point
  // before the caller has read what it needs from Git first. From then on every request stops once
  // the source has sent maxBytes in all.
  holdAfter(bytes: number, maxBytes: number): void;
  release(): void;
  close(): void;
}

// Git's https goes through Packdeck rather than straight to the source: Git sends plain HTTP to
// this server on this computer, which passes only the smart protocol's two requests for the one
// repository on, over https to the checked address alone. Seeing Git's requests whole, it knows
// which answers can bring a pack: those to upload-pack's requests with a body, other than a request
// for the list of refs. It counts what the source sends; once that passes maxBytes it stops every
// request and calls overLimit, so Git cannot keep writing past the limit while nothing is watching.
// Every program on this computer can reach the port, so a request is served only when it carries
// the random authorization. That is a secret, not a check of which program sends it: Packdeck
// hands it to Git alone, and any program that learned it could use the forwarder. It is a header
// rather than part of url because Git passes the address its remote helper uses as an argument,
// which other programs can see and Git's trace records, while Git's traces hide Authorization
// headers.
export function openTunnel(remote: URL, address: ResolvedAddress, maxBytes: number, overLimit: () => void, connect: NonNullable<NetworkOptions["connect"]> = defaultConnect): Promise<Tunnel> {
  let received = 0;
  let holdBytes: number | null = null;
  const held: (() => void)[] = [];
  const authorization = `Bearer ${randomBytes(32).toString("hex")}`;
  const secret = Buffer.from(authorization);
  const repository = remote.pathname.replace(/\/+$/, "");
  const port = Number(remote.port || 443);
  const host = remote.hostname.replace(/^\[|\]$/g, "");
  const servername = net.isIP(host) ? undefined : host;
  const open = new Set<{ destroy(): void }>();
  const track = <T extends { destroy(): void; once(event: "close", listener: () => void): unknown }>(item: T) => {
    open.add(item);
    item.once("close", () => open.delete(item));
    return item;
  };
  const closeAll = () => { for (const item of open) item.destroy(); };
  const server = http.createServer((request, response) => {
    track(response);
    const given = Buffer.from(request.headers.authorization ?? "", "latin1");
    const known = given.length === secret.length && timingSafeEqual(given, secret);
    const target = request.url;
    // The dumb protocol, which downloads whole packs and loose objects by name, is never passed on.
    const allowed = (request.method === "GET" && target === `${repository}/info/refs?service=git-upload-pack`) || (request.method === "POST" && target === `${repository}/git-upload-pack`);
    if (!known || !allowed) {
      request.resume();
      response.writeHead(known ? 404 : 403).end();
      return;
    }
    // A request for the list of refs starts with that command, in protocol version 2's framing.
    let start = "";
    request.on("data", (chunk: Buffer) => { if (start.length < 32) start += chunk.subarray(0, 32).toString("latin1"); });
    const headers: http.OutgoingHttpHeaders = { host: remote.host, "accept-encoding": "identity" };
    for (const name of ["user-agent", "accept", "content-type", "content-encoding", "content-length", "git-protocol"]) {
      if (request.headers[name] !== undefined) headers[name] = request.headers[name];
    }
    let upstream: http.ClientRequest;
    // connect can refuse, and https.request throws what it throws.
    try { upstream = track(https.request({ method: request.method, path: target, headers, createConnection: () => connect(address, port, servername) }, (answer) => {
      track(answer);
      // An answer compressed on the way would reach Git larger than what was counted.
      const encoding = answer.headers["content-encoding"];
      if (encoding !== undefined && encoding !== "identity") {
        answer.destroy();
        response.writeHead(502).end();
        return;
      }
      const passed: http.OutgoingHttpHeaders = {};
      for (const name of ["content-type", "content-length", "cache-control", "www-authenticate"]) {
        if (answer.headers[name] !== undefined) passed[name] = answer.headers[name];
      }
      response.writeHead(answer.statusCode ?? 502, passed);
      const holdAt = request.method === "POST" && !start.startsWith("0014command=ls-refs") && holdBytes !== null ? received + holdBytes : null;
      // The source may finish while a part of its answer is held; Git's answer ends only after it.
      let waiting = false;
      let ended = false;
      answer.on("data", (data: Buffer) => {
        received += data.length;
        if (received > maxBytes) {
          closeAll();
          overLimit();
          return;
        }
        const send = () => {
          waiting = false;
          if (ended) response.end(data);
          else if (response.write(data)) answer.resume();
          else response.once("drain", () => answer.resume());
        };
        answer.pause();
        if (holdAt !== null && holdBytes !== null && received > holdAt) {
          waiting = true;
          held.push(send);
        } else send();
      });
      answer.on("end", () => {
        ended = true;
        if (!waiting) response.end();
      });
      answer.on("error", () => response.destroy());
    })); } catch {
      response.destroy();
      return;
    }
    upstream.on("error", () => response.destroy());
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });
  server.on("connection", (socket) => track(socket));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port: local } = server.address() as net.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${local}`,
        authorization,
        get received() { return received; },
        holdAfter(bytes, limit) {
          holdBytes = bytes;
          maxBytes = limit;
        },
        release() {
          holdBytes = null;
          for (const send of held.splice(0)) send();
        },
        close() { server.close(); closeAll(); },
      });
    });
  });
}

// sameOrigin keeps every hop, the first link and each redirect, on that one site. discardBody
// returns as soon as the final answer succeeds, reading none of it.
export async function fetchPublic(link: string | URL, network: NetworkOptions = {}, options: { maxBytes?: number; signal?: AbortSignal; sameOrigin?: string; discardBody?: boolean } = {}): Promise<FetchedFile> {
  const maxBytes = options.maxBytes ?? FETCH_LIMIT_BYTES;
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let url = checkLink(link);
  for (let hop = 0; ; hop++) {
    if (options.sameOrigin !== undefined && url.origin !== options.sameOrigin) throw new PackdeckError(`${url.host} is not the site the download must stay on`, "REFUSED");
    const address = await resolvePublic(url, network, signal);
    if (signal.aborted) throw stopReason(signal);
    let response: TransportResponse;
    try {
      response = await (network.transport ?? defaultTransport)(url, address, signal);
    } catch (error) {
      if (signal.aborted) throw stopReason(signal);
      throw new PackdeckError(`could not download ${url.host}: ${(error as Error).message}`);
    }
    if (signal.aborted) {
      response.close();
      throw stopReason(signal);
    }
    if (response.status >= 300 && response.status < 400 && response.headers.location) {
      response.close();
      if (hop >= MAX_REDIRECTS) throw new PackdeckError("too many redirects");
      const location = Array.isArray(response.headers.location) ? response.headers.location[0] : response.headers.location;
      let next: URL;
      try { next = new URL(location, url); } catch { throw new PackdeckError("invalid redirect"); }
      url = checkLink(next);
      continue;
    }
    if (response.status === 401 || response.status === 407 || (response.status === 403 && response.headers["www-authenticate"])) {
      response.close();
      throw new PackdeckError("this link needs a sign-in; only public links are supported", "REFUSED");
    }
    if (response.status < 200 || response.status >= 300) {
      response.close();
      throw new PackdeckError(`${url.host} answered ${response.status}`);
    }
    if (options.discardBody) {
      response.close();
      return { url, bytes: Buffer.alloc(0) };
    }
    const declared = Number(response.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      response.close();
      throw new PackdeckError("download is too large", "REFUSED");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      response.close();
    };
    signal.addEventListener("abort", close, { once: true });
    try {
      for await (const chunk of response.body) {
        if (signal.aborted) throw stopReason(signal);
        size += chunk.length;
        if (size > maxBytes) throw new PackdeckError("download is too large", "REFUSED");
        chunks.push(chunk);
      }
      if (signal.aborted) throw stopReason(signal);
    } catch (error) {
      close();
      if (error instanceof PackdeckError) throw error;
      if (signal.aborted) throw stopReason(signal);
      throw new PackdeckError(`download from ${url.host} failed`);
    } finally {
      signal.removeEventListener("abort", close);
    }
    return { url, bytes: Buffer.concat(chunks) };
  }
}
