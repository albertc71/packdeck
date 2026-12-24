// Intent: in the Microsoft Store package the typed packdeck command is a small console program that starts
// Packdeck.exe --cli with the typed words, on the same input and output, and returns its exit code.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "desktop");

// Stands in for Packdeck.exe: prints each word and its input as base64, then exits with the code it is told.
const standIn = `using System;
using System.Text;
static class Packdeck
{
    static int Main(string[] args)
    {
        foreach (string word in args) Console.WriteLine("word " + Convert.ToBase64String(Encoding.UTF8.GetBytes(word)));
        var input = new System.IO.MemoryStream();
        Console.OpenStandardInput().CopyTo(input);
        Console.WriteLine("input " + Convert.ToBase64String(input.ToArray()));
        return int.Parse(Environment.GetEnvironmentVariable("STAND_IN_EXIT"));
    }
}`;

// Deterministic xorshift32 with a fixed seed, so every failure reproduces.
function makeRng(seed: number) {
  let state = seed >>> 0;
  return (below: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % below;
  };
}

// Pieces a command line could split or read as something else.
const pieces = ["a", "B", "-", " ", "\t", "\"", "\\", "&", "|", "<", ">", "%", "^", "!", "'", "=", "é", "漢"];

test("property test (seed 20261226, 60 commands): the packdeck command passes the typed words, input and exit code through", { skip: process.platform !== "win32" && "only Windows has the Store package's command", timeout: 240_000 }, (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck store command "));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10 }));
  const csc = path.join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const build = (source: string, name: string) => {
    const built = path.join(folder, name);
    execFileSync(csc, ["-nologo", `-out:${built}`, source], { stdio: "inherit" });
    return built;
  };
  fs.writeFileSync(path.join(folder, "stand-in.cs"), standIn);
  build(path.join(folder, "stand-in.cs"), "Packdeck.exe");
  const command = build(path.join(desktop, "store", "packdeck-command.cs"), "packdeck-cli.exe");

  const next = makeRng(20261226);
  for (let index = 0; index < 60; index += 1) {
    const words = Array.from({ length: next(5) }, () => (next(8) === 0 ? "" : Array.from({ length: 1 + next(8) }, () => pieces[next(pieces.length)]).join("")));
    const code = next(200);
    const input = `line ${index}\n`;
    const run = spawnSync(command, words, { env: { ...process.env, STAND_IN_EXIT: String(code) }, input, encoding: "utf8" });
    const printed = run.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
      const [kind, value = ""] = line.split(" ");
      return [kind, Buffer.from(value, "base64").toString("utf8")];
    });
    assert.deepEqual([run.status, printed], [code, [...["--cli", ...words].map((word) => ["word", word]), ["input", input]]], `${JSON.stringify(words)} ${run.stderr}`);
  }

  // Without Packdeck.exe beside it, the command says why Windows did not start it.
  fs.rmSync(path.join(folder, "Packdeck.exe"), { maxRetries: 10 });
  const alone = spawnSync(command, ["list"], { encoding: "utf8" });
  assert.equal(alone.status, 1);
  assert.match(alone.stderr, /^Packdeck did not start: /);
  assert.doesNotMatch(alone.stderr, /success/i);
});
