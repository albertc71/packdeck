import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { openEngine } from '../src/engine.ts';
import { createPanelRequests } from '../src/panel-requests.ts';
import { packDir } from '../src/paths.ts';
import { passesThrough } from './agent-folders.ts';
import { denyRead, readsEverything } from './deny-read.ts';
import { chooseFilter, chooseMenu, closePanel, confirmProfileImpact, fixtures, openItem, openPart, profileSwitch, profileTitle, setup, showDetails, skillRow, tick, waitForResults } from './panel-setup.ts';
import { scratchFolder } from './scratch-folder.ts';

// PACK-391: direct switches record receipts beside Plugins Change set history, while read-only checks write none.
test('direct switches record receipts beside Plugins Change set history and failed switches record none', async t => {
  const { doc, button, nav, until, requests, refresh } = await setup(t);
  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'tdd' });
  await refresh();
  await until('Daily appears', () => doc.querySelector('[data-focus-key="profile-switch:Daily"]') && doc.querySelector('#app[aria-busy=false]'));

  // First profile switch shows impact preview and lands in Change set history on confirm.
  profileSwitch(doc, 'Daily').click();
  await confirmProfileImpact(doc, until);
  assert.equal(requests['packdeck.plugins.history']().sets.length, 1);

  // Repeat toggle on the same unchanged low-risk profile runs directly and writes a direct-switch receipt.
  profileSwitch(doc, 'Daily').click();
  await until('repeat direct switch finishes', () => doc.querySelector('#app[aria-busy=false]') && requests['packdeck.snapshot']().profiles.find((p: { name: string }) => p.name === 'Daily')?.on === false);
  assert.ok(!doc.querySelector('[role="dialog"]'), 'unchanged low-risk repeat toggle needs no dialog');
  const receipts = requests['packdeck.switch.receipts']();
  assert.ok(receipts.receipts.length >= 1, 'direct switch recorded a receipt');
  assert.match(receipts.receipts[0].action, /Switch profile Daily off/);
  assert.match(receipts.receipts[0].recovery, /Restore agent settings/);

  // Adding a skill changes the profile's scope, so the next switch previews again.
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'grill-with-docs' });
  await refresh();
  await until('updated profile loads', () => doc.querySelector('#app[aria-busy=false]') && doc.querySelector('[data-focus-key="profile:Daily"]')?.textContent === 'Daily2 skills');
  profileSwitch(doc, 'Daily').click();
  await until('changed scope triggers preview again', () => doc.querySelector('[role="dialog"]')?.textContent?.includes('Nothing is written until you press'));
  button('Cancel').click();
  await until('preview closes on cancel', () => !doc.querySelector('[role="dialog"]'));
  assert.equal(requests['packdeck.snapshot']().profiles.find((p: { name: string }) => p.name === 'Daily')?.on, false);

  // Plugins view (opened via Settings Advanced) surfaces both Change set history and Direct switch receipts.
  nav('settings');
  await until('Settings Advanced button renders', () => doc.querySelector('[data-testid="settings-open-advanced"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="settings-open-advanced"]')!.click();
  await until('Advanced sub-page opens', () => [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Open Plugins and History'));
  button('Open Plugins and History').click();
  await until('Plugins history and receipts render', () =>
    doc.querySelector('[data-testid="plugin-history"] [data-set]') &&
    doc.querySelector('[data-testid="switch-receipts"] [data-receipt]'),
  );
  assert.match(doc.querySelector('[data-testid="plugin-history"]')!.textContent!, /Change set history/);
  assert.match(doc.querySelector('[data-testid="switch-receipts"]')!.textContent!, /Switch profile Daily off/);
});

// PACK-391: switch labels distinguish active-in-profile, in-library, and excluded states, and Home says Nothing is on / 1 profile on.
test('switch clarity labels distinguish active-in-profile, in-library, and excluded states across views', async t => {
  const { doc, nav, until, requests, refresh } = await setup(t);
  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'tdd' });
  await refresh();
  await until('Daily ready', () => doc.querySelector('[data-focus-key="profile-switch:Daily"]') && doc.querySelector('#app[aria-busy=false]'));
  assert.equal(doc.querySelector('#content h1')?.textContent, 'Nothing is on');

  // With Daily off, matt skills are In library (not Active in profile). Show details says so on each row.
  await showDetails(doc);
  nav('skills');
  await until('skill rows render', () => doc.querySelector('[data-skill-key="matt:skills/tdd"]'));
  assert.match(doc.querySelector('[data-skill-key="matt:skills/tdd"]')!.textContent!, /In library/);
  assert.doesNotMatch(doc.querySelector('[data-skill-key="matt:skills/tdd"]')!.textContent!, /Active in profile/);

  // Excluding tdd marks it Excluded.
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skill-switch:matt:skills/tdd"]')!.click();
  await until('tdd excluded', () => /Excluded/.test(doc.querySelector('[data-skill-key="matt:skills/tdd"]')?.textContent ?? ''));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skill-switch:matt:skills/tdd"]')!.click();
  await until('tdd back in library', () => /In library/.test(doc.querySelector('[data-skill-key="matt:skills/tdd"]')?.textContent ?? ''));

  // Its panel names the profile that holds it, since turning that one on is what brings it to the agents.
  const state = () => doc.querySelector('[data-testid="skill-state"]')?.textContent ?? '';
  await openItem(doc, skillRow(doc, 'matt:skills/tdd'));
  assert.match(state(), /No profile that is on uses it.*Your Daily profile holds it\. Turn that profile on to use it\./);
  await closePanel(doc);

  // Turning Daily on makes tdd Active in profile and Home say 1 profile on.
  nav('profiles');
  profileSwitch(doc, 'Daily').click();
  await confirmProfileImpact(doc, until);
  assert.equal(doc.querySelector('#content h1')?.textContent, '1 profile on');

  nav('skills');
  await until('tdd active in profile', () => /Active in profile/.test(doc.querySelector('[data-skill-key="matt:skills/tdd"]')?.textContent ?? ''));
  assert.match(doc.querySelector('[data-skill-key="matt:skills/grill-with-docs"]')!.textContent!, /In library/);

  // The pack's heading and the skill's panel draw the same distinction.
  await nav('library');
  assert.match(doc.querySelector('[data-pack-heading="matt"]')!.parentElement!.textContent!, /1 active · 2\/2 in library/);
  const panel = await openItem(doc, skillRow(doc, 'matt:skills/tdd'));
  assert.match(panel.querySelector('[data-testid="skill-state"]')!.textContent!, /From your Daily profile/);
  await openItem(doc, skillRow(doc, 'matt:skills/grill-with-docs'));
  await until('the panel of a skill no profile holds says so', () => /No profile that is on uses it.*Add it to a profile that is on/.test(state()));
});

// PACK-391: Profile rename, duplicate, delete; per-pack update; guided pack removal; Browse folder via packdeck:pick-directory.
test('profile lifecycle, guided pack removal, per-pack update, and Browse folder work in the panel', async t => {
  const { dir, doc, dom, button, nav, type, until, requests } = await setup(t);
  const pickedFolder = path.join(dir, 'picked-pack');
  fs.cpSync(path.join(dir, 'matt'), pickedFolder, { recursive: true });
  dom.window.packdeckPickDirectory = async () => pickedFolder;

  // The sidebar keeps Hooks and approvals and Restore agent settings on every screen (VISION.md).
  assert.ok(button('Hooks and approvals'));
  assert.ok(button('Restore agent settings'));

  // Browse folder in Add pack dialog and Create profile with saved pack.
  button('Add a link or folder').click();
  await until('Add pack opens with Browse folder', () => doc.querySelector('[role="dialog"] #input-source'));
  button('Browse folder').click();
  await until('picked folder fills input', () => doc.querySelector<HTMLInputElement>('[role="dialog"] #input-source')?.value === pickedFolder);
  button('Stage for review').click();
  await until('staged review ready', () => [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Save to Library'));
  await until('choices ready', () => !button('Save to Library').disabled);
  button('Save to Library').click();
  await until('saved card offers Create profile with this pack', () => [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Create profile with this pack'));
  button('Create profile with this pack').click();
  await until('new profile opens', () => doc.querySelector('#app[aria-busy=false]') && profileTitle(doc) === 'picked-pack' && !doc.querySelector('[role="dialog"]'));

  // Rename, duplicate, and delete profile.
  await chooseMenu(doc, 'More for this profile', 'Rename');
  await until('rename input opens', () => doc.querySelector<HTMLInputElement>('[role="dialog"] form input'));
  const renameInput = doc.querySelector<HTMLInputElement>('[role="dialog"] form input')!;
  type(renameInput, 'Daily');
  button('Save name').click();
  await until('profile renamed', () => doc.querySelector('#app[aria-busy=false]') && profileTitle(doc) === 'Daily');

  await chooseMenu(doc, 'More for this profile', 'Duplicate');
  await until('duplicate input opens', () => doc.querySelector<HTMLInputElement>('[role="dialog"] form input'));
  const dupInput = doc.querySelector<HTMLInputElement>('[role="dialog"] form input')!;
  type(dupInput, 'Daily Backup');
  button('Create copy').click();
  await until('profile duplicated', () => doc.querySelector('#app[aria-busy=false]') && profileTitle(doc) === 'Daily Backup');

  await chooseMenu(doc, 'More for this profile', 'Delete');
  await until('delete confirmation opens', () => [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Confirm delete'));
  button('Confirm delete').click();
  await until('duplicate deleted', () => doc.querySelector('#app[aria-busy=false]') && doc.querySelector('[data-focus-key="profile:Daily"]') && requests['packdeck.snapshot']().profiles.length === 1);

  // Guided pack removal lists holding profiles with jump buttons and disables Confirm remove while held.
  const heading = () => [...doc.querySelectorAll<HTMLElement>('[data-pack-heading]')].find(node => node.textContent === 'picked-pack');
  const packPart = async () => {
    await nav('library');
    await until('the heading of picked-pack appears', heading);
    const ofPack = [...doc.querySelectorAll<HTMLElement>('[data-skill-key]')].map(node => node.dataset.skillKey!).filter(key => key.startsWith(`${heading()!.dataset.packHeading}:`));
    assert.ok(ofPack[0], `picked-pack (${heading()!.dataset.packHeading}) has a skill in the list: ${[...doc.querySelectorAll<HTMLElement>('[data-skill-key]')].map(node => node.dataset.skillKey)}`);
    await openItem(doc, skillRow(doc, ofPack[0]));
    return openPart(doc, 'files');
  };
  const offers = (part: HTMLElement) => [...part.querySelectorAll('button')].map(node => node.textContent?.trim());
  assert.ok(offers(await packPart()).includes('Enable pack updates'), 'disabled pack updates offers Settings shortcut');
  await chooseMenu(doc, 'More for picked-pack', 'Remove pack');
  await until('guided removal lists holding profiles', () => /First remove this pack from each profile/.test(doc.querySelector('[role="dialog"]')?.textContent ?? ''));
  assert.equal(button('Confirm remove').disabled, true);
  button('Open Daily').click();
  await until('jumps back to holding profile', () => profileTitle(doc) === 'Daily');

  // Turning pack updates on enables per-pack Update pack button, and Browse folder works in Packs and folders.
  nav('settings');
  await until('Settings Packs and folders row renders', () => doc.querySelector('[data-testid="settings-open-packs"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="settings-open-packs"]')!.click();
  await until('settings renders Browse folder', () => doc.querySelector('#input-custom-root'));
  button('Browse folder').click();
  await until('custom root input filled by picker', () => doc.querySelector<HTMLInputElement>('#input-custom-root')?.value === pickedFolder);
  doc.querySelector<HTMLButtonElement>('button[aria-label="Allow pack updates"]')!.click();
  await until('pack updates saved', () => doc.querySelector('#app[aria-busy=false]') && requests['packdeck.snapshot']().packUpdates === 'on');
  await packPart();
  await until('Update pack enabled', () => {
    const btn = [...doc.querySelectorAll<HTMLButtonElement>('[data-item-panel] button')].find(b => b.textContent?.trim() === 'Update pack');
    return btn && !btn.disabled;
  });
});

// PACK-391: Subagents naming, a filtered list saying so, and empty-home adaptive first run.
test('hub renames Agents to Subagents, replaces All harnesses, and adapts empty first-run guidance', async t => {
  const { doc, button, nav, until, requests, refresh } = await setup(t, undefined, dir => ({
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
  await refresh();
  await until('empty first-run appears', () => doc.body.textContent!.includes('No skills found yet'));
  assert.ok(button('Add a link or folder'));
  assert.ok(button('Create a profile'));
  assert.ok(button('Hooks and approvals'));
  assert.ok(button('Restore agent settings'));

  // Re-add matt and check the type buttons, and that a filter says how much of the list it leaves.
  requests['packdeck.add']({ source: path.join(fixtures, 'matt'), folders: [] });
  await refresh();
  await until('matt added', () => doc.querySelector('#app[aria-busy=false]') && doc.querySelector('#content h1')?.textContent === 'You have 2 skills, none on yet');
  nav('skills');
  // The approved new Library has one button for each type the person has, and Hooks always. The agents' settings here
  // name two plugins.
  const types = () => [...doc.querySelectorAll('[aria-label="Types"] button')].map(node => node.textContent?.trim());
  await until('plugins are counted', () => types().length > 2);
  assert.deepEqual(types(), ['Skills2', 'Hooks', 'Plugins']);
  await chooseFilter(doc, 'Filter by source', 'local');
  assert.equal(doc.querySelector('.skills-hub [role="status"]')!.textContent, '2 of 2');
  assert.ok(button('Clear filters'));

  // Command palette uses Subagents and lets users reach Plugins/History.
  button('Search or ask').click();
  await until('palette opens', () => doc.querySelector('[aria-label="Command palette search"]'));
  const input = doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!;
  Object.getOwnPropertyDescriptor(doc.defaultView!.HTMLInputElement.prototype, 'value')!.set!.call(input, 'Subagents');
  input.dispatchEvent(new doc.defaultView!.Event('input', { bubbles: true }));
  await waitForResults(doc);
  assert.match(doc.querySelector('.command-palette [role="listbox"]')!.textContent!, /Go to Subagents/);
  [...doc.querySelectorAll<HTMLButtonElement>('.command-palette button')].find(node => node.textContent?.includes('Go to Subagents'))!.click();
  await until('an empty type keeps its button while it is open', () => doc.querySelector('[aria-label="Types"] [aria-pressed="true"]')?.textContent?.trim() === 'Subagents0');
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
  const { doc, button, until, requests, refresh } = await setup(t, undefined, dir => {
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
  await refresh();
  await until('Save my current setup leads on an installed-only first run', () =>
    [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Save my current setup'),
  );
  // Saving without turning on is New, Save what is on now, once there is a profile; the first screen's own button turns it on.
  requests['packdeck.profile.create']({ name: 'Empty' });
  await refresh();
  await until('Home is drawn', () => doc.querySelector('[data-focus-key="home-new"]'));
  await chooseMenu(doc, 'New', 'Save what is on now');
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
    profileTitle(doc) === 'Current setup',
  );
  const saved = requests['packdeck.snapshot']().profiles.find((p: { name: string }) => p.name === 'Current setup');
  assert.ok(saved);
  assert.equal(saved.on, false);
  assert.equal(saved.members.length, 1);
  assert.equal(saved.members[0].skillName, 'local-lint');
});

// PACK-575 lesson 1: someone whose agents already have skills on starts by saving them, the other ways to start sit one
// step behind, and someone with nothing to save still starts by adding or creating. VISION.md keeps hooks and restore visible.
test('first screen leads with Save my current setup only while an installed skill is on, and folds the other ways to start', async t => {
  let root = '';
  const { doc, button, until, requests, refresh } = await setup(t, undefined, home => {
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
  const rescan = async (what: string, ready: () => unknown) => {
    await refresh();
    await until(what, () => doc.querySelector('#app[aria-busy=false]') && ready());
  };

  await rescan('saving leads', () => shown()[0] === 'Save my current setup');
  assert.deepEqual(shown(), ['Save my current setup', 'Other ways to start']);
  assert.ok(button('Hooks and approvals') && button('Restore agent settings'));

  // Cancelling a form the palette opened leaves the keyboard on the screen's heading, since the palette is gone.
  button('Search or ask').click();
  await until('the palette offers New profile', () => [...doc.querySelectorAll('.command-palette button')].some(node => node.textContent?.includes('New profile')));
  [...doc.querySelectorAll<HTMLButtonElement>('.command-palette button')].find(node => node.textContent?.includes('New profile'))!.click();
  await until('the form opens', () => doc.querySelector('#input-name'));
  doc.querySelector('#input-name')!.dispatchEvent(new doc.defaultView!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await until('focus goes to the heading', () => doc.activeElement === doc.querySelector('#content h1'));

  button('Other ways to start').click();
  await until('the other ways open', () => doc.querySelector('[role="dialog"]'));
  assert.deepEqual([...doc.querySelectorAll('[role="dialog"] li')].map(node => node.firstElementChild!.firstChild!.textContent),
    ['Add a link or folder', 'Import profiles', 'Empty profile', 'Look for skills again', 'Just look around']);
  button('Back').click();
  await until('the other ways close', () => !doc.querySelector('[role="dialog"]'));

  const skill = requests['packdeck.snapshot']().installed.find((item: { name: string }) => item.name === 'ub-mode');
  requests['packdeck.installed.toggle']({ pack: skill.packId, path: skill.relativePath, enabled: false });
  await rescan('creating leads once every installed skill is off', () => shown()[0] !== 'Save my current setup');
  assert.deepEqual(shown(), ['Add a link or folder', 'Create a profile', 'Other ways to start']);
});

// Intent: First-run Save my current setup turns on open agents' items through completion beside a closed agent folder,
// while Home Save what is on now saves an off profile with one wrapping folder path, names newly closed folders on a
// stale Save refusal, and leaves closed files untouched.
test('First-run Save my current setup turns on open items beside a closed agent folder and leaves the closed folder untouched', { skip: readsEverything || passesThrough }, async t => {
  let closedCodex = '';
  let codexConfig = '';
  let codexSkill = '';
  const { doc, button, until, requests, refresh } = await setup(t, undefined, dir => {
    const claude = path.join(dir, 'claude');
    const codex = path.join(dir, 'codex');
    closedCodex = codex;
    codexConfig = path.join(codex, 'config.toml');
    codexSkill = path.join(codex, 'skills', 'deploy-checks', 'SKILL.md');
    fs.mkdirSync(path.join(claude, 'skills', 'local-lint'), { recursive: true });
    fs.writeFileSync(path.join(claude, 'skills', 'local-lint', 'SKILL.md'), '---\nname: local-lint\ndescription: Local lint skill\n---\n\nLint.\n');
    fs.mkdirSync(path.dirname(codexSkill), { recursive: true });
    fs.writeFileSync(codexSkill, '---\nname: deploy-checks\ndescription: Deploy checks\n---\n\nCheck.\n');
    fs.writeFileSync(path.join(claude, 'settings.json'), '{}\n');
    fs.writeFileSync(codexConfig, '');
    return {
      homes: {
        packdeck: path.join(dir, 'packdeck'),
        claude,
        codex,
        gemini: path.join(dir, 'gemini'),
        grok: path.join(dir, 'grok'),
        skillRoots: [
          { id: 'claude', path: path.join(claude, 'skills'), harnesses: ['claude'], configHarnesses: ['claude'] },
          { id: 'codex', path: path.join(codex, 'skills'), harnesses: ['codex'], configHarnesses: ['codex'] },
        ],
      },
    };
  });
  requests['packdeck.pack.remove']({ pack: 'matt' });
  requests['packdeck.pack.remove']({ pack: 'pstack' });
  const codexBefore = [fs.readFileSync(codexConfig, 'utf8'), fs.readFileSync(codexSkill, 'utf8')];

  const reopen = denyRead(closedCodex);
  try {
    await refresh();
    await until('First-run screen shows Save my current setup beside closed codex', () =>
      doc.querySelector('#app[aria-busy=false]') && [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Save my current setup'),
    );
    button('Save my current setup').click();
    await until('First-run CheckStep renders open skill, closed-folder warning and ready Turn on button', () =>
      doc.querySelector('[data-testid="first-check"]')?.textContent?.includes('local-lint') &&
      doc.querySelector('[data-testid="first-check-unopened"]')?.textContent?.includes(closedCodex) &&
      !button('Turn on').disabled,
    );
    const firstCheckWarning = doc.querySelector('[data-testid="first-check-unopened"]')!.textContent!;
    assert.match(firstCheckWarning, /EACCES/);
    assert.equal(doc.querySelector('[data-testid="first-check"]')?.textContent?.includes('deploy-checks'), false);

    button('Turn on').click();
    await until('First-run Turn on finishes with an active profile and closed-folder notice', () =>
      doc.querySelector('#app[aria-busy=false]') &&
      !doc.querySelector('[data-testid="first-check"]') &&
      requests['packdeck.snapshot']().profiles.some((p: { name: string; on: boolean }) => p.name === 'Current setup' && p.on),
    );
    assert.equal(doc.querySelectorAll('#messages .error').length, 0);
    assert.ok(doc.querySelector('#messages')?.textContent?.includes(closedCodex), doc.querySelector('#messages')?.textContent ?? '');
    const turnedOn = requests['packdeck.snapshot']().profiles.find((p: { name: string }) => p.name === 'Current setup');
    assert.equal(turnedOn?.on, true);
    assert.deepEqual(turnedOn?.members.map((m: { skillName?: string }) => m.skillName), ['local-lint']);
  } finally {
    reopen();
  }
  assert.deepEqual([fs.readFileSync(codexConfig, 'utf8'), fs.readFileSync(codexSkill, 'utf8')], codexBefore);
});

test('Home Save what is on now saves off beside a closed folder, deduplicates its path, and names a newly closed folder on stale Save', { skip: readsEverything || passesThrough }, async t => {
  let closedCodex = '';
  let claudeSettings = '';
  let codexPackFile = '';
  const { doc, button, until, requests, refresh } = await setup(t, undefined, dir => {
    const claude = path.join(dir, 'claude');
    const codex = path.join(dir, 'codex');
    const packdeck = path.join(dir, 'packdeck');
    closedCodex = codex;
    claudeSettings = path.join(claude, 'settings.json');
    codexPackFile = path.join(packDir(packdeck, 'installed:codex'), 'pack.json');
    fs.mkdirSync(path.join(claude, 'skills', 'local-lint'), { recursive: true });
    fs.writeFileSync(path.join(claude, 'skills', 'local-lint', 'SKILL.md'), '---\nname: local-lint\ndescription: Local lint skill\n---\n\nLint.\n');
    fs.mkdirSync(path.join(codex, 'skills', 'deploy-checks'), { recursive: true });
    fs.writeFileSync(path.join(codex, 'skills', 'deploy-checks', 'SKILL.md'), '---\nname: deploy-checks\ndescription: Deploy checks\n---\n\nCheck.\n');
    fs.writeFileSync(claudeSettings, '{}\n');
    fs.writeFileSync(path.join(codex, 'config.toml'), '');
    return {
      homes: {
        packdeck,
        claude,
        codex,
        gemini: path.join(dir, 'gemini'),
        grok: path.join(dir, 'grok'),
        skillRoots: [
          { id: 'claude', path: path.join(claude, 'skills'), harnesses: ['claude'], configHarnesses: ['claude'] },
          { id: 'codex', path: path.join(codex, 'skills'), harnesses: ['codex'], configHarnesses: ['codex'] },
        ],
      },
    };
  });
  requests['packdeck.pack.remove']({ pack: 'matt' });
  requests['packdeck.pack.remove']({ pack: 'pstack' });
  requests['packdeck.profile.create']({ name: 'Empty' });
  await refresh();
  await until('Home is drawn with seeded codex inventory', () =>
    doc.querySelector('[data-focus-key="home-new"]') && doc.querySelector('#app[aria-busy=false]') && fs.existsSync(codexPackFile),
  );
  const claudeBefore = fs.readFileSync(claudeSettings, 'utf8');

  await chooseMenu(doc, 'New', 'Save what is on now');
  await until('open preview lists both skills before codex closes', () =>
    doc.querySelector('[data-testid="capture-included"]')?.textContent?.includes('deploy-checks'),
  );
  const reopen = denyRead(closedCodex);
  try {
    button('Save profile').click();
    await until('stale Save refusal names the newly closed folder', () => {
      const dialogText = doc.querySelector('[data-testid="save-current-profile-dialog"]')?.textContent ?? '';
      return dialogText.includes('changed since this preview') && dialogText.includes(closedCodex);
    });
    assert.match(doc.querySelector('[data-testid="save-current-profile-dialog"]')!.textContent!, /EACCES/);
    assert.equal(requests['packdeck.snapshot']().profiles.some((p: { name: string }) => p.name === 'Current setup'), false);
    button('Cancel').click();
    await until('dialog closes', () => !doc.querySelector('[data-testid="save-current-profile-dialog"]'));

    await chooseMenu(doc, 'New', 'Save what is on now');
    await until('capture dialog shows open skill and closed folder', () =>
      doc.querySelector('[data-testid="capture-included"]')?.textContent?.includes('local-lint') &&
      doc.querySelector('[data-testid="capture-omitted"]')?.textContent?.includes(closedCodex),
    );
    const omittedText = doc.querySelector('[data-testid="capture-omitted"]')!.textContent!;
    assert.match(omittedText, /Could not open/);
    assert.match(omittedText, /EACCES/);
    assert.equal(omittedText.split(closedCodex).length - 1, 1, 'folder path appears once in capture-omitted');
    assert.equal(doc.querySelector('[data-testid="capture-included"]')?.textContent?.includes('deploy-checks'), false);

    button('Save profile').click();
    await until('captured profile opens off and shows closed-folder notice', () =>
      doc.querySelector('#app[aria-busy=false]') &&
      !doc.querySelector('[data-testid="save-current-profile-dialog"]') &&
      profileTitle(doc) === 'Current setup',
    );
    assert.equal(doc.querySelectorAll('#messages .error').length, 0);
    assert.ok(doc.querySelector('#messages')?.textContent?.includes(closedCodex), doc.querySelector('#messages')?.textContent ?? '');
    assert.equal(fs.readFileSync(claudeSettings, 'utf8'), claudeBefore, 'Home Save writes no agent settings');
    const saved = requests['packdeck.snapshot']().profiles.find((p: { name: string }) => p.name === 'Current setup');
    assert.equal(saved?.on, false);
    assert.deepEqual(saved?.members.map((m: { skillName?: string }) => m.skillName), ['local-lint']);
    // Post-save desktop refresh calls scanInstalled, which retires an unreferenced closed root's inventory.
    assert.equal(fs.existsSync(codexPackFile), false);
  } finally {
    reopen();
  }
});
