import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { openEngine } from '../src/engine.ts';
import { createPanelRequests } from '../src/panel-requests.ts';
import { chooseFilter, confirmProfileImpact, fixtures, setup, tick, waitForDom, waitForResults } from './panel-setup.ts';
import { scratchFolder } from './scratch-folder.ts';

// PACK-391: direct switches record receipts beside Plugins Change set history, while read-only checks write none.
test('direct switches record receipts beside Plugins Change set history and failed switches record none', async t => {
  const { doc, button, nav, until, requests } = await setup(t);
  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'tdd' });
  button('Refresh').click();
  await until('Daily appears', () => doc.querySelector('[aria-label="Switch Daily"]') && doc.querySelector('#app[aria-busy=false]'));

  // First profile switch shows impact preview and lands in Change set history on confirm.
  button('Switch Daily').click();
  await confirmProfileImpact(doc, until);
  assert.equal(requests['packdeck.plugins.history']().sets.length, 1);

  // Repeat toggle on the same unchanged low-risk profile runs directly and writes a direct-switch receipt.
  button('Switch Daily').click();
  await until('repeat direct switch finishes', () => doc.querySelector('#app[aria-busy=false]') && requests['packdeck.snapshot']().profiles.find((p: { name: string }) => p.name === 'Daily')?.on === false);
  assert.equal(doc.querySelector('[role="dialog"]'), null, 'unchanged low-risk repeat toggle needs no dialog');
  const receipts = requests['packdeck.switch.receipts']();
  assert.ok(receipts.receipts.length >= 1, 'direct switch recorded a receipt');
  assert.match(receipts.receipts[0].action, /Switch profile Daily off/);
  assert.match(receipts.receipts[0].recovery, /Restore agent settings/);

  // Adding a skill changes the profile's scope, so the next switch previews again.
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'grill-with-docs' });
  button('Refresh').click();
  await until('updated profile loads', () => doc.querySelector('#app[aria-busy=false]') && doc.body.textContent!.includes('grill-with-docs'));
  button('Switch Daily').click();
  await until('changed scope triggers preview again', () => doc.querySelector('[role="dialog"]')?.textContent?.includes('Read-only preview'));
  button('Cancel').click();
  await until('preview closes on cancel', () => !doc.querySelector('[role="dialog"]'));
  assert.equal(requests['packdeck.snapshot']().profiles.find((p: { name: string }) => p.name === 'Daily')?.on, false);

  // Plugins view (opened via Settings Advanced) surfaces both Change set history and Direct switch receipts.
  nav('settings');
  const advanced = doc.querySelector<HTMLDetailsElement>('details')!;
  assert.ok(advanced, 'Settings has an Advanced section');
  assert.equal(advanced.open, false, 'Advanced starts collapsed');
  advanced.open = true;
  button('Open Plugins and History').click();
  await until('Plugins history and receipts render', () =>
    doc.querySelector('[data-testid="plugin-history"] [data-set]') &&
    doc.querySelector('[data-testid="switch-receipts"] [data-receipt]'),
  );
  assert.match(doc.querySelector('[data-testid="plugin-history"]')!.textContent!, /Change set history/);
  assert.match(doc.querySelector('[data-testid="switch-receipts"]')!.textContent!, /Switch profile Daily off/);
});

// PACK-391: switch labels distinguish active-in-profile, in-library, and excluded states, and header says No profiles on / 1 profile on.
test('switch clarity labels distinguish active-in-profile, in-library, and excluded states across views', async t => {
  const { doc, button, nav, row, until, requests } = await setup(t);
  assert.equal(doc.querySelector('[data-slot="packdeck-brand"] [data-slot="badge"]')?.textContent?.trim(), 'No profiles on');

  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'tdd' });
  button('Refresh').click();
  await until('Daily ready', () => doc.querySelector('[aria-label="Switch Daily"]') && doc.querySelector('#app[aria-busy=false]'));

  // With Daily off, matt skills are In library (not green Active in profile).
  nav('skills');
  await until('skill cards render', () => doc.querySelector('[data-skill-key="matt:skills/tdd"]'));
  assert.match(doc.querySelector('[data-skill-key="matt:skills/tdd"]')!.textContent!, /In library/);
  assert.doesNotMatch(doc.querySelector('[data-skill-key="matt:skills/tdd"]')!.textContent!, /Active in profile/);

  // Excluding tdd marks it Excluded.
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skill-switch:matt:skills/tdd"]')!.click();
  await until('tdd excluded', () => /Excluded/.test(doc.querySelector('[data-skill-key="matt:skills/tdd"]')?.textContent ?? ''));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skill-switch:matt:skills/tdd"]')!.click();
  await until('tdd back in library', () => /In library/.test(doc.querySelector('[data-skill-key="matt:skills/tdd"]')?.textContent ?? ''));

  // Turning Daily on makes tdd Active in profile and header say 1 profile on.
  nav('profiles');
  button('Switch Daily').click();
  await confirmProfileImpact(doc, until);
  assert.equal(doc.querySelector('[data-slot="packdeck-brand"] [data-slot="badge"]')?.textContent?.trim(), '1 profile on');

  nav('skills');
  await until('tdd active in profile', () => /Active in profile/.test(doc.querySelector('[data-skill-key="matt:skills/tdd"]')?.textContent ?? ''));
  assert.match(doc.querySelector('[data-skill-key="matt:skills/grill-with-docs"]')!.textContent!, /In library/);

  // Pack view and Inspector reflect the same distinction.
  nav('library');
  row('matt').click();
  assert.match(doc.querySelector('.detail-head')!.textContent!, /1 active · 2\/2 in library/);
  button('tdd').click();
  await until('Inspector shows Active in profile', () => /Active in profile/.test(doc.querySelector('.inspector-drawer')?.textContent ?? ''));
  button('Close inspector').click();
});

// PACK-391: Profile rename, duplicate, delete; per-pack update; guided pack removal; Browse folder via packdeck:pick-directory.
test('profile lifecycle, guided pack removal, per-pack update, and Browse folder work in the panel', async t => {
  const { dir, doc, dom, button, nav, row, type, until, requests } = await setup(t);
  const pickedFolder = path.join(dir, 'picked-pack');
  fs.cpSync(path.join(dir, 'matt'), pickedFolder, { recursive: true });
  dom.window.packdeckPickDirectory = async () => pickedFolder;

  // Empty-profile adaptive first-run shows Hooks & approvals and Restore settings links.
  assert.ok(button('Hooks & approvals'));
  assert.ok(button('Restore settings'));

  // Browse folder in Add pack dialog and Create profile with saved pack.
  button('Add link or folder').click();
  await until('Add pack opens with Browse folder', () => doc.querySelector('[role="dialog"] #input-source'));
  button('Browse folder').click();
  await until('picked folder fills input', () => doc.querySelector<HTMLInputElement>('[role="dialog"] #input-source')?.value === pickedFolder);
  button('Stage for review').click();
  await until('staged review ready', () => [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Save to library'));
  const checkChoices = [...doc.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Check choices');
  if (checkChoices) {
    checkChoices.click();
    await until('choices checked', () => !button('Save to library').disabled);
  }
  button('Save to library').click();
  await until('saved card offers Create profile with this pack', () => [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Create profile with this pack'));
  button('Create profile with this pack').click();
  await until('new profile opens', () => doc.querySelector('#app[aria-busy=false]') && doc.querySelector('.detail h2')?.textContent === 'picked-pack' && !doc.querySelector('[role="dialog"]'));

  // Rename, duplicate, and delete profile.
  button('Rename').click();
  await until('rename input opens', () => doc.querySelector<HTMLInputElement>('.detail form input'));
  const renameInput = doc.querySelector<HTMLInputElement>('.detail form input')!;
  type(renameInput, 'Daily');
  button('Save name').click();
  await until('profile renamed', () => doc.querySelector('#app[aria-busy=false]') && doc.querySelector('.detail h2')?.textContent === 'Daily');

  button('Duplicate').click();
  await until('duplicate input opens', () => doc.querySelector<HTMLInputElement>('.detail form input'));
  const dupInput = doc.querySelector<HTMLInputElement>('.detail form input')!;
  type(dupInput, 'Daily Backup');
  button('Create copy').click();
  await until('profile duplicated', () => doc.querySelector('#app[aria-busy=false]') && doc.querySelector('.detail h2')?.textContent === 'Daily Backup');

  button('Delete').click();
  await until('delete confirmation opens', () => [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Confirm delete'));
  button('Confirm delete').click();
  await until('duplicate deleted', () => doc.querySelector('#app[aria-busy=false]') && doc.querySelector('.detail h2')?.textContent === 'Daily' && requests['packdeck.snapshot']().profiles.length === 1);

  // Guided pack removal lists holding profiles with jump buttons and disables Confirm remove while held.
  nav('library');
  await until('picked-pack row appears', () => [...doc.querySelectorAll('.list .row-main b')].some(node => node.textContent === 'picked-pack'));
  row('picked-pack').click();
  await until('picked-pack detail opens', () => [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Enable pack updates'));
  assert.ok(button('Enable pack updates'), 'disabled pack updates offers Settings shortcut');
  button('Remove pack').click();
  await until('guided removal lists holding profiles', () => /First remove this pack from each profile/.test(doc.querySelector('.detail')?.textContent ?? ''));
  assert.equal(button('Confirm remove').disabled, true);
  button('Open Daily').click();
  await until('jumps back to holding profile', () => doc.querySelector('.detail h2')?.textContent === 'Daily');

  // Turning pack updates on enables per-pack Update pack button, and Browse folder works in Custom skill folders.
  nav('settings');
  await until('settings renders Browse folder', () => doc.querySelector('#input-custom-root'));
  button('Browse folder').click();
  await until('custom root input filled by picker', () => doc.querySelector<HTMLInputElement>('#input-custom-root')?.value === pickedFolder);
  doc.querySelector<HTMLButtonElement>('button[aria-label="Allow pack updates"]')!.click();
  await until('pack updates saved', () => doc.querySelector('#app[aria-busy=false]') && requests['packdeck.snapshot']().packUpdates === 'on');
  nav('library');
  await until('picked-pack row reappears', () => [...doc.querySelectorAll('.list .row-main b')].some(node => node.textContent === 'picked-pack'));
  row('picked-pack').click();
  await until('Update pack enabled', () => {
    const btn = [...doc.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Update pack');
    return btn && !btn.disabled;
  });
  assert.equal(button('Update pack').disabled, false);
});

// PACK-391: Subagents naming, Filters popover active count, and empty-home adaptive first run.
test('hub renames Agents to Subagents, replaces All harnesses, and adapts empty first-run guidance', async t => {
  const { doc, button, nav, until, requests } = await setup(t, undefined, dir => ({
    homes: {
      packdeck: path.join(dir, 'packdeck'),
      claude: path.join(dir, 'claude'),
      codex: path.join(dir, 'codex'),
      gemini: path.join(dir, 'gemini'),
      grok: path.join(dir, 'grok'),
      skillRoots: [],
    },
  }));
  // Remove pre-seeded packs to test truly empty home.
  requests['packdeck.pack.remove']({ pack: 'matt' });
  requests['packdeck.pack.remove']({ pack: 'pstack' });
  button('Refresh').click();
  await until('empty first-run appears', () => doc.body.textContent!.includes('No skills found yet'));
  assert.ok(button('Add pack'));
  assert.ok(button('Scan installed skills'));
  assert.ok(button('Hooks & approvals'));
  assert.ok(button('Restore settings'));

  // Re-add matt and check the tabs + Filters active count.
  requests['packdeck.add']({ source: path.join(fixtures, 'matt'), folders: [] });
  button('Refresh').click();
  await until('matt added', () => doc.querySelector('#app[aria-busy=false]') && doc.body.textContent!.includes('Browse 2 skills'));
  nav('skills');
  // User request (fewer controls on Skills): an empty section has no tab, except Hooks.
  assert.deepEqual([...doc.querySelectorAll('.hub-switcher [role="tab"]')].map(tab => tab.textContent?.trim()), ['Skills2', 'Hooks0', 'Third-party plugins', 'Instructions']);
  assert.ok(![...doc.querySelectorAll('[role="tab"]')].some(tab => /^Agents\d*$/.test(tab.textContent?.trim() ?? '')));
  await chooseFilter(doc, 'Filter by source', 'local');
  assert.match(doc.querySelector('[data-filters-trigger]')!.textContent!, /Filters1/);

  // Command palette uses Subagents and lets users reach Plugins/History.
  button('Open command palette').click();
  await until('palette opens', () => doc.querySelector('[aria-label="Command palette search"]'));
  const input = doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!;
  Object.getOwnPropertyDescriptor(doc.defaultView!.HTMLInputElement.prototype, 'value')!.set!.call(input, 'Subagents');
  input.dispatchEvent(new doc.defaultView!.Event('input', { bubbles: true }));
  await waitForResults(doc);
  assert.match(doc.querySelector('.command-palette [role="listbox"]')!.textContent!, /Switch to Subagents/);
  [...doc.querySelectorAll<HTMLButtonElement>('.command-palette button')].find(node => node.textContent?.includes('Switch to Subagents'))!.click();
  await until('the empty section keeps its tab while it is open', () => doc.querySelector('.hub-switcher [role="tab"][aria-selected="true"]')?.textContent?.trim() === 'Subagents0');
  await tick();
});

// Formal bounded check: switch receipts keep newest-first order, cap at 20, and never record failed switches.
test('bounded check: direct-switch receipts keep newest-first order, cap at keep limit, and ignore failed switches', async t => {
  const root = fs.realpathSync(scratchFolder(t, 'packdeck-receipts-formal-'));
  const homes = { packdeck: path.join(root, 'packdeck'), claude: path.join(root, 'claude'), codex: path.join(root, 'codex'), gemini: path.join(root, 'gemini'), grok: path.join(root, 'grok'), skillRoots: [] };
  for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const api = createPanelRequests(engine);
  api['packdeck.add']({ source: path.join(fixtures, 'matt'), folders: [] });
  api['packdeck.profile.create']({ name: 'Daily' });
  api['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'tdd' });

  // Failed switch must not append a receipt.
  assert.throws(() => api['packdeck.profile.switch']({ name: 'Missing', enabled: true }));
  assert.equal(api['packdeck.switch.receipts']().receipts.length, 0);

  // The last action has a name of its own, so a log that keeps old receipts and drops new ones fails in either order.
  for (let i = 0; i < 25; i++) {
    api['packdeck.profile.switch']({ name: 'Daily', enabled: i % 2 === 0 });
  }
  api['packdeck.profile.allOff']();
  const log = api['packdeck.switch.receipts']();
  assert.equal(log.receipts.length, log.keep);
  assert.equal(log.keep, 20);
  assert.match(log.receipts[0].action, /Turn off all profiles/);
  assert.match(log.receipts[1].action, /Switch profile Daily on/);
});

// PACK-395 captain decision (capture=partial): first-run Save current setup previews supported items, discloses local-only omissions, and saves an off profile.
test('first-run Save current setup previews supported items, discloses omitted local MCP and hooks, and saves an off profile', async t => {
  const { doc, button, until, requests } = await setup(t, undefined, dir => {
    const claude = path.join(dir, 'claude');
    const claudeSkills = path.join(claude, 'skills');
    fs.mkdirSync(path.join(claudeSkills, 'local-lint'), { recursive: true });
    fs.writeFileSync(path.join(claudeSkills, 'local-lint', 'SKILL.md'), '---\nname: local-lint\ndescription: Local lint skill\n---\n\nLint.\n');
    fs.writeFileSync(
      path.join(claude, 'settings.json'),
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo check' }] }] },
        mcpServers: { localVault: { command: 'node', args: ['vault.js'], env: { SECRET_KEY: 'super-secret' } } },
      }, null, 2) + '\n',
    );
    return {
      homes: {
        packdeck: path.join(dir, 'packdeck'),
        claude,
        codex: path.join(dir, 'codex'),
        gemini: path.join(dir, 'gemini'),
        grok: path.join(dir, 'grok'),
        skillRoots: [{ id: 'claude', path: claudeSkills, harnesses: ['claude'], configHarnesses: ['claude'] }],
      },
    };
  });
  // Remove seeded library packs so this exercises an installed-only first run.
  requests['packdeck.pack.remove']({ pack: 'matt' });
  requests['packdeck.pack.remove']({ pack: 'pstack' });
  button('Refresh').click();
  await until('Save current setup button appears on installed-only first run', () =>
    [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Save my current setup'),
  );
  button('Save my current setup').click();
  await until('capture preview renders included and omitted lists', () =>
    doc.querySelector('[data-testid="capture-included"]')?.textContent?.includes('local-lint') &&
    doc.querySelector('[data-testid="capture-omitted"]')?.textContent?.includes('localVault'),
  );
  const omittedText = doc.querySelector('[data-testid="capture-omitted"]')!.textContent!;
  assert.match(omittedText, /localVault/);
  assert.match(omittedText, /Local MCP/);
  assert.match(omittedText, /Local hook/);
  assert.doesNotMatch(omittedText, /super-secret/);
  button('Save profile').click();
  await until('captured profile opens off in Profiles', () =>
    doc.querySelector('#app[aria-busy=false]') &&
    !doc.querySelector('[data-testid="save-current-profile-dialog"]') &&
    doc.querySelector('.detail h2')?.textContent === 'Current setup',
  );
  const saved = requests['packdeck.snapshot']().profiles.find((p: { name: string }) => p.name === 'Current setup');
  assert.ok(saved);
  assert.equal(saved.on, false);
  assert.equal(saved.members.length, 1);
  assert.equal(saved.members[0].skillName, 'local-lint');
});

// PACK-575 lesson 1: someone whose agents already have skills on starts by saving them, the other ways to start sit one
// step behind, and someone with nothing to save still starts by creating a profile. VISION.md keeps hooks and restore visible.
test('first screen leads with Save my current setup only while an installed skill is on, and folds the other ways to start', async t => {
  let root = '';
  const { doc, button, until, tick, requests } = await setup(t, undefined, home => {
    root = path.join(home, 'claude', 'skills');
    fs.cpSync(path.join(fixtures, 'ub', 'skills', 'ub-mode'), path.join(root, 'ub-mode'), { recursive: true });
    return {
      homes: {
        packdeck: path.join(home, 'packdeck'),
        claude: path.join(home, 'claude'),
        codex: path.join(home, 'codex'),
        gemini: path.join(home, 'gemini'),
        grok: path.join(home, 'grok'),
        skillRoots: [{ id: 'claude', path: root, harnesses: ['claude'], configHarnesses: ['claude'] }],
      },
    };
  });
  const shown = () => [...doc.querySelectorAll('#content button')].map(node => node.textContent?.trim());
  const ways = ['Create first profile', 'Import profiles', 'Add pack'];
  const refresh = async (what: string, ready: () => unknown) => {
    button('Refresh').click();
    await until(what, () => doc.querySelector('#app[aria-busy=false]') && ready());
  };
  const palette = async () => {
    button('Open command palette').click();
    await until('the palette offers New profile', () => [...doc.querySelectorAll('.command-palette button')].some(node => node.textContent?.includes('New profile')));
    [...doc.querySelectorAll<HTMLButtonElement>('.command-palette button')].find(node => node.textContent?.includes('New profile'))!.click();
    await until('the form opens', () => doc.querySelector('#input-name'));
    doc.querySelector('#input-name')!.dispatchEvent(new doc.defaultView!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  };

  await refresh('saving leads', () => shown()[0] === 'Save my current setup');
  assert.deepEqual(shown().filter(text => ways.includes(text!)), []);
  assert.equal(button('Other ways to start').getAttribute('aria-expanded'), 'false');
  assert.ok(shown().includes('Hooks & approvals') && shown().includes('Restore settings'));

  // Cancelling a form the palette opened leaves focus on the fold, since the button that usually takes it is hidden.
  await palette();
  assert.ok(doc.activeElement === button('Other ways to start'));

  button('Other ways to start').click(); await tick();
  assert.equal(button('Other ways to start').getAttribute('aria-expanded'), 'true');
  assert.deepEqual(shown().filter(text => ways.includes(text!)), ways);
  await palette();
  assert.ok(doc.activeElement === button('Create first profile'));

  const skill = requests['packdeck.snapshot']().installed.find((item: { name: string }) => item.name === 'ub-mode');
  requests['packdeck.installed.toggle']({ pack: skill.packId, path: skill.relativePath, enabled: false });
  await refresh('creating leads once every installed skill is off', () => shown()[0] === 'Create first profile');
  assert.ok(!shown().includes('Other ways to start'));
  assert.deepEqual(shown().filter(text => ways.includes(text!)), ways);
});
