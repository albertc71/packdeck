// The ask: "Wherever Packdeck shows code, a person reads it with syntax colors, line numbers ... The exact text never
// changes: Copy and any hash use the original bytes, and hidden or direction-changing characters are shown, not dropped.
// A line the check already flagged, such as network use, is marked with its reason in words."
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { holdColorClock, openItem, openPart, setup, skillRow, waitForDom } from './panel-setup.ts';

const SKILL = [
  '---', 'name: tdd', 'description: Test-driven development.', '---', '# Test first', '', 'Run the suite:', '',
  '```sh', '# fetch the newest fixtures', 'curl -s https://example.test/fixtures.tgz -o fixtures.tgz', '```', '',
  'Then rea\u202dd the result.', '',
].join('\n');
// Hidden characters, a Windows line ending, a tab and an emoji of two halves, short enough to try every selection.
const SHORT = '# a \u202eb\r\n\tcurl x\u200b\n\u{e0041}😀 done\r\n';

async function openTdd(t: import('node:test').TestContext, text: string, colors = false) {
  const app = await setup(t, (name, result, input) => name === 'packdeck.read' && input.file === 'SKILL.md' ? { ...result, text } : result);
  if (colors) holdColorClock(app.doc);
  await app.nav('library');
  await openItem(app.doc, skillRow(app.doc, 'matt:skills/tdd'));
  return app;
}
const numbers = (box: Element) => [...box.querySelectorAll('.code-line')].map((line) => line.getAttribute('data-n'));
const flagged = (box: Element) => [...box.querySelectorAll('.code-line[data-flagged]')].map((line) => line.getAttribute('data-n'));
const notes = (part: Element) => [...part.querySelectorAll('[aria-label="Flagged lines"] li')].map((note) => note.textContent);

test('a skill is read numbered by its file, with its hidden characters named and its flagged lines said', async (t) => {
  const { doc } = await openTdd(t, SKILL, true);
  const says = await openPart(doc, 'says');
  await waitForDom(doc, 'the lines are checked', () => notes(says).length);
  const block = says.querySelector('pre')!;
  assert.equal(block.textContent, '# fetch the newest fixtures\ncurl -s https://example.test/fixtures.tgz -o fixtures.tgz\n');
  assert.deepEqual(numbers(block), ['10', '11']);
  assert.deepEqual(flagged(block), ['11']);
  assert.equal(block.querySelector('.code-comment')!.textContent!.trimEnd(), '# fetch the newest fixtures');
  assert.deepEqual(notes(says), [
    'Line 11 uses the network',
    'Line 11 downloads from a URL without a visible version or checksum check on that line',
    'Line 14 holds a hidden bidirectional character (U+202D)',
  ]);
  assert.equal(says.querySelector('[data-cp="8237"]')!.textContent, '\\u{202d}', 'the rendered prose names it too');

  const raw = (await openPart(doc, 'files')).querySelector('[data-testid="raw-text"]')!;
  assert.equal(raw.textContent, SKILL.replace('\u202d', '\\u{202d}'));
  assert.deepEqual(numbers(raw), Array.from({ length: 14 }, (_, at) => String(at + 1)));
  await waitForDom(doc, 'the raw lines are checked', () => flagged(raw).length);
  assert.deepEqual(flagged(raw), ['11', '14']);
});

test('a selection of the rendered skill copies the file\'s own hidden characters', async (t) => {
  const { doc, dom } = await openTdd(t, SKILL);
  const paragraph = [...(await openPart(doc, 'says')).querySelectorAll('p')].find((node) => node.querySelector('[data-cp]'))!;
  dom.window.getSelection()!.selectAllChildren(paragraph);
  let text: string | null = null;
  const event = new dom.window.Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { setData: (_type: string, value: string) => { text = value; } } });
  paragraph.dispatchEvent(event);
  assert.equal(text, 'Then rea\u202dd the result.');
});

test('a skill full of hidden characters is read in the viewer, which draws a page at a time', async (t) => {
  const { doc } = await openTdd(t, `---\nname: tdd\ndescription: x\n---\n# Title\n\nsee https://example.test/a\n${'\u200b'.repeat(12_001)}\n`);
  const says = await openPart(doc, 'says');
  assert.ok(!says.querySelector('h4'), 'the file is not drawn as a rendered document');
  assert.ok(says.querySelector('pre.code-box .code-line[data-n="5"]'), 'the file is shown numbered as it is written');
  assert.ok(!says.querySelector('pre.code-box .code-url'), 'a text too crowded to color is plain, its addresses too');
  const drawn: number[] = [];
  const next = () => says.querySelector<HTMLButtonElement>('[aria-label="Next lines"]')!;
  for (;;) {
    drawn.push(says.querySelectorAll('pre.code-box [data-cp]').length);
    if (next().disabled) break;
    next().click();
    await waitForDom(doc, 'the next page', () => says.textContent!.includes(`Page ${drawn.length + 1} of`));
  }
  assert.ok(drawn.every((marks) => marks <= 5_000), String(drawn));
  assert.equal(drawn.reduce((sum, marks) => sum + marks, 0), 12_001, String(drawn));
});

test('a lone carriage return is shown in the rendered skill and moves no line number', async (t) => {
  const { doc } = await openTdd(t, '---\nname: tdd\ndescription: x\n---\n# Title\n\nRun\rthe suite:\n\n```sh\ncurl -s https://example.test/a\n```\n');
  const says = await openPart(doc, 'says');
  await waitForDom(doc, 'the lines are checked', () => notes(says).length);
  assert.equal(says.querySelector('p [data-cp="13"]')?.textContent, '\\u{d}');
  assert.deepEqual(numbers(says.querySelector('pre')!), ['10']);
  assert.deepEqual(flagged(says.querySelector('pre')!), ['10']);
});

test('copying any selection of a code box gives the file\'s own characters', async (t) => {
  const { doc, dom } = await openTdd(t, SHORT);
  const raw = (await openPart(doc, 'files')).querySelector<HTMLElement>('[data-testid="raw-text"]')!;
  const copied = () => {
    let text: string | null = null;
    const event = new dom.window.Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { setData: (_type: string, value: string) => { text = value; } } });
    raw.querySelector('.code-line')!.dispatchEvent(event);
    // Unless the event is stopped, the window writes what it draws over these characters.
    return event.defaultPrevented ? text : null;
  };
  const selection = dom.window.getSelection()!;
  raw.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true }));
  assert.equal(copied(), SHORT, 'Ctrl+A takes the box, and the copy is the file');

  // Every place a selection can end, with how far into the file it is: a mark stands for one whole character.
  const places: { node: Node; offset: number; at: number }[] = [];
  const walker = doc.createTreeWalker(raw, dom.window.NodeFilter.SHOW_TEXT);
  let at = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const mark = node.parentElement!.closest('[data-cp]');
    const shown = node.textContent!;
    const size = mark ? String.fromCodePoint(Number(mark.getAttribute('data-cp'))).length : shown.length;
    if (mark) places.push({ node, offset: 0, at }, { node, offset: shown.length, at: at + size });
    else for (let offset = 0; offset <= size; offset++) if (!/[\udc00-\udfff]/.test(shown[offset] ?? '')) places.push({ node, offset, at: at + offset });
    at += size;
  }
  assert.equal(at, SHORT.length);
  for (const [i, start] of places.entries()) {
    for (const end of places.slice(i + 1)) {
      if (end.at <= start.at) continue;
      selection.setBaseAndExtent(start.node, start.offset, end.node, end.offset);
      assert.equal(copied(), SHORT.slice(start.at, end.at), JSON.stringify([start.at, end.at]));
    }
  }
});
