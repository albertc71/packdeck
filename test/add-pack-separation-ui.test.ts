import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { packFilesRoot } from '../src/paths.ts';
import { setup } from './panel-setup.ts';

// PACK-391: Add pack is separate from AI Studio and must not replace its selected thread.
test('reviewing a folder leaves the selected AI Studio thread intact', async t => {
  const { dir, doc, button, nav, type, until } = await setup(t);
  const folder = path.join(dir, 'extra-pack');
  fs.cpSync(path.join(dir, 'matt'), folder, { recursive: true });
  nav('studio');
  type(doc.querySelector<HTMLTextAreaElement>('form[aria-label="New thread"] textarea')!, 'A skill that writes release notes from the git log');
  button('Make request').click();
  await until('the original request opens', () => doc.querySelector('[aria-label="Request"]'));
  nav('profiles');
  button('Add link or folder').click();
  await until('Add pack opens', () => doc.querySelector('[role="dialog"] #input-source'));
  type(doc.querySelector<HTMLInputElement>('[role="dialog"] #input-source')!, folder);
  button('Stage for review').click();
  await until('the folder review opens', () => [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Save to library'));
  assert.match(doc.querySelector('[role="dialog"]')?.textContent ?? '', /extra-pack/i);
  const close = doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-slot="dialog-close"]');
  assert.ok(close, 'Add pack has a close button');
  assert.equal(close.textContent?.trim(), 'Close');
  close.click();
  await until('Add pack closes', () => !doc.querySelector('[role="dialog"]'));
  nav('studio');
  await until('the original request remains selected', () => doc.querySelector('[aria-label="Request"]'));
  assert.match(doc.querySelector('[aria-label="Request"]')?.textContent ?? '', /release notes/i);
});

// Adds a plugin folder through the dialog as a person would, and answers with its Saved card.
async function savePlugin({ dir, doc, button, until, stage }: Awaited<ReturnType<typeof setup>>, name: string, files: Record<string, string>) {
  const folder = path.join(dir, name);
  for (const [file, text] of Object.entries({ '.claude-plugin/plugin.json': JSON.stringify({ name, version: '1.0.0', description: 'Formats each file after an edit' }), ...files })) {
    fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    fs.writeFileSync(path.join(folder, file), text);
  }
  await stage(folder);
  await until('the review is ready', () => doc.querySelector('#app[aria-busy="false"]'));
  assert.equal(button('Save to library').disabled, false, 'Save can be pressed');
  button('Save to library').click();
  await until('the dialog says the pack is saved', () => doc.querySelector('[role="dialog"] [aria-label="Saved"]'));
  return doc.querySelector('[role="dialog"] [aria-label="Saved"]')!;
}

// The reported fault: this dialog kept Save off for a pack holding a hook and no skill, and drew no check to turn it on.
test('Add pack saves a pack that holds a hook and no skill', async t => {
  const view = await setup(t);
  const files = {
    'hooks/hooks.json': JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/format.mjs"' }] }] } }),
    'scripts/format.mjs': 'console.log("formatted");\n',
  };
  view.nav('skills');
  const card = await savePlugin(view, 'format-on-save', files);
  assert.match(card.textContent ?? '', /Create profile with this pack/);
  for (const [file, text] of Object.entries(files)) {
    assert.equal(fs.readFileSync(path.join(packFilesRoot(path.join(view.dir, 'packdeck'), 'format-on-save'), file), 'utf8'), text, file);
  }
});

// That fault's fix lets this dialog save a pack with no part at all, which the engine keeps out of every profile:
// offering it to one would fail and leave an empty profile behind.
test('Add pack offers no profile for a saved pack that only the library can hold', async t => {
  const view = await setup(t);
  view.nav('skills');
  for (const profiles of ['none', 'one']) {
    if (profiles === 'one') view.requests['packdeck.profile.create']({ name: 'Daily' });
    const card = await savePlugin(view, `manifest-with-${profiles}`, {});
    // The card names the pack before the window has read the library again; the note comes with that reading.
    await view.until('the card says where the pack can be used', () => /This pack is available in the library only\./.test(card.textContent ?? ''));
    assert.ok(!card.querySelector('form'), `with ${profiles === 'one' ? 'a profile' : 'no profile'}, none is offered`);
    view.doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-slot="dialog-close"]')!.click();
    await view.until('Add pack closes', () => !view.doc.querySelector('[role="dialog"]'));
  }
});
