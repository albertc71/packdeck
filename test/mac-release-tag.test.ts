import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkMacReleaseTag } from '../desktop/scripts/release-mac-tag.mjs';

// Intent: a Mac release tag must name the desktop version its disk image carries. Every tag built from the
// prefixes, neighbouring version numbers and suffixes below is tried, against a release and a prerelease version.
test('the Mac release build takes a tag only when it is v and the desktop version', () => {
  for (const [numbers, prerelease] of [[[0, 2, 0], ''], [[1, 4, 0], '-alpha.2']] as const) {
    const version = numbers.join('.') + prerelease;
    for (const refType of ['tag', 'branch']) {
      for (const prefix of ['', 'v', 'V', 'vv', 'release/v']) {
        for (const major of [-1, 0, 1]) for (const minor of [-1, 0, 1]) for (const patch of [-1, 0, 1]) {
          for (const suffix of ['', '-alpha.2', '-alpha.3', '.0', '+1', ' ']) {
            const refName = prefix + [numbers[0] + major, numbers[1] + minor, numbers[2] + patch].join('.') + suffix;
            const run = () => checkMacReleaseTag({ refType, refName, version });
            const sameVersion = major === 0 && minor === 0 && patch === 0 && suffix === prerelease;
            if (refType === 'branch' || (prefix === 'v' && sameVersion)) assert.doesNotThrow(run, `${refType} ${refName}`);
            else assert.throws(run, `${refType} ${refName}`);
          }
        }
      }
    }
  }
});

// Intent: the workflow step stops the build on a tag that differs from desktop/package.json.
test('the tag check script reads the desktop version and fails the step on another tag', () => {
  const { version } = JSON.parse(readFileSync(new URL('../desktop/package.json', import.meta.url), 'utf8'));
  const script = fileURLToPath(new URL('../desktop/scripts/release-mac-tag.mjs', import.meta.url));
  const run = (refName: string) => spawnSync(process.execPath, [script], {
    env: { ...process.env, GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: refName }, encoding: 'utf8',
  });

  assert.equal(run(`v${version}`).status, 0);
  const other = run(`v${version}-other`);
  assert.notEqual(other.status, 0);
  assert.ok(other.stderr.includes(`Tag v${version}-other does not match desktop version ${version}`), other.stderr);
});
