import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { codeLines, languageOf } from "../desktop/src/panel/code/text.ts";

// The highlighter stops coloring after 200 ms. A test of the colors holds its clock, so a busy computer cannot change
// what is colored.
const holdClock = (t: TestContext) => t.mock.method(performance, "now", () => 0);
const pieces = (text: string, path: string) => codeLines(text, languageOf(path, text)).flat();
const colored = (text: string, path: string) => pieces(text, path).filter(({ kind }) => kind).map(({ kind, text }) => [kind, text]);

// Intent: the hook Inspector should distinguish JSON keys and values, and script syntax, without rewriting either source.
test("hook source distinguishes syntax even when strings contain comment markers", (t) => {
  holdClock(t);
  assert.deepEqual(colored(String.raw`{"command": "node \"~/hooks/check.mjs\"", "timeout": 10, "async": true}`, "settings.json"), [
    ["function", '"command"'], ["string", String.raw`"node \"~/hooks/check.mjs\""`], ["function", '"timeout"'], ["number", "10"], ["function", '"async"'], ["keyword", "true"],
  ]);
  assert.deepEqual(colored('const url = "https://example.org/#guard"; // check destination', "guard.mjs"), [
    ["keyword", "const"], ["string", '"'], ["url", "https://example.org/#guard"], ["string", '"'], ["comment", "// check destination"],
  ]);
  assert.deepEqual(colored("#!/bin/sh\nexit 2", "guard"), [["comment", "#!/bin/sh"], ["function", "exit"], ["number", "2"]]);
});

// A shell glob in a hook used to color every command after it as a block comment.
test("hook comments follow the file or its interpreter, not operators in another language", (t) => {
  holdClock(t);
  const shell = "for file in scripts/*; do echo $#; exit 2; done # stop";
  for (const [path, code] of [["guard.sh", shell], ["guard", "#!/usr/bin/env bash\n" + shell]]) {
    const found = pieces(code, path);
    assert.ok(found.some((piece) => piece.text === "exit" && piece.kind === "function"));
    assert.deepEqual(found.at(-1), { text: "# stop", kind: "comment" });
  }
  for (const [path, code, comment] of [
    ["guard.py", "attempts = total // 2 # halve", "# halve"],
    ["guard.mjs", "class Policy { #limit = 2 } // maximum", "// maximum"],
  ]) {
    assert.deepEqual(pieces(code, path).filter((piece) => piece.kind === "comment").map((piece) => piece.text), [comment]);
  }
});

// A hook script is often named for no language, or for another one than its first line hands it to.
test("a hook's source is colored by its interpreter, else by its ending", (t) => {
  holdClock(t);
  const comments = (text: string, path: string) => pieces(text, path).filter((piece) => piece.kind === "comment").map((piece) => piece.text);
  for (const path of ["guard.pyw", "guard.dash", "guard.ksh", "guard.fish", "guard.pl"]) assert.deepEqual(comments("exit 2 # stop", path), ["# stop"], path);
  for (const line of ["#!/usr/bin/env python3", "#!/usr/bin/perl -w", "#!/bin/ksh", "#!/usr/bin/env -S bash -e"]) {
    for (const path of ["guard", "guard.js", "guard.txt"]) assert.equal(comments(`${line}\nexit 2 # stop`, path).at(-1), "# stop", `${line} in ${path}`);
  }
  assert.equal(languageOf("guard.ts", "#!/usr/bin/env node\n"), "typescript");
  assert.equal(languageOf("guard.py", "#!/home/node/bin/python\n"), "python");
  assert.equal(languageOf("guard.unknown", "#!/usr/bin/lua\n"), null);
  // The program a shebang runs decides; an argument that is called like another interpreter does not.
  assert.equal(languageOf("guard", "#!/usr/bin/perl -I /some/path/python\n"), "perl");
  assert.equal(languageOf("guard", "#!/usr/bin/env -S -u PYTHONPATH LANG=C bash /lib/python\n"), "bash");
  assert.equal(languageOf("guard", "#!/usr/bin/awk -f /lib/python\n"), null);
  assert.equal(languageOf("guard.sh", "#!/usr/bin/awk -f /lib/python\n"), "bash");
  // env reads a quoted stretch as part of its word, and some of its options take the next one.
  assert.equal(languageOf("guard", "#!/usr/bin/env -S SOME_DIR=\"/some path/python\" perl\n"), "perl");
  assert.equal(languageOf("guard", "#!/usr/bin/env -S -a python --argv0 python perl -w\n"), "perl");
  assert.equal(languageOf("guard", "#!/usr/bin/env -S --unknown python perl\n"), null);
  assert.equal(languageOf("guard", "#!/usr/bin/env -S -- python3\n"), "python");
  // A value may stand in its option's own word.
  for (const options of ["--unset=PYTHONHOME", "-uPYTHONHOME", "-iC/tmp", "--chdir=/tmp --argv0=ruby", "-iu PYTHONHOME"]) {
    assert.equal(languageOf("guard", `#!/usr/bin/env -S ${options} python3\n`), "python", options);
  }
  // After -- the next word that is no setting is the program, dash or not.
  assert.equal(languageOf("guard", "#!/usr/bin/env -S -- -i python3\n"), null);
  // A first line that runs past what a system reads of it is not guessed at.
  assert.equal(languageOf("guard", `#!/usr/bin/env -S python3 ${"x".repeat(300)}\n`), null);
});

// One embedded data string could exhaust the regexp stack before the first element count check.
test("an oversized literal stays whole as plain text", () => {
  const text = '"' + "A".repeat(300000) + '"';
  assert.deepEqual(pieces(text, "guard.mjs"), [{ text }]);
});

// Intent: a hook's Source shows the file's exact text, however its quotes and comment markers fall.
test("the pieces of a hook's source read back as that source", () => {
  const check = (text: string) => {
    for (const path of ["settings.json", "guard.sh", "guard.py"]) {
      const read = pieces(text, path).map((piece) => piece.hidden === undefined ? piece.text : String.fromCodePoint(piece.hidden));
      assert.equal(read.join(""), text);
    }
  };
  const fragments = ["", " ", "\t", "\r\n", '"', "'", "`", "\\", "//", "#", "/*", "*/", ":", "{}", "<script>", "é", "const", "1", "$HOME"];
  for (const a of fragments) for (const b of fragments) for (const c of fragments) check(a + b + c);
  check('echo "log"\n'.repeat(10000) + "exit 2\n");
});
