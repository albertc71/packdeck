import { pathToFileURL } from 'node:url';

export function checkReleaseGate({ event, ref, protectedRef, attempt, environment, reviews, preflight = false }) {
  // Review history is keyed by run, not attempt, so a rerun could reuse an older approval.
  if (!['push', 'workflow_dispatch'].includes(event) || !/^refs\/tags\/v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(ref ?? '') || protectedRef !== 'true' || attempt !== '1') {
    throw new Error('A protected version tag is required');
  }
  if (environment?.name !== 'release' || environment.can_admins_bypass !== false || !Array.isArray(environment.protection_rules)) {
    throw new Error('The release environment is unavailable');
  }
  const reviewerRule = environment.protection_rules.find(rule => rule.type === 'required_reviewers');
  if (!Array.isArray(reviewerRule?.reviewers) || reviewerRule.reviewers.length === 0) {
    throw new Error('The release environment has no required reviewers');
  }
  if (!preflight && (!Array.isArray(reviews) || !reviews.some(review => review.state === 'approved' && review.environments?.some(item => item.name === 'release')))) {
    throw new Error('This run has no release environment approval');
  }
}

async function readApi(path) {
  const response = await fetch(`${process.env.GITHUB_API_URL}${path}`, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, 'X-GitHub-Api-Version': '2022-11-28' },
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`GitHub protection read failed (${response.status})`);
  return response.json();
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY;
  const run = process.env.GITHUB_RUN_ID;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? '') || !/^\d+$/.test(run ?? '') || !process.env.GITHUB_TOKEN) {
    throw new Error('Missing GitHub run identity');
  }
  const preflight = process.argv[2] === '--preflight';
  if (process.argv.length > 3 || (process.argv[2] && !preflight)) throw new Error('Unknown release gate mode');
  const environment = await readApi(`/repos/${repository}/environments/release`);
  const reviews = preflight ? [] : await readApi(`/repos/${repository}/actions/runs/${run}/approvals`);
  checkReleaseGate({ event: process.env.GITHUB_EVENT_NAME, ref: process.env.GITHUB_REF, protectedRef: process.env.RELEASE_REF_PROTECTED, attempt: process.env.GITHUB_RUN_ATTEMPT, environment, reviews, preflight });
  console.log(preflight ? 'Protected release environment confirmed' : 'Protected release environment approval confirmed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
