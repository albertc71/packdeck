// The ask behind colored code: "The exact text never changes ... and hidden or direction-changing characters are
// shown, not dropped."
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { codeLines, fenceLanguage, HIDDEN_OR_RETURN, languageOf, PAGE_MARKS, pagesOf, previewStart, type Lang, type Piece } from '../desktop/src/panel/code/text.ts';
import { hookTitle } from '../desktop/src/panel/hub-shared.ts';

const LANGS: (Lang | null)[] = [null, 'bash', 'javascript', 'typescript', 'json', 'yaml', 'toml', 'python', 'powershell', 'ruby', 'perl', 'markdown', 'markup', 'diff', 'mixed'];
const HIDDEN = ['\r', '\u202e', '\u200b', '\ufeff', '\u00ad', '\u0000', '\u2028', '\u{e0041}', '\u3164', '\ufe00'];
// What opens, closes or breaks a token in the languages above, and each kind of hidden character.
const FRAGMENTS = ['a', ' ', '\n', '\r\n', '\t', '"', "'", '#', '$x', '`', '```', '{', '}', ':', '<<E\n', '/*', '\\', '<!--', 'https://a.test', '\ufe0f', ...HIDDEN];

// The highlighter stops coloring after 200 ms. A test of the colors holds its clock, so a busy computer cannot change
// what is colored.
const holdClock = (t: TestContext) => t.mock.method(performance, 'now', () => 0);

const readBack = (lines: Piece[][]) => lines.flat().map((piece) => piece.hidden === undefined ? piece.text : String.fromCodePoint(piece.hidden)).join('');

test('every short text reads back exactly in every language, with each hidden character named', () => {
  let texts = [''];
  for (let length = 1; length <= 3; length++) {
    texts = texts.flatMap((text) => FRAGMENTS.map((fragment) => text + fragment));
    for (const text of texts) {
      const characters = [...text];
      // A carriage return before a line feed ends a line; every other one is hidden.
      const hidden = characters.filter((character, at) => HIDDEN.includes(character) && !(character === '\r' && characters[at + 1] === '\n'))
        .map((character) => character.codePointAt(0));
      for (const lang of LANGS) {
        const lines = codeLines(text, lang);
        const say = () => `${lang} ${JSON.stringify(text)}`;
        assert.equal(readBack(lines), text, say());
        assert.deepEqual(lines.flat().flatMap((piece) => piece.hidden === undefined ? [] : [piece.hidden]), hidden, say());
        assert.equal(lines.length, text.split('\n').length - (text.endsWith('\n') ? 1 : 0), `one row a line: ${say()}`);
      }
    }
  }
});

test('a color boundary inside a hidden character moves nothing after it', (t) => {
  holdClock(t);
  // The Ruby grammar ends a token between the two halves of the tag character here.
  const text = '":$\u{e0041}\nputs "b"\u200b\n';
  const lines = codeLines(text, 'ruby');
  assert.equal(readBack(lines), text);
  assert.ok(lines[1].some((piece) => piece.kind === 'string' && piece.text === '"b"'), JSON.stringify(lines[1]));
});

test('a fence word or a file ending that every object has names no language', () => {
  assert.equal(fenceLanguage('constructor', 'a'), null);
  assert.equal(languageOf('notes.constructor', 'a'), null);
});

test('a command names a carriage return even before a line feed', () => {
  const [first] = codeLines('echo one\r\necho two', 'bash', true);
  assert.deepEqual(first.filter((piece) => piece.hidden !== undefined), [{ text: '\\u{d}', hidden: 13 }]);
});

test("a hook's title, which is its command, names its hidden characters", () => {
  const name = 'PostToolUse:Write: echo \u202eelif eht daer\u200b >> "$HOME/.cache/written.log"';
  assert.equal(hookTitle({ id: 'h', name, event: 'PostToolUse', matcher: 'Write' }), 'echo \\u{202e}elif eht daer\\u{200b} >> …/written.log');
});

test('the pages of a long text read back as the text, numbered by its own lines', () => {
  // Past a page of lines, then one line far past a page of characters, each pair of which is one emoji.
  const text = `${'step one\r\n'.repeat(2500)}x${'😀'.repeat(120_000)}\n${'done\n'.repeat(3)}`;
  const pages = pagesOf(text);
  assert.equal(pages.map((page) => text.slice(page.from, page.to)).join(''), text);
  assert.deepEqual(pages.map((page) => [page.line, page.continued]), [[1, false], [1001, false], [2001, false], [2501, false], [2501, true], [2501, true]]);
  for (const page of pages) assert.doesNotMatch(text.slice(page.from, page.to), /^[\udc00-\udfff]|[\ud800-\udbff]$|^\n/u);
});

test('a page ends before it holds too many hidden characters, inside a line if it must', () => {
  const text = `a\n${'\u200b'.repeat(2 * PAGE_MARKS + 1)}\nb\n`;
  const pages = pagesOf(text);
  assert.equal(pages.map((page) => text.slice(page.from, page.to)).join(''), text);
  assert.deepEqual(pages.map((page) => [page.line, page.continued]), [[1, false], [2, false], [2, true], [2, true]]);
  for (const page of pages) assert.ok(text.slice(page.from, page.to).split('\u200b').length - 1 <= PAGE_MARKS);
  // A view that draws every carriage return counts the one before a line feed too.
  const ended = `${'\u200b'.repeat(PAGE_MARKS)}\r\n`;
  assert.deepEqual(pagesOf(ended, { marks: HIDDEN_OR_RETURN }).map((page) => ended.slice(page.from, page.to).length), [PAGE_MARKS, 2]);
});

test('a preview cuts no character in half, and a short text loses nothing', () => {
  assert.equal(previewStart('echo \ud800'), 'echo \ud800');
  assert.equal(previewStart(`${'x'.repeat(499)}😀tail`), 'x'.repeat(499));
  assert.equal(previewStart(`${'x'.repeat(499)}\ud800tail`), `${'x'.repeat(499)}\ud800`);
});

test('a script is colored by what its words are', (t) => {
  holdClock(t);
  const kinds = (text: string, lang: Lang) => Object.fromEntries(codeLines(text, lang).flat().filter((piece) => piece.kind).map((piece) => [piece.text.trim(), piece.kind]));
  const shell = kinds('#!/bin/sh\n# check\nif [ -n "$1" ]; then curl -s https://a.test; fi\n', 'bash');
  assert.equal(shell['# check'], 'comment');
  assert.equal(shell.if, 'keyword');
  assert.equal(shell.curl, 'function');
  assert.equal(shell['-s'], 'flag');
  assert.equal(shell['https://a.test'], 'url');
  const settings = kinds('{ "command": "npx", "retries": 3 }', 'json');
  assert.equal(settings['"command"'], 'function');
  assert.equal(settings['"npx"'], 'string');
  assert.equal(settings['3'], 'number');
});

test('a script of many parts keeps its text, and its colors past the first part', (t) => {
  holdClock(t);
  // Windows line endings, a hidden character and one line longer than a part, over several parts.
  const text = `${'# step\r\necho "d\u200bone"\r\n\r\n'.repeat(120)}echo ${'x'.repeat(1500)}\r\n# last\r\n`;
  const lines = codeLines(text, 'bash');
  assert.equal(readBack(lines), text);
  assert.equal(lines.filter((line) => line[0].kind === 'comment').length, 121);
});

// The ask: "falls back to plain text for an unknown language or a very large file without slowing the page." A script
// under the size limit whose unclosed quotes and substitutions take the highlighter minutes is such a file.
test('a script the highlighter cannot color in time reads plain from there on', () => {
  const hostile = `${"echo \"$(a \\\"$(b ${HOME:-'c} `d <<E ".repeat(1800)}\n`.replace(/(.{1500})/g, '$1\n');
  const text = `${hostile}\n${'# after it\n'.repeat(200)}`;
  const lines = codeLines(text, 'bash');
  assert.equal(readBack(lines), text);
  assert.deepEqual(lines.at(-1), [{ text: '# after it\n' }]);
});

// The person's choice: "also color a test's output, request previews and replies where they hold code or JSON".
const colored = (text: string) => codeLines(text, 'mixed').flat().filter((piece) => piece.kind && piece.kind !== 'url').map((piece) => [piece.text, piece.kind]);
const kindOfWord = (text: string, word: string) => colored(text).find(([piece]) => piece.trim() === word)?.[1];

test('a request or reply colors its JSON and fenced blocks, and leaves its prose plain', (t) => {
  holdClock(t);
  const request = [
    'Return one object for the "skill" if true:',
    '{"selection": ["S1"], "done": true}',
    'files:', '[', '  {', '    "path": "a.md"', '  }', ']',
    '```sh', 'ls -l', '```',
    'rawInput: {', '  "count": 2', '}',
    'Also:', '{ "seen": 3 }', '{"first": "a } b",', '"last": 1}',
    'Then "stop" if it fails.', '',
  ].join('\n');
  assert.equal(kindOfWord(request, '"selection"'), 'function');
  assert.equal(kindOfWord(request, '"path"'), 'function');
  assert.equal(kindOfWord(request, 'ls'), 'function');
  assert.equal(kindOfWord(request, '"count"'), 'function');
  assert.equal(kindOfWord(request, '"seen"'), 'function');
  assert.equal(kindOfWord(request, '"last"'), 'function');
  const prose = codeLines(request, 'mixed').filter((line) => /Return one|^files|Then "stop"/.test(line.map((piece) => piece.text).join('')));
  assert.deepEqual(prose.map((line) => line.some((piece) => piece.kind)), [false, false, false]);
});

test('a reply that is one long line of JSON, and a block still being written, are colored', (t) => {
  holdClock(t);
  const reply = JSON.stringify({ name: 'x', files: [{ path: 'SKILL.md', text: 'word '.repeat(1000) }] });
  assert.equal(kindOfWord(reply, '"files"'), 'function');
  assert.equal(kindOfWord('{"selection":["S1"],', '"selection"'), 'function');
  assert.equal(kindOfWord('Run this:\n```sh\nls -l', 'ls'), 'function');
  assert.equal(kindOfWord('Writing it now.\n{ "answer": "The skill', '"answer"'), 'function');
});

test('output that holds no code or JSON has no colors', (t) => {
  holdClock(t);
  assert.deepEqual(colored('[1] see the notes, if "a" is true then run it\ncurl: (6) Could not resolve host\n'), []);
  assert.deepEqual(colored('[ ] rename "a" to "b"\n[x] run the 2 checks\n[INFO] "done" after 5 s\n'), []);
  // What a hook prints after its JSON answer stays plain, on the same line and on the next.
  const json = '{"hookSpecificOutput": {"permissionDecision": "allow"}}';
  assert.deepEqual(colored(`${json} checked "rm" in 5 ms\nskipped "git" and 2 others\n`), [
    ['"hookSpecificOutput"', 'function'], ['"permissionDecision"', 'function'], ['"allow"', 'string'],
  ]);
});

test('a very large or long-lined text stays plain', () => {
  assert.deepEqual(codeLines(`# a\n${'x'.repeat(2_001)}\n`, 'bash').map((line) => line.map((piece) => piece.kind)), [[undefined], [undefined]]);
  assert.ok(codeLines('# a comment\n'.repeat(10_000), 'bash').every((line) => line.every((piece) => piece.kind === undefined)));
});
