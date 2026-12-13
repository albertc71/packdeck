// Local code plugin packages assembled by hand, and a stand-in for the isolated worker that runs them in this
// process: the real worker's own limits and boundary are runner/test's subject.
import fs from "node:fs";
import path from "node:path";
import type { Invoke } from "../src/code-contracts.ts";

function leb(value: number): number[] {
  const bytes: number[] = [];
  for (let rest = value; ; rest >>>= 7) {
    if (rest < 128) return [...bytes, rest];
    bytes.push((rest & 127) | 128);
  }
}
function sleb(value: bigint): number[] {
  const bytes: number[] = [];
  for (let rest = value; ;) {
    const byte = Number(rest & 127n);
    rest >>= 7n;
    const done = (rest === 0n && !(byte & 64)) || (rest === -1n && byte & 64);
    bytes.push(done ? byte : byte | 128);
    if (done) return bytes;
  }
}
const name = (text: string) => [...leb(text.length), ...Buffer.from(text)];
const section = (id: number, body: number[]) => [id, ...leb(body.length), ...body];
const answerAt = 4096;

// A guest that answers the first choice whose purpose starts with the letter at byte 12 of its input, which
// for {"purpose":"…"} is the purpose's first letter, and otherwise the last answer given.
export function guest(answers: [when: string, answer: string][] | string): Buffer {
  const list = typeof answers === "string" ? [["", answers] as const] : answers;
  const data: number[] = [];
  const packed = list.map(([, answer]) => {
    const at = answerAt + data.length;
    data.push(...Buffer.from(answer));
    return (BigInt(at) << 32n) | BigInt(Buffer.byteLength(answer));
  });
  const constant = (index: number) => [0x42, ...sleb(packed[index])];
  let body = constant(packed.length - 1);
  for (let index = list.length - 2; index >= 0; index--) {
    // i32.const 0, i32.load8_u offset=12, i32.const letter, i32.eq, if (result i64) … else … end
    body = [0x41, 0, 0x2d, 0, 12, 0x41, ...sleb(BigInt(list[index][0].charCodeAt(0))), 0x46, 0x04, 0x7e, ...constant(index), 0x05, ...body, 0x0b];
  }
  const code = [0, ...body, 0x0b];
  return Buffer.from([0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [1, 0x60, 1, 0x7f, 1, 0x7e]),
    ...section(3, [1, 0]),
    ...section(5, [1, 0, 1]),
    ...section(7, [2, ...name("memory"), 2, 0, ...name("packdeck_v1"), 0, 0]),
    ...section(10, [1, ...leb(code.length), ...code]),
    ...section(11, [1, 0, 0x41, ...sleb(BigInt(answerAt)), 0x0b, ...leb(data.length), ...data]),
  ]);
}

// Writes a package folder whose manifest is the canonical compact form Packdeck requires.
export function codePackage(root: string, id: string, point: "route" | "source", destination: unknown, module: Buffer, version = "1.0.0"): string {
  const folder = path.join(root, id.slice(5));
  fs.mkdirSync(folder, { recursive: true });
  const permissions = point === "route" ? ["request:purpose"] : ["link:public"];
  fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify({ schema: 1, id, version, point, permissions, destination }));
  fs.writeFileSync(path.join(folder, `${point}.wasm`), module);
  return folder;
}

// Runs the module here with WebAssembly and no imports, starting only through dispatch as the worker does.
export function standInWorker() {
  const inputs: string[] = [];
  const invoke: Invoke = async (module, _point, _generation, input, cancel, dispatch) => {
    // The real client is dispatched only after the caller has let go of the library lock.
    await new Promise((resolve) => setImmediate(resolve));
    if (cancel?.aborted) throw new Error("cancelled");
    let reply!: object;
    (dispatch ?? ((send) => send()))(() => {
      const bytes = Buffer.from(input as Uint8Array);
      inputs.push(bytes.toString());
      const exports = new WebAssembly.Instance(new WebAssembly.Module(module as BufferSource)).exports as { memory: WebAssembly.Memory; packdeck_v1: (length: number) => bigint };
      new Uint8Array(exports.memory.buffer).set(bytes);
      const packed = exports.packdeck_v1(bytes.length);
      const at = Number(packed >> 32n), length = Number(packed & 0xffffffffn);
      reply = JSON.parse(Buffer.from(exports.memory.buffer, at, length).toString());
    });
    return reply as Awaited<ReturnType<Invoke>>;
  };
  return { invoke, inputs, worker: async () => invoke };
}
