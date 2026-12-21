import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// A manual run from a branch has no release tag to agree with. Every other ref is held to the version.
export function checkMacReleaseTag({ refType, refName, version }) {
  if (refType !== 'branch' && refName !== `v${version}`) {
    throw new Error(`Tag ${refName} does not match desktop version ${version}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  checkMacReleaseTag({ refType: process.env.GITHUB_REF_TYPE, refName: process.env.GITHUB_REF_NAME, version });
}
