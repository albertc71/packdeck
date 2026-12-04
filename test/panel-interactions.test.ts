import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { openEngine } from '../src/engine.ts';
import { createPanelRequests } from '../src/panel-requests.ts';
import { EFFECTS } from '../src/apply.ts';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fixtures = path.join(root, 'test', 'fixtures');
const panel = path.join(root, 'desktop', 'src', 'panel');
const tick = () => new Promise(resolve => setImmediate(resolve));

async function setup(t: import('node:test').TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'packdeck-panel-dom-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const homes = { packdeck: path.join(dir, 'packdeck'), claude: path.join(dir, 'claude'), codex: path.join(dir, 'codex'), gemini: path.join(dir, 'gemini'), grok: path.join(dir, 'grok'), skillRoots: [] };
  for (const [home, file, fixture] of [[homes.claude, 'settings.json', 'claude-settings.json'], [homes.codex, 'config.toml', 'codex-config.toml'], [homes.gemini, 'config.json', 'gemini-config.json'], [homes.gemini, 'skills.json', 'gemini-skills.json'], [homes.grok, 'config.toml', 'grok-config.toml']]) {
    fs.mkdirSync(home, { recursive: true }); fs.copyFileSync(path.join(fixtures, 'settings', fixture), path.join(home, file));
  }
  const pack = path.join(dir, 'matt'); fs.cpSync(path.join(fixtures, 'matt'), pack, { recursive: true });
  fs.copyFileSync(path.join(fixtures, 'settings', 'claude-settings.json'), path.join(pack, 'skills', 'tdd', 'settings.json'));
  const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false }));
  requests['packdeck.add']({ source: pack, folders: [] });
  requests['packdeck.add']({ source: path.join(fixtures, 'pstack'), folders: [] });
  const dom = new JSDOM(fs.readFileSync(path.join(panel, 'panel.html'), 'utf8'), { runScripts: 'outside-only', url: 'https://packdeck.invalid/' });
  t.after(() => dom.window.close());
  let snapshotGate: Promise<void> | undefined;
  dom.window.packdeckRequest = async (name: keyof typeof requests, input: never) => {
    const result = requests[name](input);
    if (name === 'packdeck.snapshot' && snapshotGate) await snapshotGate;
    return result;
  };
  const holdSnapshot = () => { let release!: () => void; snapshotGate = new Promise<void>(resolve => { release = resolve; }); return () => { snapshotGate = undefined; release(); }; };
  dom.window.eval(fs.readFileSync(path.join(panel, 'panel.js'), 'utf8'));
  await tick();
  const doc = dom.window.document;
  const button = (text: string) => { const found = [...doc.querySelectorAll('button')].find(node => node.textContent?.trim() === text); assert.ok(found, `Button ${text} exists`); return found; };
  return { dir, requests, doc, button, tick, holdSnapshot };
}

test('sidebar groups collisions from multiple shared skills', async t => {
  const { requests, doc, button, tick } = await setup(t);
  for (const name of ['Daily', 'Review']) { requests['packdeck.profile.create']({ name }); requests['packdeck.profile.add']({ name, pack: 'pstack' }); requests['packdeck.profile.switch']({ name, enabled: true }); }
  button('↻').click(); await tick();
  const warnings = doc.querySelectorAll('#messages .warning');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].textContent!, /blast-radius/); assert.match(warnings[0].textContent!, /tdd/);
  assert.ok(button('Inspect')); assert.equal(doc.querySelectorAll('[role=tab]').length, 3);
});

test('reader preserves non-Markdown file text in raw mode', async t => {
  const { doc, button, tick } = await setup(t);
  button('Library 2').click(); button('› matt').click(); button('tdd').click(); await tick();
  button('settings.json').click(); await tick();
  const expected = fs.readFileSync(path.join(fixtures, 'settings', 'claude-settings.json'), 'utf8');
  assert.equal(doc.querySelector('.reader pre')?.textContent, expected);
  assert.equal(button('Raw').disabled, true);
});

test('sidebar retains keyboard focus and does not reannounce unchanged clashes during search', async t => {
  const { requests, doc, button, tick } = await setup(t);
  for (const name of ['Daily', 'Review']) { requests['packdeck.profile.create']({ name }); requests['packdeck.profile.add']({ name, pack: 'pstack' }); requests['packdeck.profile.switch']({ name, enabled: true }); }
  button('↻').click(); await tick(); button('Library 2').click();
  const filter = button('Installed'); filter.focus(); filter.click();
  assert.equal(doc.activeElement?.textContent, 'Installed');
  const message = doc.querySelector('#messages .warning'); assert.ok(message);
  const search = doc.querySelector<HTMLInputElement>('input[type=search]')!; search.focus(); search.value = 'tdd'; search.dispatchEvent(new doc.defaultView!.Event('input', { bubbles: true }));
  assert.equal(doc.activeElement?.getAttribute('aria-label'), 'Search packs or skills');
  assert.equal(doc.querySelector('#messages .warning'), message);
  assert.equal(doc.querySelector('[role=tablist]')?.getAttribute('aria-label'), 'Packdeck sections');
});

test('search and profile selection retain focus while a request is pending', async t => {
  const { requests, doc, button, tick, holdSnapshot } = await setup(t);
  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.create']({ name: 'Review' });
  button('↻').click(); await tick(); button('Library 2').click();
  const release = holdSnapshot();
  button('↻').click(); await tick();
  try {
    let search = doc.querySelector<HTMLInputElement>('input[type=search]')!;
    search.focus();
    for (const value of ['t', 'td', 'tdd']) {
      search.value = value;
      search.dispatchEvent(new doc.defaultView!.Event('input', { bubbles: true }));
      search = doc.querySelector<HTMLInputElement>('input[type=search]')!;
      assert.equal(doc.activeElement, search);
      assert.equal(search.value, value);
    }
    let select = doc.querySelector<HTMLSelectElement>('select[aria-label="Target profile for quick add"]')!;
    select.focus(); select.value = 'Review'; select.dispatchEvent(new doc.defaultView!.Event('change', { bubbles: true }));
    select = doc.querySelector<HTMLSelectElement>('select[aria-label="Target profile for quick add"]')!;
    assert.equal(doc.activeElement, select);
    assert.equal(select.value, 'Review');
  } finally { release(); await tick(); }
});

test('profile and pack summaries count skills and whole packs in the singular and plural', async t => {
  const { requests, doc, button, tick } = await setup(t);
  const ponytail = requests['packdeck.add']({ source: path.join(fixtures, 'ponytail'), folders: [] }).id;
  requests['packdeck.profile.create']({ name: 'Daily' }); requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'tdd' });
  requests['packdeck.profile.create']({ name: 'Review' }); requests['packdeck.profile.add']({ name: 'Review', pack: 'pstack' });
  button('↻').click(); await tick();
  const summary = () => doc.querySelector('.card-body > .sub')?.textContent;
  button('› Daily').click(); assert.equal(summary(), '1 skill · 0 whole packs');
  button('› Review').click(); assert.equal(summary(), '2 skills · 1 whole pack');
  button('Library 3').click();
  const pack = (id: string) => { button(`› ${id}`).click(); const text = [...doc.querySelectorAll('.card')].find(card => card.textContent?.includes(`⌄ ${id}`))?.querySelector('.card-body > .sub')?.textContent; button(`⌄ ${id}`).click(); return text; };
  assert.match(pack(ponytail)!, / · 1 skill$/);
  assert.match(pack('matt')!, / · 2 skills$/);
});

// The approved panel tells people which agents to reload after a restore.
test('restore shows the reload guidance', async t => {
  const { doc, button, tick } = await setup(t);
  button('Settings').click(); button('Restore settings').click(); button('Confirm restore').click(); await tick();
  assert.equal(doc.querySelector('#messages .callout:not(.error)')?.firstChild?.textContent, EFFECTS.join('\n'));
});

// Copy must not replace the clipboard with nothing after a file failed to load.
test('reader Copy is off after a failed read and on for a loaded file', async t => {
  const { dir, doc, button, tick } = await setup(t);
  button('Library 2').click(); button('› matt').click(); button('tdd').click(); await tick();
  assert.equal(button('Copy').disabled, false);
  const copy = fs.readdirSync(path.join(dir, 'packdeck', 'library'), { recursive: true, encoding: 'utf8' }).find(file => file.endsWith('settings.json'))!;
  fs.rmSync(path.join(dir, 'packdeck', 'library', copy));
  button('settings.json').click(); await tick();
  assert.match(doc.querySelector('#messages .error')!.textContent!, /no file settings\.json/);
  assert.equal(button('Copy').disabled, true);
});
