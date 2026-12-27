import assert from "node:assert/strict";
import test from "node:test";
import { hookSyntax } from "../desktop/src/panel/hook-syntax.ts";

// Intent: the hook Inspector should distinguish JSON keys and values, and script syntax, without rewriting either source.
test("hook source distinguishes syntax even when strings contain comment markers", () => {
  const colored = (text: string) => hookSyntax(text).filter(({ tone }) => tone !== "plain").map(({ tone, text }) => [tone, text]);
  assert.deepEqual(colored(String.raw`{"command": "node \"~/hooks/check.mjs\"", "timeout": 10, "async": true}`), [
    ["key", '"command"'], ["string", String.raw`"node \"~/hooks/check.mjs\""`], ["key", '"timeout"'], ["literal", "10"], ["key", '"async"'], ["literal", "true"],
  ]);
  assert.deepEqual(colored('const url = "https://example.org/#guard"; // check destination'), [
    ["key", "const"], ["string", '"https://example.org/#guard"'], ["comment", "// check destination"],
  ]);
  assert.deepEqual(colored('#!/bin/sh\nexit 2'), [["comment", "#!/bin/sh"], ["key", "exit"], ["literal", "2"]]);
});

test("joining the highlighted pieces returns the exact original hook source", () => {
  const check = (text: string) => assert.equal(hookSyntax(text).map(piece => piece.text).join(""), text);
  const fragments = ["", " ", "\t", "\r\n", '"', "'", "`", "\\", "//", "#", "/*", "*/", ":", "{}", "<script>", "é", "const", "1", "$HOME"];
  for (const a of fragments) for (const b of fragments) for (const c of fragments) check(a + b + c);
  check('echo "log"\n'.repeat(10000) + "exit 2\n");
});
