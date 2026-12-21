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
