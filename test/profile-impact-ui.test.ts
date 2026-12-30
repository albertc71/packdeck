import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { denyRead, readsEverything } from './deny-read.ts';
import { passesThrough } from './agent-folders.ts';
import { setup, profileSwitch, confirmButton, confirmProfileImpact, openProfile, chooseMenu, waitForDom, type Answer } from './panel-setup.ts';

// PACK-391: the first profile switch shows its impact before changing files and leaves a History receipt.
test('profile switch previews before applying and records the change', async t => {
  const { requests, doc, button, tick, until, dir, refresh } = await setup(t);
  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'tdd' });
  refresh();
  await until('profile is ready', () => doc.querySelector('[data-focus-key="profile-switch:Daily"]') && doc.querySelector('#app[aria-busy=false]'));
  const before = fs.readFileSync(path.join(dir, 'packdeck', 'profiles.json'), 'utf8');
  const settings = fs.readFileSync(path.join(dir, 'claude', 'settings.json'), 'utf8');
  profileSwitch(doc, 'Daily').click();
  await until('impact is checked', () => confirmButton(doc)?.disabled === false);
  assert.match(doc.querySelector('[role="dialog"]')?.textContent ?? '', /1 skill/);
  assert.equal(fs.readFileSync(path.join(dir, 'packdeck', 'profiles.json'), 'utf8'), before);
  assert.equal(fs.readFileSync(path.join(dir, 'claude', 'settings.json'), 'utf8'), settings);
  confirmButton(doc)!.click();
  await until('switch finishes', () => doc.querySelector('#app[aria-busy=false]') && !doc.querySelector('[role="dialog"]'));
  assert.equal(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Daily')?.on, true);
  assert.match(requests['packdeck.plugins.history']().sets[0]?.summary.join(' ') ?? '', /Switch profile:Daily on/);
  await tick();
});

// PACK-550: a switch refused after Confirm switch says why in the open dialog, and on the page only once that is closed.
test('a refused profile switch says why in its own dialog until the next press', async t => {
  let held: Promise<void> | undefined;
  let release = () => {};
  // Registered before setup's own cleanup, which waits for every answer still held.
  t.after(() => release());
  const { requests, doc, button, tick, until, refresh } = await setup(t, (name, result) => name === 'packdeck.plugins.apply' && held ? held.then(() => result) : result);
  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'tdd' });
  refresh();
  await until('profile is ready', () => doc.querySelector('[data-focus-key="profile-switch:Daily"]') && doc.querySelector('#app[aria-busy=false]'));
  const reason = () => doc.querySelector('[role="dialog"] [role="alert"]')?.textContent;
  const checked = () => until('impact is checked', () => confirmButton(doc)?.disabled === false);
  const refuse = async () => {
    confirmButton(doc)!.click();
    await until('the press is answered', () => doc.querySelector('#app[aria-busy=false]') && reason());
    assert.ok(!doc.querySelector('#messages .error'), 'the page behind the dialog does not say it again');
    assert.match(reason() ?? '', /differs from what was shown, so nothing changed/);
    assert.equal(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Daily')?.on, false);
  };

  profileSwitch(doc, 'Daily').click();
  await checked();
  const again = () => [...doc.querySelectorAll('[role="dialog"] [role="status"]')].map(node => node.textContent).find(line => /checked again/.test(line ?? ''));
  assert.equal(again(), undefined, 'a first preview does not say it was checked again');
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'grill-with-docs' });
  await refuse();
  assert.match(reason() ?? '', /: Daily now holds grill-with-docs from matt\. Review it again$/);
  await checked();
  assert.match(doc.querySelector('[role="dialog"]')?.textContent ?? '', /2 skills become available/, 'the preview counts the skill that came');
  assert.equal(again(), 'Packdeck has checked again, and the preview above shows what would happen now. Press Turn on again to go ahead.');

  button('Cancel').click();
  await until('the page shows the refusal once its dialog is gone', () => doc.querySelector('#messages .error'));
  profileSwitch(doc, 'Daily').click();
  await checked();
  assert.equal(reason(), undefined, 'a new preview opens without the earlier refusal');

  requests['packdeck.profile.remove']({ name: 'Daily', pack: 'matt', skill: 'grill-with-docs' });
  await refuse();
  await checked();
  held = new Promise(resolve => { release = resolve; });
  confirmButton(doc)!.click();
  await tick();
  assert.ok(doc.querySelector('#app[aria-busy=true]') && doc.querySelector('[role="dialog"]'), 'the next press is still running in the open dialog');
  assert.equal(reason(), undefined, 'the next press clears the reason');
  release();
  await until('the next press switches', () => doc.querySelector('#app[aria-busy=false]') && !doc.querySelector('[role="dialog"]'));
  assert.equal(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Daily')?.on, true);
});

// The dialog of a profile that is ready to switch on, with its check answered.
async function preview(t: import('node:test').TestContext, answer?: Answer) {
  const panel = await setup(t, answer);
  const { requests, doc, until, refresh } = panel;
  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'tdd' });
  refresh();
  await until('profile is ready', () => doc.querySelector('[data-focus-key="profile-switch:Daily"]') && doc.querySelector('#app[aria-busy=false]'));
  profileSwitch(doc, 'Daily').click();
  const confirm = () => confirmButton(doc);
  const checked = () => until('impact is checked', () => confirm()?.disabled === false);
  await checked();
  const dialog = () => doc.querySelector('[role="dialog"]')?.textContent ?? '';
  return { ...panel, confirm, checked, dialog };
}

// Confirm is offered again only where pressing it can help.
test('a refused switch the new check refuses too is not offered again', async t => {
  const { requests, doc, until, confirm, dialog } = await preview(t);
  requests['packdeck.profile.delete']({ name: 'Daily' });
  confirm()!.click();
  await until('the new check refuses', () => doc.querySelector('#app[aria-busy=false]') && doc.querySelectorAll('[role="dialog"] [role="alert"]').length === 2);
  assert.equal(confirm()?.disabled, true);
  assert.match(dialog(), /This profile is no longer available/);
  assert.doesNotMatch(dialog(), /checked again/);
});

test('a switch that failed while its preview stayed the same is not said to be checked again', async t => {
  const { requests, until, dir, confirm, checked, dialog } = await preview(t);
  const lock = path.join(dir, 'packdeck', '.write-lock');
  const apply = requests['packdeck.plugins.apply'];
  // Another live process writes the library during the press. This one's parent runs for as long as the test does.
  requests['packdeck.plugins.apply'] = input => {
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.ppid }));
    try { return apply(input); } finally { fs.rmSync(lock, { recursive: true }); }
  };
  confirm()!.click();
  await until('the press is answered', () => /Packdeck is writing this library/.test(dialog()));
  await checked();
  assert.doesNotMatch(dialog(), /checked again/);
});

test('a refusal keeps its reason when the library cannot be read again after it', async t => {
  let unread = false;
  const { requests, until, confirm, checked, dialog } = await preview(t, (name, result) => {
    if (unread && name === 'packdeck.snapshot') throw new Error('the library could not be read');
    return result;
  });
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'grill-with-docs' });
  unread = true;
  confirm()!.click();
  await until('the press is answered', () => /Daily now holds grill-with-docs from matt/.test(dialog()));
  await checked();
  assert.doesNotMatch(dialog(), /checked again/, 'the preview still counts the skills it held before');
});

// Intent: turning on a profile whose skill clashes with one already on shows the preview and names the clash before
// anything is written, both on the first switch and after that profile was confirmed before.
test('turning on a clashing off profile opens the preview and names the clash before writing, also when confirmed before', async t => {
  const { requests, doc, button, until, dir, refresh } = await setup(t);
  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'tdd' });
  requests['packdeck.profile.create']({ name: 'Review' });
  requests['packdeck.profile.add']({ name: 'Review', pack: 'pstack', skill: 'tdd' });
  requests['packdeck.profile.create']({ name: 'Work' });
  requests['packdeck.profile.add']({ name: 'Work', pack: 'matt', skill: 'grill-with-docs' });
  refresh();
  await until('profiles are ready', () => doc.querySelector('[data-focus-key="profile-switch:Review"]') && doc.querySelector('#app[aria-busy=false]'));

  const profilesFile = path.join(dir, 'packdeck', 'profiles.json');
  const claudeSettings = path.join(dir, 'claude', 'settings.json');
  const readState = () => [fs.readFileSync(profilesFile, 'utf8'), fs.readFileSync(claudeSettings, 'utf8')];

  // Turn Daily on and confirm its preview.
  profileSwitch(doc, 'Daily').click();
  await confirmProfileImpact(doc, until);

  // First switch of off Review while Daily is on: preview must open and name Daily and tdd before writing.
  const beforeFirst = readState();
  profileSwitch(doc, 'Review').click();
  await until('first clashing preview is ready', () => confirmButton(doc)?.disabled === false);
  assert.match(doc.querySelector('[role="dialog"]')?.textContent ?? '', /Daily also has tdd\./);
  assert.deepEqual(readState(), beforeFirst, 'first clashing preview writes nothing before Turn on');
  button('Cancel').click();
  await until('dialog closes after Cancel', () => !doc.querySelector('[role="dialog"]'));
  assert.deepEqual(readState(), beforeFirst);
  assert.equal(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Review')?.on, false);

  // Confirm Review once with Daily off so Review is remembered as confirmed.
  profileSwitch(doc, 'Daily').click();
  await until('Daily turns off quietly', () => doc.querySelector('#app[aria-busy=false]') && requests['packdeck.snapshot']().profiles.find(p => p.name === 'Daily')?.on === false);
  profileSwitch(doc, 'Review').click();
  await confirmProfileImpact(doc, until);
  assert.equal(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Review')?.on, true);
  profileSwitch(doc, 'Review').click();
  await until('Review turns off quietly', () => doc.querySelector('#app[aria-busy=false]') && requests['packdeck.snapshot']().profiles.find(p => p.name === 'Review')?.on === false);

  // Turn Daily back on (already confirmed, no clash -> stays quiet).
  profileSwitch(doc, 'Daily').click();
  await until('Daily turns back on quietly', () => doc.querySelector('#app[aria-busy=false]') && requests['packdeck.snapshot']().profiles.find(p => p.name === 'Daily')?.on === true);
  assert.ok(!doc.querySelector('[role="dialog"]'), 'non-clashing confirmed Daily turns on without preview');

  // Repeat switch of confirmed Review while Daily is on: MUST still open preview and name the clash before writing.
  const beforeRepeat = readState();
  profileSwitch(doc, 'Review').click();
  await until('repeat clashing preview opens', () => confirmButton(doc)?.disabled === false);
  assert.match(doc.querySelector('[role="dialog"] h2')?.textContent ?? '', /Turn on Review\?/);
  assert.match(doc.querySelector('[role="dialog"]')?.textContent ?? '', /Daily also has tdd\./);
  assert.deepEqual(readState(), beforeRepeat, 'repeat clashing preview writes nothing before Turn on');

  // Cancel writes nothing and keeps Review off.
  button('Cancel').click();
  await until('repeat dialog closes on Cancel', () => !doc.querySelector('[role="dialog"]'));
  assert.deepEqual(readState(), beforeRepeat);
  assert.equal(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Review')?.on, false);

  // Confirming turns Review on and Home shows the clash.
  profileSwitch(doc, 'Review').click();
  await until('repeat clashing preview opens again', () => confirmButton(doc)?.disabled === false);
  assert.match(doc.querySelector('[role="dialog"]')?.textContent ?? '', /Daily also has tdd\./);
  await confirmProfileImpact(doc, until);
  assert.equal(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Review')?.on, true);
  await waitForDom(doc, 'Home shows clash after confirm', () => doc.querySelector('[data-need="clash"]'));

  // Confirm Work once, then use Use only Work (exclusive) and verify Undo restoring clashing Daily + Review previews.
  profileSwitch(doc, 'Work').click();
  await confirmProfileImpact(doc, until);
  profileSwitch(doc, 'Work').click();
  await until('Work turns off quietly', () => doc.querySelector('#app[aria-busy=false]') && requests['packdeck.snapshot']().profiles.find(p => p.name === 'Work')?.on === false);

  await openProfile(doc, 'Work');
  await chooseMenu(doc, 'More for this profile', 'Use only this profile');
  await until('Use only Work completes quietly', () => doc.querySelector('#app[aria-busy=false]') && requests['packdeck.snapshot']().profiles.find(p => p.name === 'Work')?.on === true && !doc.querySelector('[role="dialog"]'));
  assert.equal(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Daily')?.on, false);
  assert.equal(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Review')?.on, false);

  const beforeUndo = readState();
  await waitForDom(doc, 'Undo button appears', () => doc.querySelector('[data-focus-key="undo"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="undo"]')!.click();
  await until('Undo restoring clashing Daily + Review opens preview', () => confirmButton(doc)?.disabled === false);
  assert.match(doc.querySelector('[role="dialog"]')?.textContent ?? '', /tdd\./);
  assert.deepEqual(readState(), beforeUndo, 'Undo clash preview writes nothing before confirm');
  button('Cancel').click();
  await until('Undo dialog closes', () => !doc.querySelector('[role="dialog"]'));

  // Exclusive switch onto confirmed Review while Daily is on stays quiet, and Undo swapping back to Daily alone stays quiet.
  await openProfile(doc, 'Daily');
  await chooseMenu(doc, 'More for this profile', 'Use only this profile');
  await until('Use only Daily finishes quietly', () => doc.querySelector('#app[aria-busy=false]') && requests['packdeck.snapshot']().profiles.find(p => p.name === 'Daily')?.on === true && !doc.querySelector('[role="dialog"]'));
  await openProfile(doc, 'Review');
  await chooseMenu(doc, 'More for this profile', 'Use only this profile');
  await until('Use only Review finishes quietly', () => doc.querySelector('#app[aria-busy=false]') && requests['packdeck.snapshot']().profiles.find(p => p.name === 'Review')?.on === true && !doc.querySelector('[role="dialog"]'));
  await waitForDom(doc, 'Undo button for exclusive Review', () => doc.querySelector('[data-focus-key="undo"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="undo"]')!.click();
  await until('Undo back to Daily alone finishes quietly', () => doc.querySelector('#app[aria-busy=false]') && requests['packdeck.snapshot']().profiles.find(p => p.name === 'Daily')?.on === true && !doc.querySelector('[role="dialog"]'));
});

// Intent: when an agent's own folder closes between opening the switch preview and pressing Turn on, the refusal shown
// inside the dialog must say Packdeck could not open that folder and never say the skills in it are gone or unreadable.
test('a switch preview refused when an agent folder closes names the closed folder instead of calling its skills gone', { skip: readsEverything || passesThrough }, async t => {
  const { requests, doc, button, until, dir, refresh } = await setup(t, undefined, (scratch) => {
    const claudeSkills = path.join(scratch, 'claude', 'skills');
    fs.mkdirSync(path.join(claudeSkills, 'release-notes'), { recursive: true });
    fs.writeFileSync(path.join(claudeSkills, 'release-notes', 'SKILL.md'), '---\nname: release-notes\ndescription: Writes release notes\n---\n\nStart with the newest entry.\n');
    return {
      homes: {
        packdeck: path.join(scratch, 'packdeck'),
        claude: path.join(scratch, 'claude'),
        codex: path.join(scratch, 'codex'),
        gemini: path.join(scratch, 'gemini'),
        grok: path.join(scratch, 'grok'),
        skillRoots: [{ id: 'claude', path: claudeSkills, harnesses: ['claude'], configHarnesses: ['claude'] }],
      },
    };
  });
  requests['packdeck.scan']();
  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'installed:claude', skill: 'release-notes' });
  refresh();
  await until('Daily profile ready', () => doc.querySelector('[data-focus-key="profile-switch:Daily"]') && doc.querySelector('#app[aria-busy=false]'));

  const claude = path.join(dir, 'claude');
  const refusal = () => [...doc.querySelectorAll('[role="dialog"] [role="alert"]')].map(node => node.textContent ?? '').find(line => /differs from what was shown/.test(line));

  for (const rescan of [false, true]) {
    profileSwitch(doc, 'Daily').click();
    await until(`preview ready (scan=${rescan})`, () => confirmButton(doc)?.disabled === false);
    const reopen = denyRead(claude);
    try {
      if (rescan) requests['packdeck.scan']();
      confirmButton(doc)!.click();
      await until(`refusal shown (scan=${rescan})`, () => doc.querySelector('#app[aria-busy=false]') && Boolean(refusal()));
      const text = refusal()!;
      assert.ok(text.includes(`Packdeck could not open ${claude} (EACCES)`), `scan=${rescan}: ${text}`);
      assert.ok(!text.includes('is no longer in') && !text.includes('can no longer be read'), `scan=${rescan}: ${text}`);
      if (rescan) {
        await until('refreshed preview ready', () => confirmButton(doc)?.disabled === false);
        confirmButton(doc)!.click();
        await until('second press turns Daily on beside closed folder', () => doc.querySelector('#app[aria-busy=false]') && !doc.querySelector('[role="dialog"]'));
        assert.equal(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Daily')?.on, true);
      } else {
        button('Cancel').click();
        await until('dialog closes', () => !doc.querySelector('[role="dialog"]'));
      }
    } finally {
      reopen();
    }
    if (!rescan) {
      requests['packdeck.scan']();
      refresh();
      await until('panel refreshed with open folder', () => doc.querySelector('#app[aria-busy=false]'));
    }
  }
});
