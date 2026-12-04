import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { openEngine } from '../src/engine.ts';
import { createPanelRequests } from '../src/panel-requests.ts';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fixtures = path.join(root, 'test', 'fixtures');
const panel = path.join(root, 'orca-plugin', 'src');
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
  dom.window.packdeckRequest = async (name: keyof typeof requests, input: never) => requests[name](input);
  dom.window.eval(fs.readFileSync(path.join(panel, 'panel.js'), 'utf8'));
  await tick();
  const doc = dom.window.document;
  const button = (text: string) => { const found = [...doc.querySelectorAll('button')].find(node => node.textContent?.trim() === text); assert.ok(found, `Button ${text} exists`); return found; };
  return { dir, requests, doc, button, tick };
}

test('approved sidebar groups collisions and retains navigation with multiple shared skills', async t => {
  const { requests, doc, button, tick } = await setup(t);
  for (const name of ['Daily', 'Review']) { requests['packdeck.profile.create']({ name }); requests['packdeck.profile.add']({ name, pack: 'pstack' }); requests['packdeck.profile.switch']({ name, enabled: true }); }
  button('↻').click(); await tick();
  const warnings = doc.querySelectorAll('#messages .warning');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].textContent!, /blast-radius/); assert.match(warnings[0].textContent!, /tdd/);
  assert.ok(button('Inspect')); assert.equal(doc.querySelectorAll('[role=tab]').length, 3);
});

test('approved reader preserves non-Markdown file text in raw mode', async t => {
  const { doc, button, tick } = await setup(t);
  button('Library 2').click(); button('› matt').click(); button('tdd').click(); await tick();
  button('settings.json').click(); await tick();
  const expected = fs.readFileSync(path.join(fixtures, 'settings', 'claude-settings.json'), 'utf8');
  assert.equal(doc.querySelector('.reader pre')?.textContent, expected);
  assert.equal(button('Raw').disabled, true);
});

test('approved sidebar retains keyboard focus and does not reannounce unchanged clashes during search', async t => {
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
