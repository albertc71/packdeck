import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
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
