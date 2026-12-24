// Intent: "When a profile holds an installed skill folder whole and one of its skills goes missing, that skill's name stays
// taken until it is removed from the profile", which the app has to show, since the profile has no row for a skill that is gone.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setup } from './panel-setup.ts';

test('Profiles names a skill gone from a folder held whole under that folder, and removing it there lets its name go', async t => {
  const { dir, service, doc, button, nav, row, tick, until } = await setup(t, undefined, dir => {
    const claude = path.join(dir, 'claude', 'skills');
    for (const name of ['release-notes', 'sql-tuning']) {
      fs.mkdirSync(path.join(claude, name), { recursive: true });
      fs.writeFileSync(path.join(claude, name, 'SKILL.md'), `---\nname: ${name}\ndescription: The team's ${name} steps\n---\n\nRead the project's instructions first.\n`);
    }
    return { homes: {
      packdeck: path.join(dir, 'packdeck'), claude: path.join(dir, 'claude'), codex: path.join(dir, 'codex'),
      gemini: path.join(dir, 'gemini'), grok: path.join(dir, 'grok'),
      skillRoots: [{ id: 'claude', path: claude, harnesses: ['claude'], configHarnesses: ['claude'] }],
    } };
  });
  service.scan();
  service.createProfile('Daily');
  service.addToProfile('Daily', 'installed:claude');
  fs.rmSync(path.join(dir, 'claude', 'skills', 'release-notes'), { recursive: true });
  service.scan();

  const idle = () => doc.querySelector('#app[aria-busy=false]');
  button('Refresh').click();
  await tick();
  await until('the refresh finishes', idle);
  nav('profiles');
  await until('the profile is listed', () => [...doc.querySelectorAll('.list .row-main b')].some(node => node.textContent === 'Daily'));
  row('Daily').click();
  const remove = () => doc.querySelector<HTMLButtonElement>('button[aria-label="Remove release-notes from Daily"]');
  await until('the gone name is listed', remove);
  assert.match(doc.querySelector('#content')!.textContent!, /Gone from this folder, name still taken:release-notes/);
  remove()!.click();
  await until('the row goes', () => idle() && !remove());
  assert.doesNotMatch(doc.querySelector('#content')!.textContent!, /name still taken/);
  assert.deepEqual(service.status().goneNames, []);
  assert.deepEqual(service.status().profiles[0].members.map(member => member.packId), ['installed:claude']);
});
