import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setup } from './panel-setup.ts';

// PACK-391: the first profile switch shows its impact before changing files and leaves a History receipt.
test('profile switch previews before applying and records the change', async t => {
  const { requests, doc, button, tick, until, dir } = await setup(t);
  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'tdd' });
  button('Refresh').click();
  await until('profile is ready', () => doc.querySelector('[aria-label="Switch Daily"]') && doc.querySelector('#app[aria-busy=false]'));
  const before = fs.readFileSync(path.join(dir, 'packdeck', 'profiles.json'), 'utf8');
  const settings = fs.readFileSync(path.join(dir, 'claude', 'settings.json'), 'utf8');
  button('Switch Daily').click();
  await until('impact is checked', () => [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Confirm switch' && !b.disabled));
  assert.match(doc.querySelector('[role="dialog"]')?.textContent ?? '', /1 skill/);
  assert.equal(fs.readFileSync(path.join(dir, 'packdeck', 'profiles.json'), 'utf8'), before);
  assert.equal(fs.readFileSync(path.join(dir, 'claude', 'settings.json'), 'utf8'), settings);
  button('Confirm switch').click();
  await until('switch finishes', () => doc.querySelector('#app[aria-busy=false]') && !doc.querySelector('[role="dialog"]'));
  assert.equal(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Daily')?.on, true);
  assert.match(requests['packdeck.plugins.history']().sets[0]?.summary.join(' ') ?? '', /Switch profile:Daily on/);
  await tick();
});

// PACK-550: a switch refused after Confirm switch says why in the open dialog, not only on the page behind it.
test('a refused profile switch says why in its own dialog until the next press', async t => {
  let held: Promise<void> | undefined;
  let release = () => {};
  // Registered before setup's own cleanup, which waits for every answer still held.
  t.after(() => release());
  const { requests, doc, button, tick, until } = await setup(t, (name, result) => name === 'packdeck.plugins.apply' && held ? held.then(() => result) : result);
  requests['packdeck.profile.create']({ name: 'Daily' });
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'tdd' });
  button('Refresh').click();
  await until('profile is ready', () => doc.querySelector('[aria-label="Switch Daily"]') && doc.querySelector('#app[aria-busy=false]'));
  const reason = () => doc.querySelector('[role="dialog"] [role="alert"]')?.textContent;
  const checked = () => until('impact is checked', () => [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Confirm switch' && !b.disabled));
  const refuse = async () => {
    button('Confirm switch').click();
    await until('the press is answered', () => doc.querySelector('#app[aria-busy=false]') && doc.querySelector('#messages .error'));
    assert.match(reason() ?? '', /differs from what was shown, so nothing changed/);
    assert.equal(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Daily')?.on, false);
  };

  button('Switch Daily').click();
  await checked();
  requests['packdeck.profile.add']({ name: 'Daily', pack: 'matt', skill: 'grill-with-docs' });
  await refuse();

  button('Cancel').click();
  button('Switch Daily').click();
  await checked();
  assert.ok(doc.querySelector('#messages .error'), 'the page still shows the earlier refusal');
  assert.equal(reason(), undefined, 'a new preview opens without the earlier refusal');

  requests['packdeck.profile.remove']({ name: 'Daily', pack: 'matt', skill: 'grill-with-docs' });
  await refuse();
  await checked();
  held = new Promise(resolve => { release = resolve; });
  button('Confirm switch').click();
  await tick();
  assert.ok(doc.querySelector('#app[aria-busy=true]') && doc.querySelector('[role="dialog"]'), 'the next press is still running in the open dialog');
  assert.equal(reason(), undefined, 'the next press clears the reason');
  release();
  await until('the next press switches', () => doc.querySelector('#app[aria-busy=false]') && !doc.querySelector('[role="dialog"]'));
  assert.equal(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Daily')?.on, true);
});
