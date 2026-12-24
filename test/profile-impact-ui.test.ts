import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setup, profileSwitch, confirmButton, type Answer } from './panel-setup.ts';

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
