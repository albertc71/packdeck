import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { packFilesRoot } from '../src/paths.ts';
import { setup } from './panel-setup.ts';

// PACK-391: Add pack is separate from AI Studio and must not replace its selected thread.
test('reviewing a folder leaves the selected Create draft and typed words intact', async t => {
  const { requests, dir, doc, button, nav, type, until, refresh } = await setup(t);
  const folder = path.join(dir, 'extra-pack');
  fs.cpSync(path.join(dir, 'matt'), folder, { recursive: true });

  // First stage and select an open Create draft, then verify Add pack leaves that selected thread open.
  const staged = requests['packdeck.draft.build']({ text: 'A skill that writes release notes from the git log', agents: [], kind: 'skill' });
  await refresh();
  nav('studio');
  await until('Drafts button appears', () => doc.querySelector('[data-testid="drafts-button"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until('draft menu item shows', () => [...doc.querySelectorAll('[role="menuitem"]')].find(node => node.textContent?.includes('release notes')));
  ([...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent?.includes('release notes'))!).click();
  await until('selected Create draft thread opens', () => doc.querySelector('[data-testid="create-thread"]')?.textContent?.includes('release notes'));

  nav('skills');
  button('Add link or folder').click();
  await until('Add pack opens', () => doc.querySelector('[role="dialog"] #input-source'));
  type(doc.querySelector<HTMLInputElement>('[role="dialog"] #input-source')!, folder);
  button('Stage for review').click();
  await until('the folder review opens', () => [...doc.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Save to Library'));
  assert.match(doc.querySelector('[role="dialog"]')?.textContent ?? '', /extra-pack/i);
  const close = doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-slot="dialog-close"]');
  assert.ok(close, 'Add pack has a close button');
  assert.equal(close.textContent?.trim(), 'Close');
  close.click();
  await until('Add pack closes', () => !doc.querySelector('[role="dialog"]'));

  nav('studio');
  await until('the selected Create draft stays open', () => doc.querySelector('[data-testid="create-thread"]')?.textContent?.includes('release notes'));
  assert.ok(requests['packdeck.draft.list']().some((d: { id: string }) => d.id === staged.id));

  // Return to Create start, type words, open Add pack again, and verify typed words also remain intact.
  doc.querySelector<HTMLButtonElement>('[data-focus-key="thread-back"]')!.click();
  await until('Create box opens', () => doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]'));
  type(doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!, 'A skill that summarizes pull requests');
  nav('skills');
  button('Add link or folder').click();
  await until('Add pack reopens', () => doc.querySelector('[role="dialog"]'));
  doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-slot="dialog-close"]')!.click();
  await until('Add pack closes again', () => !doc.querySelector('[role="dialog"]'));
  nav('studio');
  await until('the typed words remain intact in Create', () => doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')?.value.includes('summarizes pull requests'));
});

async function closeDialog({ doc, until }: Awaited<ReturnType<typeof setup>>) {
  doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-slot="dialog-close"]')!.click();
  await until('Add pack closes', () => !doc.querySelector('[role="dialog"]'));
}

async function savePlugin({ dir, doc, button, until, stage }: Awaited<ReturnType<typeof setup>>, name: string, files: Record<string, string>) {
  const folder = path.join(dir, name);
  for (const [file, text] of Object.entries({ '.claude-plugin/plugin.json': JSON.stringify({ name, version: '1.0.0', description: 'Formats each file after an edit' }), ...files })) {
    fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    fs.writeFileSync(path.join(folder, file), text);
  }
  await stage(folder);
  await until('the review is ready', () => doc.querySelector('#app[aria-busy="false"]'));
  assert.equal(button('Save to Library').disabled, false, 'Save can be pressed');
  button('Save to Library').click();
  await until('the dialog says the pack is saved', () => doc.querySelector('[role="dialog"] [aria-label="Saved"]'));
  return doc.querySelector('[role="dialog"] [aria-label="Saved"]')!;
}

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

// The engine keeps a pack with no part out of every profile, so offering it to one would fail and leave an empty profile
// behind.
test('Add pack offers no profile for a saved pack that only the library can hold', async t => {
  const view = await setup(t);
  view.nav('skills');
  for (const profiles of ['none', 'one']) {
    if (profiles === 'one') view.requests['packdeck.profile.create']({ name: 'Daily' });
    const card = await savePlugin(view, `manifest-with-${profiles}`, {});
    assert.match(card.textContent ?? '', /This pack is available in the library only\./);
    assert.ok(!card.querySelector('form'), `with ${profiles === 'one' ? 'a profile' : 'no profile'}, none is offered`);
    await closeDialog(view);
  }
});

// A link that stops downloading has only the draft list read again, so the Saved card can open beside a library read
// before the save.
test('Add pack offers no profile for such a pack while the library has not been read since the save', async t => {
  let stopDownload!: () => void, unread = false;
  const view = await setup(t, (name, result) => {
    if (name === 'packdeck.draft.confirm') unread = true;
    if (name === 'packdeck.snapshot' && unread) {
      stopDownload();
      throw new Error('the library could not be read');
    }
    return result;
  }, () => ({ network: {
    lookup: async () => [{ address: '140.82.112.3', family: 4 }],
    transport: (_url, _address, signal) => new Promise((_, reject) => {
      stopDownload = () => reject(new Error('the connection was closed'));
      signal?.addEventListener('abort', stopDownload, { once: true });
    }),
  } }));
  view.nav('skills');
  view.button('Add link or folder').click();
  await view.until('Add pack opens', () => view.doc.querySelector('[role="dialog"] #input-source'));
  view.type(view.doc.querySelector<HTMLInputElement>('[role="dialog"] #input-source')!, 'https://example.com/skills.zip');
  view.button('Stage for review').click();
  await view.until('the link is downloading', () => view.doc.querySelector('#app[aria-busy="false"]') && /Downloading and checking the files/.test(view.doc.querySelector('[role="dialog"]')?.textContent ?? ''));
  await closeDialog(view);
  const card = await savePlugin(view, 'manifest-beside-a-download', {});
  await view.until('the failed read is shown', () => view.doc.querySelector('#app[aria-busy="false"]') && view.doc.body.textContent?.includes('the library could not be read'));
  assert.match(card.textContent ?? '', /This pack is available in the library only\./);
  assert.ok(!card.querySelector('form'), 'no profile is offered');
});
