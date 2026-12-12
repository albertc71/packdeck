import { randomBytes } from 'node:crypto';

export const maxMessage = 256 * 1024;
export const maxModule = 5 * 1024 * 1024;
export const points = ['view', 'route', 'source', 'harness'] as const;
export type Point = typeof points[number];

export function header(point: Point, generation: bigint) {
  const tag = points.indexOf(point) + 1;
  if (!tag || typeof generation !== 'bigint' || generation < 1n) throw Error('Invalid worker scope');
  const bytes = Buffer.concat([Buffer.from('PDW1'), Buffer.of(tag), randomBytes(16), Buffer.alloc(8)]);
  bytes.writeBigUInt64LE(generation, 21);
  return bytes;
}

export function frame(bytes: Buffer) {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(bytes.length);
  return Buffer.concat([prefix, bytes]);
}

export function accept(bytes: Buffer, expected: Buffer, exit: number | null, cancelled: boolean, elapsed: number) {
  if (exit !== 0 || cancelled || !(elapsed >= 0 && elapsed < 2000) || bytes.length > maxMessage + 4 ||
      bytes.length <= expected.length + 4 || bytes.readUInt32LE() !== bytes.length - 4 ||
      !bytes.subarray(4, 4 + expected.length).equals(expected)) throw Error('Discarded plugin result');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(4 + expected.length));
  const value: unknown = JSON.parse(text);
  // A unique encoding excludes duplicate keys, non-finite numbers and trailing data.
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value) !== text) {
    throw Error('Invalid plugin data');
  }
  return value;
}
