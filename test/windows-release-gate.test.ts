import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkReleaseGate } from '../desktop/scripts/release-windows-gate.mjs';

// PACK-391 requires an approved, protected release environment and excludes pull requests.
test('the Windows release gate requires every protected-tag and review condition', () => {
  const events = ['push', 'workflow_dispatch', 'pull_request'];
  const refs = ['refs/tags/v0.2.0', 'refs/heads/main'];
  const protections = ['true', 'false'];
  const attempts = ['1', '2'];
  const environments = [
    { name: 'release', can_admins_bypass: false, protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: { id: 123, login: 'maintainer' } }] }] },
    { name: 'release', can_admins_bypass: true, protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: { id: 123, login: 'maintainer' } }] }] },
    { name: 'release', can_admins_bypass: false, protection_rules: [] },
    { name: 'other', can_admins_bypass: false, protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: { id: 123, login: 'maintainer' } }] }] },
  ];
  const reviews = [
    [{ state: 'approved', environments: [{ name: 'release' }], user: { login: 'maintainer' } }],
    [{ state: 'rejected', environments: [{ name: 'release' }], user: { login: 'maintainer' } }],
    [],
  ];
  for (const event of events) for (const ref of refs) for (const protectedRef of protections) for (const attempt of attempts) for (const environment of environments) for (const approval of reviews) for (const preflight of [false, true]) {
    const run = () => checkReleaseGate({ event, ref, protectedRef, attempt, environment, reviews: approval, preflight });
    if (event !== 'pull_request' && ref === refs[0] && protectedRef === 'true' && attempt === '1' && environment === environments[0] && (preflight || approval === reviews[0])) assert.doesNotThrow(run);
    else assert.throws(run);
  }
});

// Bounded check for Confirm-SignedPortableZip alone; deliverable retention belongs to verify-windows-release.ps1.
test('Confirm-SignedPortableZip rejects missing, changed or signature-rejected Packdeck binaries and a missing or changed Node.js, and ignores unlisted DLLs', t => {
  if (process.platform !== 'win32') return t.skip('only Windows runs the release ZIP verifier');
  const powershell = path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const fixture = fileURLToPath(new URL('./fixtures/windows-release/portable-archive.ps1', import.meta.url));
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fixture],
    { encoding: 'utf8', timeout: 120_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout.trim(), '15 byte-matching cases, 2 signature rejections and 2 Node.js rejections passed');
});
