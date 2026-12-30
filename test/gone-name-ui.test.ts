// Intent: "When a profile holds an installed skill folder whole and one of its skills goes missing, that skill's name stays
// taken until it is removed from the profile", which the app has to show, since the profile has no row for a skill that is gone.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { denyRead, readsEverything } from './deny-read.ts';
import { openProfile, setup } from './panel-setup.ts';

test("A profile's page names a skill gone from a folder held whole, and removing it there lets its name go", async t => {
  const { dir, service, doc, refresh, until } = await setup(t, undefined, dir => {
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
  await refresh();
  await until('the refresh finishes', idle);
  await openProfile(doc, 'Daily');
  const remove = () => doc.querySelector<HTMLButtonElement>('button[aria-label="Remove release-notes from Daily"]');
  await until('the gone name is listed', remove);
  assert.match(doc.querySelector('#content')!.textContent!, /release-notes\s*Gone from Claude Code, name still taken/);
  remove()!.click();
  await until('the row goes', () => idle() && !remove());
  assert.doesNotMatch(doc.querySelector('#content')!.textContent!, /name still taken/);
  assert.deepEqual(service.status().goneNames, []);
  assert.deepEqual(service.status().profiles[0].members.map(member => member.packId), ['installed:claude']);
});

// Intent: "While an installed skills folder that a profile holds whole cannot be opened, Packdeck says it could not open
// the folder instead of calling its skills gone, and does not let the profile give up their names until the folder opens."
test("A profile's page says Packdeck could not open a closed whole folder instead of calling its skills gone, and recovers when it opens", {
  skip: readsEverything || (process.platform === "win32" && "Windows lets a path pass through a folder it may not list"),
}, async t => {
  const { dir, service, doc, button, nav, tick, until } = await setup(t, undefined, dir => {
    const claude = path.join(dir, 'claude', 'skills');
    for (const name of ['code-review', 'sql-tuning']) {
      fs.mkdirSync(path.join(claude, name), { recursive: true });
      fs.writeFileSync(path.join(claude, name, 'SKILL.md'), `---\nname: ${name}\ndescription: The team's ${name} steps\n---\n\nRead the project's instructions first.\n`);
    }
    return { homes: {
      packdeck: path.join(dir, 'packdeck'), claude: path.join(dir, 'claude'), codex: path.join(dir, 'codex'),
      gemini: path.join(dir, 'gemini'), grok: path.join(dir, 'grok'),
      skillRoots: [{ id: 'claude', path: claude, harnesses: ['claude'], configHarnesses: ['claude'] }],
    } };
  });
  const claudeHome = path.join(dir, 'claude');
  const codeReviewDir = path.join(claudeHome, 'skills', 'code-review');
  service.scan();
  service.createProfile('Daily');
  service.addToProfile('Daily', 'installed:claude');

  const idle = () => doc.querySelector('#app[aria-busy=false]');
  const refreshAndOpenDaily = async () => {
    nav('skills');
    await until('Refresh is shown in the Library', () => [...doc.querySelectorAll('button')].some(node => node.textContent?.trim() === 'Refresh'));
    button('Refresh').click();
    await tick();
    await until('the refresh finishes', idle);
    await openProfile(doc, 'Daily');
  };

  // 1. Closing ~/.claude itself: Daily's page names ~/.claude with "Can't open folder", not "Gone" or "Whole pack".
  const reopenHome = denyRead(claudeHome);
  try {
    await refreshAndOpenDaily();
    await until('the unopened folder row is shown', () => doc.querySelector('#content')?.textContent?.includes("Can't open folder"));
    const content = doc.querySelector('#content')!.textContent!;
    assert.ok(content.includes(`Packdeck could not open ${claudeHome} (permission denied, EACCES). Its skills' names stay taken until the folder opens.`), content);
    assert.doesNotMatch(content, /Gone from Claude Code, name still taken/);
    assert.doesNotMatch(content, /Whole pack\. It has nothing a profile can turn on\./);
    assert.equal(doc.querySelector('button[aria-label="Remove code-review from Daily"]'), null);
    assert.deepEqual(service.status().goneNames, []);
    assert.deepEqual(service.status().unopenedWholeFolders, [{ profile: 'Daily', packId: 'installed:claude', path: claudeHome, code: 'EACCES' }]);
  } finally {
    reopenHome();
  }

  // 2. Closing a subfolder (~/.claude/skills/code-review): sql-tuning stays listed, code-review is not called gone,
  //    and the profile page names the closed subfolder.
  const reopenSub = denyRead(codeReviewDir);
  try {
    await refreshAndOpenDaily();
    await until('the unopened subfolder row is shown', () => doc.querySelector('#content')?.textContent?.includes(codeReviewDir));
    const content = doc.querySelector('#content')!.textContent!;
    assert.match(content, /sql-tuning/);
    assert.match(content, /Can't open folder/);
    assert.doesNotMatch(content, /Gone from Claude Code, name still taken/);
    assert.equal(doc.querySelector('button[aria-label="Remove code-review from Daily"]'), null);
    assert.deepEqual(service.status().goneNames, []);
  } finally {
    reopenSub();
  }

  // 3. Reopening restores both skills normally with no unopened-folder badge.
  await refreshAndOpenDaily();
  await until('code-review returns on Daily', () => doc.querySelector('#content')?.textContent?.includes('code-review') && !doc.querySelector('#content')?.textContent?.includes("Can't open folder"));
  assert.deepEqual(service.status().goneNames, []);
  assert.deepEqual(service.status().unopenedWholeFolders, []);
});
