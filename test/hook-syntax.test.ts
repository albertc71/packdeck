import assert from "node:assert/strict";
import test from "node:test";
import { hookSyntax } from "../desktop/src/panel/hook-syntax.ts";

// Intent: the hook Inspector should distinguish JSON keys and values, and script syntax, without rewriting either source.
test("hook source distinguishes syntax even when strings contain comment markers", () => {
  const colored = (text: string, path = "guard.mjs") => hookSyntax(text, path).filter(({ tone }) => tone !== "plain").map(({ tone, text }) => [tone, text]);
  assert.deepEqual(colored(String.raw`{"command": "node \"~/hooks/check.mjs\"", "timeout": 10, "async": true}`), [
    ["key", '"command"'], ["string", String.raw`"node \"~/hooks/check.mjs\""`], ["key", '"timeout"'], ["literal", "10"], ["key", '"async"'], ["literal", "true"],
  ]);
  assert.deepEqual(colored('const url = "https://example.org/#guard"; // check destination'), [
    ["key", "const"], ["string", '"https://example.org/#guard"'], ["comment", "// check destination"],
  ]);
  assert.deepEqual(colored('#!/bin/sh\nexit 2'), [["comment", "#!/bin/sh"], ["key", "exit"], ["literal", "2"]]);
});

test("joining the highlighted pieces returns the exact original hook source", () => {
  const check = (text: string) => {
    for (const path of ["settings.json", "guard.sh", "guard.py"]) {
      assert.equal(hookSyntax(text, path).map(piece => piece.text).join(""), text);
    }
  };
  const fragments = ["", " ", "\t", "\r\n", '"', "'", "`", "\\", "//", "#", "/*", "*/", ":", "{}", "<script>", "é", "const", "1", "$HOME"];
  for (const a of fragments) for (const b of fragments) for (const c of fragments) check(a + b + c);
  check('echo "log"\n'.repeat(10000) + "exit 2\n");
});

// A shell glob in a hook used to color every command after it as a block comment.
test("hook comments follow the file or its interpreter, not operators in another language", () => {
  const shell = "for file in scripts/*; do echo $#; exit 2; done # stop";
  for (const [path, code] of [["guard.sh", shell], ["guard", "#!/usr/bin/env bash\n" + shell]]) {
    const pieces = hookSyntax(code, path);
    assert.ok(pieces.some(piece => piece.text === "exit" && piece.tone === "key"));
    assert.deepEqual(pieces.at(-1), { text: "# stop", tone: "comment" });
  }
  for (const [path, code, comment] of [
    ["guard.py", "attempts = total // 2 # halve", "# halve"],
    ["guard.mjs", "class Policy { #limit = 2 } // maximum", "// maximum"],
  ]) {
    assert.deepEqual(hookSyntax(code, path).filter(piece => piece.tone === "comment").map(piece => piece.text), [comment]);
  }
});

// One embedded data string could exhaust the regexp stack before the first element count check.
test("an oversized literal stays whole as plain text", () => {
  const text = '"' + 'A'.repeat(300000) + '"';
  const pieces = hookSyntax(text, "guard.mjs");
  assert.equal(pieces.length, 1);
  assert.equal(pieces[0].tone, "plain");
  assert.equal(pieces[0].text, text);
});
