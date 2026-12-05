import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
// The tests drive the panel the app ships: the bundle desktop/build.mjs writes, built once for this file.
const panel = path.join(root, 'desktop', 'dist', 'panel');
execFileSync(process.execPath, [path.join(root, 'desktop', 'build.mjs')], { stdio: ['ignore', 'ignore', 'inherit'] });
const tick = () => new Promise(resolve => setImmediate(resolve));

async function setup(t: import('node:test').TestContext, answer: (name: string, result: any, input: any) => any = (_name, result) => result) {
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
    const result = answer(name, requests[name](input), input);
    if (name === 'packdeck.snapshot' && snapshotGate) await snapshotGate;
    return result;
  };
  const holdSnapshot = () => { let release!: () => void; snapshotGate = new Promise<void>(resolve => { release = resolve; }); return () => { snapshotGate = undefined; release(); }; };
  dom.window.eval(fs.readFileSync(path.join(panel, 'panel.js'), 'utf8'));
  const doc = dom.window.document;
  // React draws the first screen on a timer, then asks for the first snapshot.
  for (let i = 0; !doc.querySelector('#app[aria-busy=false] #content button'); i++) {
    assert.ok(i < 500, 'The panel draws its first screen');
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  // Buttons are found by their visible text, or by their accessible name when they show only an icon.
  const button = (text: string) => { const found = [...doc.querySelectorAll('button')].find(node => node.textContent?.trim() === text || node.getAttribute('aria-label') === text); assert.ok(found, `Button ${text} exists`); return found; };
  const nav = (view: string) => { const found = doc.querySelector<HTMLButtonElement>(`#nav [data-focus-key="nav:${view}"]`); assert.ok(found, `Section ${view} exists`); found.click(); };
  const row = (name: string) => { const found = [...doc.querySelectorAll<HTMLButtonElement>('.list .row-main')].find(node => node.querySelector('b')?.textContent === name); assert.ok(found, `Row ${name} exists`); return found; };
  // React wraps each input's value setter to track changes, so a test types through the prototype's setter, as the
  // browser does for a keypress; setting input.value directly would look like no change to React.
  const type = (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  return { dir, requests, doc, button, nav, row, tick, holdSnapshot, type };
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
  assert.ok(!doc.querySelector('#messages .error'), 'no error notice');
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
  const { requests, doc, button, nav, tick, type } = await setup(t);
  for (const name of ['Daily', 'Review']) { requests['packdeck.profile.create']({ name }); requests['packdeck.profile.add']({ name, pack: 'pstack' }); requests['packdeck.profile.switch']({ name, enabled: true }); }
  button('Refresh').click(); await tick(); nav('library');
  const filter = button('Installed'); filter.focus(); filter.click();
  assert.equal(doc.activeElement?.textContent, 'Installed');
  const message = doc.querySelector('#messages .warn'); assert.ok(message);
  const search = doc.querySelector<HTMLInputElement>('input[type=search]')!; search.focus(); type(search, 'tdd');
  assert.equal(doc.activeElement?.getAttribute('aria-label'), 'Search packs and skills');
  // Comparing DOM nodes by identity keeps a failure short: assert.equal would print both jsdom trees and run out of memory.
  assert.ok(doc.querySelector('#messages .warn') === message, 'the clash notice keeps its element');
  assert.ok(doc.querySelector('nav[aria-label="Packdeck sections"]'));
});

test('search and profile selection retain focus while a request is pending', async t => {
  const { requests, doc, button, nav, tick, holdSnapshot, type } = await setup(t);
  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.create']({ name: 'Review' });
  button('Refresh').click(); await tick(); nav('library');
  const release = holdSnapshot();
  button('Refresh').click(); await tick();
  try {
    let search = doc.querySelector<HTMLInputElement>('input[type=search]')!;
    search.focus();
    for (const value of ['t', 'td', 'tdd']) {
      type(search, value);
      search = doc.querySelector<HTMLInputElement>('input[type=search]')!;
      assert.ok(doc.activeElement === search, `focus stays on the search box after typing ${value}`);
      assert.equal(search.value, value);
    }
    let select = doc.querySelector<HTMLSelectElement>('select[aria-label="Profile to add to"]')!;
    select.focus(); select.value = 'Review'; select.dispatchEvent(new doc.defaultView!.Event('change', { bubbles: true }));
    select = doc.querySelector<HTMLSelectElement>('select[aria-label="Profile to add to"]')!;
    assert.ok(doc.activeElement === select, 'focus stays on the profile select');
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
  assert.ok(!doc.querySelector('#messages .info'), 'no reload notice');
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

// The library copy of a skill file, which the panel reads, rather than the source folder it was added from.
const libraryFile = (dir: string, pack: string, file: string) => {
  const found = fs.readdirSync(path.join(dir, 'packdeck', 'library'), { recursive: true, encoding: 'utf8' }).filter(item => item.split(path.sep).includes(pack) && item.endsWith(file));
  assert.equal(found.length, 1, `One library copy of ${pack} ${file}`);
  return path.join(dir, 'packdeck', 'library', found[0]);
};
const descriptionOf = (doc: Document, skill: string) => [...doc.querySelectorAll('.detail tr')].find(tr => tr.querySelector('.link')?.textContent === skill)?.querySelector('.sub')?.textContent;

// Skill authors write long descriptions as YAML > or | blocks; the row shows the text, never the block marker.
test('library rows read folded and literal descriptions', async t => {
  const { dir, doc, nav, row, tick } = await setup(t);
  const set = (pack: string, skill: string, description: string) => { const file = libraryFile(dir, pack, path.join(skill, 'SKILL.md')); fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^description: .*$/m, description)); };
  set('matt', 'tdd', 'description: >-\n  Test-driven development.\n  Use when the user wants to build features test-first.');
  set('matt', 'grill-with-docs', 'description: |\n  Grill a plan against the docs.\n  Then write code.');
  set('pstack', 'blast-radius', 'description: > # what a change reaches\n  Map what a change reaches.');
  nav('library'); row('matt').click(); await tick(); await tick(); await tick();
  assert.equal(descriptionOf(doc, 'tdd'), 'Test-driven development. Use when the user wants to build features test-first.');
  assert.equal(descriptionOf(doc, 'grill-with-docs'), 'Grill a plan against the docs.\nThen write code.');
  row('pstack').click(); for (let i = 0; i < 8; i++) await tick();
  assert.equal(descriptionOf(doc, 'blast-radius'), 'Map what a change reaches.');
});

// Refresh must show what SKILL.md says now, as the reader does.
test('refresh shows a changed skill description', async t => {
  const { dir, doc, button, nav, row, tick } = await setup(t);
  nav('library'); row('matt').click(); await tick(); await tick();
  assert.equal(descriptionOf(doc, 'tdd'), 'Test-driven development. Use when the user wants to build features or fix bugs test-first.');
  const file = libraryFile(dir, 'matt', path.join('tdd', 'SKILL.md'));
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^description: .*$/m, 'description: Write the failing test first.'));
  button('Refresh').click(); await tick(); await tick(); await tick();
  assert.equal(descriptionOf(doc, 'tdd'), 'Write the failing test first.');
});

// Description reads share the engine with foreground requests, so only rows on screen are read, and an arriving
// description fills in its row without rebuilding the controls around it.
test('library reads descriptions only for rows on screen and keeps the search box', async t => {
  const reads: string[] = [];
  const { doc, nav, tick, type } = await setup(t, (name, result, input) => { if (name === 'packdeck.read' && input.file === 'SKILL.md') reads.push(`${input.pack}/${input.skill}`); return result; });
  nav('library');
  const search = doc.querySelector<HTMLInputElement>('input[type=search]')!; search.focus(); type(search, 'blast');
  const box = doc.querySelector('input[type=search]');
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(reads.filter(read => read.startsWith('pstack/')), ['pstack/blast-radius']);
  assert.ok(reads.filter(read => read.startsWith('matt/')).length <= 1, 'Leaving matt stops its reads');
  assert.equal(descriptionOf(doc, 'blast-radius'), fs.readFileSync(path.join(fixtures, 'pstack', 'skills', 'blast-radius', 'SKILL.md'), 'utf8').match(/^description: (.*)$/m)![1]);
  assert.ok(doc.querySelector('input[type=search]') === box, 'the search box keeps its element');
  assert.ok(doc.activeElement === box, 'focus stays on the search box');
});

// The reader's switch is Packdeck's own override; whether agents load the skill also depends on the profiles.
test('reader labels the skill switch as Packdeck override', async t => {
  const { doc, button, nav, row, tick } = await setup(t);
  nav('library'); row('matt').click(); button('tdd').click(); await tick();
  const label = () => doc.querySelector('.meta .line .sub')?.textContent;
  assert.equal(label(), 'No Packdeck switch: profiles decide');
  button('Switch tdd').click(); await tick(); await tick();
  assert.equal(label(), 'Packdeck switched it off');
});

// Selecting a row low in a long list, or opening a confirmation, redraws the panes; they stay where they were.
test('panes keep their scroll position across redraws of the same view', async t => {
  const { doc, button, nav, row, type } = await setup(t);
  nav('library');
  doc.querySelector('.rows')!.scrollTop = 140; doc.querySelector('.detail')!.scrollTop = 90;
  row('pstack').click();
  assert.equal(doc.querySelector('.rows')!.scrollTop, 140);
  assert.equal(doc.querySelector('.detail')!.scrollTop, 0);
  nav('settings'); doc.querySelector('.settings')!.scrollTop = 200;
  button('Restore settings').click();
  assert.equal(doc.querySelector('.settings')!.scrollTop, 200);
  nav('library');
  assert.equal(doc.querySelector('.rows')!.scrollTop, 0);
  // A new search shows other rows, so the list starts at the top.
  doc.querySelector('.rows')!.scrollTop = 140;
  const search = doc.querySelector<HTMLInputElement>('input[type=search]')!; type(search, 'tdd');
  assert.equal(doc.querySelector('.rows')!.scrollTop, 0);
});

// Redraws while a description read is in flight must not read the same file twice.
test('library reads each description once across redraws during a read', async t => {
  const reads: string[] = []; let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { nav, row, tick } = await setup(t, async (name, result, input) => {
    if (name === 'packdeck.read' && input.file === 'SKILL.md') { reads.push(`${input.pack}/${input.skill}`); if (reads.length === 1) await gate; }
    return result;
  });
  nav('library'); row('matt').click(); await tick();
  row('matt').click(); row('matt').click(); await tick();
  release(); for (let i = 0; i < 20; i++) await tick();
  assert.ok(reads.length > 1, 'More than one description was read');
  assert.equal(new Set(reads).size, reads.length, `Duplicate reads: ${reads.join(', ')}`);
});
