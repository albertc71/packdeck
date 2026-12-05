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

async function setup(t: import('node:test').TestContext, answer: (name: string, result: any) => any = (_name, result) => result) {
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
    const result = answer(name, requests[name](input));
    if (name === 'packdeck.snapshot' && snapshotGate) await snapshotGate;
    return result;
  };
  const holdSnapshot = () => { let release!: () => void; snapshotGate = new Promise<void>(resolve => { release = resolve; }); return () => { snapshotGate = undefined; release(); }; };
  dom.window.eval(fs.readFileSync(path.join(panel, 'panel.js'), 'utf8'));
  await tick();
  const doc = dom.window.document;
  // Buttons are found by their visible text, or by their accessible name when they show only an icon.
  const button = (text: string) => { const found = [...doc.querySelectorAll('button')].find(node => node.textContent?.trim() === text || node.getAttribute('aria-label') === text); assert.ok(found, `Button ${text} exists`); return found; };
  const nav = (view: string) => { const found = doc.querySelector<HTMLButtonElement>(`#nav [data-focus-key="nav:${view}"]`); assert.ok(found, `Section ${view} exists`); found.click(); };
  const row = (name: string) => { const found = [...doc.querySelectorAll<HTMLButtonElement>('.list .row-main')].find(node => node.querySelector('b')?.textContent === name); assert.ok(found, `Row ${name} exists`); return found; };
  return { dir, requests, doc, button, nav, row, tick, holdSnapshot };
}

test('sidebar groups collisions from multiple shared skills', async t => {
  const { requests, doc, button, tick } = await setup(t);
  for (const name of ['Daily', 'Review']) { requests['packdeck.profile.create']({ name }); requests['packdeck.profile.add']({ name, pack: 'pstack' }); requests['packdeck.profile.switch']({ name, enabled: true }); }
  button('Refresh').click(); await tick();
  const warnings = doc.querySelectorAll('#messages .warn');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].textContent!, /blast-radius/); assert.match(warnings[0].textContent!, /tdd/);
  assert.ok(button('Inspect Daily')); assert.equal(doc.querySelectorAll('#nav button').length, 3);
});

// The approved revamp plan found the clash notice's Inspect stuck disabled after a request that cleared another notice:
// the notices were redrawn while the request ran and kept that drawing once it finished.
test('clash Inspect stays available after another request and opens the first clashing profile', async t => {
  const { requests, doc, button, nav, tick } = await setup(t);
  for (const name of ['Daily', 'Review']) { requests['packdeck.profile.create']({ name }); requests['packdeck.profile.add']({ name, pack: 'pstack' }); requests['packdeck.profile.switch']({ name, enabled: true }); }
  button('Refresh').click(); await tick();
  button('New profile').click(); button('Create').click(); await tick();
  assert.match(doc.querySelector('#messages .error')!.textContent!, /Enter a profile name/);
  nav('library'); button('Refresh').click(); await tick();
  assert.equal(doc.querySelector('#messages .error'), null);
  const inspect = button('Inspect Daily');
  assert.equal(inspect.disabled, false);
  inspect.click();
  assert.equal(doc.querySelector('#nav [aria-current=page]')?.getAttribute('data-focus-key'), 'nav:profiles');
  assert.equal(doc.querySelector('.detail h2')?.textContent, 'Daily');
});

test('reader preserves non-Markdown file text in raw mode', async t => {
  const { doc, button, nav, row, tick } = await setup(t);
  nav('library'); row('matt').click(); button('tdd').click(); await tick();
  button('settings.json').click(); await tick();
  const expected = fs.readFileSync(path.join(fixtures, 'settings', 'claude-settings.json'), 'utf8');
  assert.equal(doc.querySelector('.document pre')?.textContent, expected);
  assert.equal(button('Raw').disabled, true);
});

test('sidebar retains keyboard focus and does not reannounce unchanged clashes during search', async t => {
  const { requests, doc, button, nav, tick } = await setup(t);
  for (const name of ['Daily', 'Review']) { requests['packdeck.profile.create']({ name }); requests['packdeck.profile.add']({ name, pack: 'pstack' }); requests['packdeck.profile.switch']({ name, enabled: true }); }
  button('Refresh').click(); await tick(); nav('library');
  const filter = button('Installed'); filter.focus(); filter.click();
  assert.equal(doc.activeElement?.textContent, 'Installed');
  const message = doc.querySelector('#messages .warn'); assert.ok(message);
  const search = doc.querySelector<HTMLInputElement>('input[type=search]')!; search.focus(); search.value = 'tdd'; search.dispatchEvent(new doc.defaultView!.Event('input', { bubbles: true }));
  assert.equal(doc.activeElement?.getAttribute('aria-label'), 'Search packs and skills');
  assert.equal(doc.querySelector('#messages .warn'), message);
  assert.ok(doc.querySelector('nav[aria-label="Packdeck sections"]'));
});

test('search and profile selection retain focus while a request is pending', async t => {
  const { requests, doc, button, nav, tick, holdSnapshot } = await setup(t);
  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.create']({ name: 'Review' });
  button('Refresh').click(); await tick(); nav('library');
  const release = holdSnapshot();
  button('Refresh').click(); await tick();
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
    let select = doc.querySelector<HTMLSelectElement>('select[aria-label="Profile to add to"]')!;
    select.focus(); select.value = 'Review'; select.dispatchEvent(new doc.defaultView!.Event('change', { bubbles: true }));
    select = doc.querySelector<HTMLSelectElement>('select[aria-label="Profile to add to"]')!;
    assert.equal(doc.activeElement, select);
    assert.equal(select.value, 'Review');
  } finally { release(); await tick(); }
});

test('profile and pack summaries count skills and whole packs in the singular and plural', async t => {
  const { requests, doc, button, nav, row, tick } = await setup(t);
  const ponytail = requests['packdeck.add']({ source: path.join(fixtures, 'ponytail'), folders: [] }).id;
  requests['packdeck.profile.create']({ name: 'Daily' }); requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'tdd' });
  requests['packdeck.profile.create']({ name: 'Review' }); requests['packdeck.profile.add']({ name: 'Review', pack: 'pstack' });
  button('Refresh').click(); await tick();
  const summary = () => doc.querySelector('.detail-head .sub')?.textContent;
  row('Daily').click(); assert.equal(summary(), '1 skill · 0 whole packs');
  row('Review').click(); assert.equal(summary(), '2 skills · 1 whole pack');
  nav('library');
  const pack = (id: string) => row(id).querySelector('.sub')?.textContent;
  assert.match(pack(ponytail)!, / · 1 skill$/);
  assert.match(pack('matt')!, / · 2 skills$/);
});

// The approved panel tells people which agents to reload after a restore: one chip per agent Packdeck switches.
test('restore shows the reload guidance', async t => {
  const { doc, button, nav, tick } = await setup(t);
  nav('settings'); button('Restore settings').click(); button('Confirm restore').click(); await tick();
  const chips = [...doc.querySelectorAll('#messages .info .chip')].map(chip => `${chip.firstChild?.textContent}: ${chip.getAttribute('title')}`);
  assert.deepEqual(chips, EFFECTS.filter(effect => !effect.startsWith('Grok Build: ')));
  button('Dismiss reload notice').click();
  assert.equal(doc.querySelector('#messages .info'), null);
});

// Copy must not replace the clipboard with nothing after a file failed to load.
test('reader Copy is off after a failed read and on for a loaded file', async t => {
  const { dir, doc, button, nav, row, tick } = await setup(t);
  nav('library'); row('matt').click(); button('tdd').click(); await tick();
  assert.equal(button('Copy').disabled, false);
  const copy = fs.readdirSync(path.join(dir, 'packdeck', 'library'), { recursive: true, encoding: 'utf8' }).find(file => file.endsWith('settings.json'))!;
  fs.rmSync(path.join(dir, 'packdeck', 'library', copy));
  button('settings.json').click(); await tick();
  assert.match(doc.querySelector('#messages .error')!.textContent!, /no file settings\.json/);
  assert.equal(button('Copy').disabled, true);
});

// The engine appends long warnings that start with an agent's name to the same effects list as the reload steps
// (registerCodex in src/apply.ts). A warning is not a reload step: it must reach the plain notice whole and add no chip.
test('switching keeps agent warnings out of the reload chips', async t => {
  const warning = 'Codex: reported installing matt, but Packdeck found no copy of it in the Codex home /home/me/.codex, so Packdeck does not manage it and packdeck restore will not uninstall it';
  const addWarning = (report: { effects: string[] }) => ({ ...report, effects: [...report.effects, warning] });
  const { requests, doc, row, tick } = await setup(t, (name, result) => name !== 'packdeck.profile.switch' ? result : result.report ? { ...result, report: addWarning(result.report) } : addWarning(result));
  requests['packdeck.profile.create']({ name: 'Daily' }); requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt' });
  doc.querySelector<HTMLButtonElement>('[aria-label="Refresh"]')!.click(); await tick();
  row('Daily').closest('li')!.querySelector<HTMLButtonElement>('[role=switch]')!.click(); await tick();
  const chips = [...doc.querySelectorAll('#messages .info .chip')].map(chip => `${chip.firstChild?.textContent}: ${chip.getAttribute('title')}`);
  assert.deepEqual(chips, EFFECTS.filter(effect => !effect.startsWith('Grok Build: ')));
  assert.equal(doc.querySelector('#messages .notice:not(.info):not(.warn):not(.error) .text')?.textContent, warning);
});

// Library rows show each skill's description from its SKILL.md front matter, as the approved preview does.
test('library skill rows show the description from each SKILL.md', async t => {
  const { doc, nav, row, tick } = await setup(t);
  nav('library'); row('matt').click(); await tick(); await tick();
  const expected = fs.readFileSync(path.join(fixtures, 'matt', 'skills', 'tdd', 'SKILL.md'), 'utf8').match(/^description: (.*)$/m)![1];
  const tdd = [...doc.querySelectorAll('.detail tr')].find(tr => tr.querySelector('.link')?.textContent === 'tdd');
  assert.equal(tdd?.querySelector('.sub')?.textContent, expected);
});
