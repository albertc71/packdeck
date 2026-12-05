import { randomBytes, timingSafeEqual } from "node:crypto";
import dns from "node:dns";
import https from "node:https";
import net from "node:net";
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
  // Opens the Git tunnel's connection to the checked address; like transport, it must connect to
  // exactly that address.
  connect?: (address: ResolvedAddress, port: number) => net.Socket;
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

function expandV6(address: string): number[] | null {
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
  if (groups[0] === 0x64 && groups[1] === 0xff9b) return isPublicAddress(embedded(groups[6], groups[7]));
  if (groups[0] === 0x2002) return isPublicAddress(embedded(groups[1], groups[2]));
  if (groups[0] === 0x2001 && groups[1] === 0) return false;
  if ((groups[0] & 0xfe00) === 0xfc00) return false;
  if ((groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xffc0) === 0xfec0) return false;
  if ((groups[0] & 0xff00) === 0xff00) return false;
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false;
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return false;
  return (groups[0] & 0xe000) === 0x2000;
}

export function checkLink(value: string | URL): URL {
  let url: URL;
  try {
    url = typeof value === "string" ? new URL(value) : value;
  } catch {
    throw new PackdeckError("enter a public https link");
  }
  if (url.protocol !== "https:") throw new PackdeckError(`${url.protocol.replace(/:$/, "")} links are refused; use a public https link`);
  if (url.username || url.password) throw new PackdeckError("links with credentials are refused");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) throw new PackdeckError("private and loopback addresses are refused");
  if (net.isIP(host) && !isPublicAddress(host)) throw new PackdeckError("private and loopback addresses are refused");
  return url;
}

async function systemLookup(host: string): Promise<ResolvedAddress[]> {
  const found = await dns.promises.lookup(host, { all: true, verbatim: true });
  return found.map((entry) => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 }));
}

export async function resolvePublic(url: URL, network: NetworkOptions = {}, signal?: AbortSignal): Promise<ResolvedAddress> {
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
  if (addresses.some((entry) => !isPublicAddress(entry.address))) throw new PackdeckError(`${host} points at a private or loopback address`);
  return addresses[0];
}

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

export interface FetchedFile {
  url: URL;
  bytes: Buffer;
}

// A stage's signal aborts with a PackdeckError naming why: cancelled, or past the stage's deadline.
export function stopReason(signal: AbortSignal): PackdeckError {
  return signal.reason instanceof PackdeckError ? signal.reason : new PackdeckError("download took too long");
}

// The smallest TLS record that counts as a request from Git: an HTTP request's line and headers
// alone take more, and the records TLS itself may send while an answer arrives, such as a key
// update or a closing alert, far less.
const REQUEST_RECORD_BYTES = 160;

export interface Tunnel {
  url: string;
  // The bytes the source has sent through every tunnel so far.
  readonly received: number;
  // Holds what the source sends once `bytes` more have arrived, until release, so Git can finish
  // nothing past that point before the caller has read what it needs from Git first. The answer to
  // Git's first request from then on, its list of refs, passes whatever its size, and each later
  // request allows `bytes` more. From then on the tunnel closes once the source has sent maxBytes
  // in all.
  holdAfter(bytes: number, maxBytes: number): void;
  release(): void;
  close(): void;
}

// A proxy on this computer that Git's https traffic goes through. It opens tunnels only to the
// authority Git was given and only to the checked address, and it counts what the source sends:
// once that passes maxBytes it closes every tunnel and calls overLimit, so Git cannot keep
// writing past the limit while nothing is watching. Other programs on this computer can reach
// the port too, so a tunnel opens only for a request carrying the random password in url, which
// is handed to Git alone.
export function openTunnel(authority: string, address: ResolvedAddress, port: number, maxBytes: number, overLimit: () => void, connect = (to: ResolvedAddress, toPort: number) => net.connect({ host: to.address, port: toPort, family: to.family })): Promise<Tunnel> {
  let received = 0;
  let holdAt: number | null = null;
  let holdBytes: number | null = null;
  let requests = 0;
  const held: (() => void)[] = [];
  const password = randomBytes(32).toString("hex");
  const expected = Buffer.from(`packdeck:${password}`);
  const authorized = (head: string) => {
    const given = /^proxy-authorization:[ \t]*basic[ \t]+([A-Za-z0-9+/=]+)[ \t]*\r?$/im.exec(head)?.[1];
    const decoded = given ? Buffer.from(given, "base64") : Buffer.alloc(0);
    return decoded.length === expected.length && timingSafeEqual(decoded, expected);
  };
  const sockets = new Set<net.Socket>();
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  };
  const closeAll = () => { for (const socket of sockets) socket.destroy(); };
  const server = net.createServer((client) => {
    track(client);
    let head = Buffer.alloc(0);
    const request = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > 8192) client.destroy();
        return;
      }
      client.off("data", request);
      const line = head.subarray(0, head.indexOf("\r\n")).toString("latin1");
      if (line !== `CONNECT ${authority} HTTP/1.1` && line !== `CONNECT ${authority} HTTP/1.0`) {
        client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      if (!authorized(head.subarray(0, end).toString("latin1"))) {
        client.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"packdeck\"\r\n\r\n");
        return;
      }
      client.pause();
      const upstream = connect(address, port);
      track(upstream);
      // What the source sent before it closed still reaches Git once a hold on it is released.
      // A source that closes normally has everything already written reach Git before the
      // client's end; a failed connection ends the client at once. A cutoff or a cancel closes
      // every socket itself.
      let waiting = false;
      let ended = false;
      upstream.on("close", (failed) => {
        ended = true;
        if (waiting) return;
        if (failed) client.destroy();
        else client.end();
      });
      client.on("close", () => upstream.destroy());
      // Git's TLS keeps each record's type and length in the clear. Git sends a request, an
      // application data record of at least REQUEST_RECORD_BYTES, only once it has read the whole
      // answer to its last one; while an answer arrives over HTTP/1.1 it sends nothing that large,
      // and the source cannot make it. A pack comes only in answer to a request with a body, never
      // the first, which asks for the list of refs.
      let header = Buffer.alloc(0);
      let skip = 0;
      const watch = (chunk: Buffer) => {
        for (let at = 0; at < chunk.length;) {
          if (skip > 0) {
            const take = Math.min(skip, chunk.length - at);
            skip -= take;
            at += take;
            continue;
          }
          const take = Math.min(5 - header.length, chunk.length - at);
          header = Buffer.concat([header, chunk.subarray(at, at + take)]);
          at += take;
          if (header.length < 5) break;
          skip = header.readUInt16BE(3);
          if (header[0] === 23 && skip >= REQUEST_RECORD_BYTES && holdBytes !== null) holdAt = ++requests === 1 ? null : received + holdBytes;
          header = Buffer.alloc(0);
        }
      };
      upstream.once("connect", () => {
        client.write("HTTP/1.1 200 Connection established\r\n\r\n");
        if (end + 4 < head.length) {
          watch(head.subarray(end + 4));
          upstream.write(head.subarray(end + 4));
        }
        client.on("data", watch);
        client.pipe(upstream);
        client.resume();
      });
      upstream.on("data", (data: Buffer) => {
        received += data.length;
        if (received > maxBytes) {
          closeAll();
          overLimit();
          return;
        }
        const send = () => {
          waiting = false;
          if (ended) client.end(data);
          else if (client.write(data)) upstream.resume();
          else client.once("drain", () => upstream.resume());
        };
        upstream.pause();
        if (holdAt !== null && received > holdAt) {
          waiting = true;
          held.push(send);
        } else send();
      });
    };
    client.on("data", request);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port: local } = server.address() as net.AddressInfo;
      resolve({
        url: `http://packdeck:${password}@127.0.0.1:${local}`,
        get received() { return received; },
        holdAfter(bytes, limit) {
          holdBytes = bytes;
          requests = 0;
          holdAt = received + bytes;
          maxBytes = limit;
        },
        release() {
          holdBytes = null;
          holdAt = null;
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
    if (options.sameOrigin !== undefined && url.origin !== options.sameOrigin) throw new PackdeckError(`${url.host} is not the site the download must stay on`);
    const address = await resolvePublic(url, network, signal);
    if (signal.aborted) throw stopReason(signal);
    let response: TransportResponse;
    try {
      response = await (network.transport ?? defaultTransport)(url, address, signal);
    } catch (error) {
      if (signal.aborted) throw stopReason(signal);
      throw new PackdeckError(`could not download ${url.host}: ${(error as Error).message}`);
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
      throw new PackdeckError("this link needs a sign-in; only public links are supported");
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
      throw new PackdeckError("download is too large");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > maxBytes) throw new PackdeckError("download is too large");
        chunks.push(chunk);
      }
    } catch (error) {
      response.close();
      if (error instanceof PackdeckError) throw error;
      if (signal.aborted) throw stopReason(signal);
      throw new PackdeckError(`download from ${url.host} failed`);
    }
    return { url, bytes: Buffer.concat(chunks) };
  }
}
