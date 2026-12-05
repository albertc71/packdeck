// Rule, from the import's goal ("refuse loopback/private/link-local addresses, checked after DNS and on each
// redirect") and the README ("It refuses an address on a loopback, private, link-local or other non-public
// network"): Packdeck treats an address as public only when it lies outside every network the IANA special-purpose
// registries mark as not globally reachable, whether the address is written as IPv4 or as IPv6, including IPv6 forms
// that carry an IPv4 address (mapped, compatible, NAT64 or 6to4). Inside 2001::/23 the IPv6 registry's more-specific
// globally reachable entries stay public; IPv4 refuses all of 192.0.0.0/24, its two reachable anycast entries too.
//
// Method: a property test with a fixed seed. No prover reads TypeScript, the rule is about values rather than
// orders of events, and its cases - every IPv4 address and every 128-bit IPv6 address - are too many to run each
// one. Each run tries 20,000 IPv4 addresses (half uniform, half at or inside a non-public range's edges), 20,000
// IPv6 addresses (a quarter uniform, the rest at or inside a listed range's edges), each IPv6 one in four spellings
// (full, zero-padded upper-case, compressed and dotted-tail), and 5,000 IPv4 addresses in each of four
// IPv4-carrying IPv6 forms with the same four spellings. It samples spellings; it does not try every one.
//
// The expected answer comes from the range tables below, typed from the IANA IPv4 and IPv6 Special-Purpose Address
// Registries and the IPv6 Global Unicast allocation (2000::/3), not from src/net-guard.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { isPublicAddress } from "../src/net-guard.ts";

const SEED = 0x5eed1234;
const CASES = 20000;

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function v4Range(text: string): [number, number] {
  const [base, bits] = text.split("/");
  const start = base.split(".").reduce((total, part) => total * 256 + Number(part), 0);
  return [start, start + 2 ** (32 - Number(bits)) - 1];
}

// IPv4 networks that are not globally reachable, plus multicast, which names no single host. 192.0.0.0/24 is refused
// whole, though the registry lists two anycast /32s in it as reachable, and so is the retired 6to4 relay anycast.
const v4NotPublic = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24",
  "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
  "224.0.0.0/4", "240.0.0.0/4",
].map(v4Range);

const v4Public = (value: number) => !v4NotPublic.some(([start, end]) => value >= start && value <= end);

function v6Range(text: string): [bigint, bigint] {
  const [base, bits] = text.split("/");
  const start = v6Value(base);
  return [start, start + (1n << BigInt(128 - Number(bits))) - 1n];
}

function v6Value(text: string): bigint {
  const [head, tail = ""] = text.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = text.includes("::") ? [...front, ...Array(8 - front.length - back.length).fill("0"), ...back] : front;
  return groups.reduce((total, group) => (total << 16n) | BigInt(parseInt(group, 16)), 0n);
}

const carriesV4 = [v6Range("::ffff:0:0/96"), v6Range("::/96"), v6Range("64:ff9b::/96")];
const sixToFour = v6Range("2002::/16");
const v6NotPublic = ["2001::/23", "2001:db8::/32", "3fff::/20"].map(v6Range);
// Entries inside 2001::/23 that the registry's Globally Reachable column marks True.
const v6ReachableInside = ["2001:1::1/128", "2001:1::2/128", "2001:1::3/128", "2001:3::/32", "2001:4:112::/48", "2001:20::/28", "2001:30::/28"].map(v6Range);
const globalUnicast = v6Range("2000::/3");
const inside = (value: bigint, [start, end]: [bigint, bigint]) => value >= start && value <= end;

function v6Public(value: bigint): boolean {
  if (carriesV4.some((range) => inside(value, range))) return v4Public(Number(value & 0xffffffffn));
  if (inside(value, sixToFour)) return v4Public(Number((value >> 80n) & 0xffffffffn));
  if (v6ReachableInside.some((range) => inside(value, range))) return true;
  return inside(value, globalUnicast) && !v6NotPublic.some((range) => inside(value, range));
}

const dotted = (value: number) => [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join(".");

function spellings(value: bigint): string[] {
  const groups = Array.from({ length: 8 }, (_, index) => Number((value >> BigInt(112 - 16 * index)) & 0xffffn));
  const full = groups.map((group) => group.toString(16)).join(":");
  const padded = groups.map((group) => group.toString(16).padStart(4, "0")).join(":");
  let best = -1;
  let length = 0;
  for (let index = 0; index < 8; index += 1) {
    let run = 0;
    while (index + run < 8 && groups[index + run] === 0) run += 1;
    if (run > length) [best, length] = [index, run];
  }
  const compressed = length >= 2
    ? `${groups.slice(0, best).map((group) => group.toString(16)).join(":")}::${groups.slice(best + length).map((group) => group.toString(16)).join(":")}`
    : full;
  const withV4 = `${groups.slice(0, 6).map((group) => group.toString(16)).join(":")}:${dotted(Number(value & 0xffffffffn))}`;
  return [full, padded.toUpperCase(), compressed, withV4];
}

function v4Cases(next: () => number): number[] {
  const values: number[] = [];
  for (let index = 0; index < CASES; index += 1) {
    if (next() < 0.5) {
      values.push(Math.floor(next() * 2 ** 32));
    } else {
      const [start, end] = v4NotPublic[Math.floor(next() * v4NotPublic.length)];
      const edges = [start - 1, start, start + Math.floor(next() * (end - start + 1)), end, end + 1];
      values.push(Math.min(2 ** 32 - 1, Math.max(0, edges[Math.floor(next() * edges.length)])));
    }
  }
  return values;
}

function random128(next: () => number): bigint {
  let value = 0n;
  for (let index = 0; index < 4; index += 1) value = (value << 32n) | BigInt(Math.floor(next() * 2 ** 32));
  return value;
}

function v6Cases(next: () => number): bigint[] {
  const ranges = [...carriesV4, sixToFour, ...v6NotPublic, ...v6ReachableInside, globalUnicast, v6Range("fc00::/7"), v6Range("fe80::/10"), v6Range("ff00::/8"), v6Range("100::/64"), v6Range("64:ff9b:1::/48")];
  const top = (1n << 128n) - 1n;
  const values: bigint[] = [];
  for (let index = 0; index < CASES; index += 1) {
    if (next() < 0.25) {
      values.push(random128(next));
    } else {
      const [start, end] = ranges[Math.floor(next() * ranges.length)];
      const within = start + (random128(next) % (end - start + 1n));
      const edges = [start - 1n, start, within, within, end, end + 1n];
      const value = edges[Math.floor(next() * edges.length)];
      values.push(value < 0n ? 0n : value > top ? top : value);
    }
  }
  return values;
}

test("an IPv4 address is public only outside every network the IANA registry marks not globally reachable", () => {
  for (const value of v4Cases(random(SEED))) {
    assert.equal(isPublicAddress(dotted(value)), v4Public(value), dotted(value));
  }
});

test("an IPv6 address is public only inside 2000::/3 and outside its special-purpose networks, except the reachable entries inside 2001::/23, in four spellings, and one carrying an IPv4 address follows that address", () => {
  for (const value of v6Cases(random(SEED + 1))) {
    const expected = v6Public(value);
    for (const spelling of spellings(value)) assert.equal(isPublicAddress(spelling), expected, spelling);
  }
});

test("addresses the generated cases first caught are refused, and reachable entries inside 2001::/23 are not", () => {
  // Benchmarking (2001:2::/48), the retired ORCHID (2001:10::/28), the second documentation prefix (3fff::/20) and an
  // address under 64:ff9b::/32 but outside the NAT64 /96 were all taken as public before.
  for (const address of ["2001:2::1", "2001:10::1", "3fff::", "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff", "64:ff9b:0:0:1::808:808", "2001:1::4"]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  // ORCHIDv2, drone remote ID, AMT, AS112 and the PCP anycast address are globally reachable in the registry.
  for (const address of ["2001:20::1", "2001:30::1", "2001:3::1", "2001:4:112::1", "2001:1::1", "3fff:1000::", "2001:200::1"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test("each IPv4 address gives the same answer in each IPv6 form that carries it", () => {
  for (const value of v4Cases(random(SEED + 2)).slice(0, CASES / 4)) {
    const expected = v4Public(value);
    const forms = [0xffff00000000n, 0n, 0x64ff9bn << 96n].map((prefix) => prefix | BigInt(value));
    forms.push((0x2002n << 112n) | (BigInt(value) << 80n) | 1n);
    for (const form of forms) for (const spelling of spellings(form)) assert.equal(isPublicAddress(spelling), expected, spelling);
  }
});
