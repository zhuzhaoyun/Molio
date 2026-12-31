// Called independently by the trusted installation on the Mac and by Actions.
// No GitHub payload is a shell command, file path, or a list of tests to run.
import assert from 'node:assert/strict';
import { retryRead } from './api.mjs';
import { currentRelease } from './release.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const mac = 'build-and-test (macos-latest)';
const validId = n => Number.isSafeInteger(n) && n > 0;
const sha = s => typeof s === 'string' && /^[0-9a-f]{40}$/.test(s);

export function availableRun(run, repo, userId) {
  return validId(run.id) && run.event === 'pull_request' &&
    run.path === '.github/workflows/pr-check.yml' && run.status === 'in_progress' &&
    run.run_attempt === 3 && run.triggering_actor?.id === 41898282 && // github-actions[bot]
    run.repository?.full_name === repo && run.head_repository?.full_name === repo &&
    validId(run.actor?.id) && String(run.actor.id) === userId &&
    run.pull_requests?.length === 1 && validId(run.pull_requests[0].number) && sha(run.head_sha);
}

function current(api, ticket) {
  if (ticket.kind === 'release') return currentRelease(api, ticket);
  const { repo, userId, runId, head, merge, number, base } = ticket;
  const run = api('actions/runs/' + runId);
  assert(availableRun(run, repo, userId) && run.id === runId && run.head_sha === head);
  assert(run.pull_requests[0].number === number && run.pull_requests[0].base.sha === base);
  const pr = api('pulls/' + number);
  assert(pr.state === 'open' && pr.base.ref === 'main' && pr.base.sha === base &&
    pr.head.sha === head && pr.merge_commit_sha === merge &&
    pr.head.repo.full_name === repo && pr.base.repo.full_name === repo && pr.user.id === run.actor.id,
    'The PR or its merge commit changed');
  const here = api('actions/runs/' + runId + '/jobs').jobs.filter(j => j.name === mac);
  assert(here.length === 1 && here[0].run_attempt === 3 && here[0].status === 'in_progress' &&
    here[0].labels.includes('ubuntu-24.04'), 'No active verifier');
  const step = here[0].steps.find(s => s.name === 'Verify isolated macOS result');
  // The Actions API may lag behind the step that is currently executing.
  if (!step || step.status === 'queued') throw Error('Waiting for verifier step');
  assert.equal(step.status, 'in_progress', 'Verifier already ended');
}

// Both previous attempts must have stopped before the very first step.
// A manually retried failed test must never become eligible on attempt three.
export function backupRequest(api, repo, userId, runId) {
  assert(validId(runId));
  const path = 'actions/runs/' + runId;
  const run = api(path);
  assert(availableRun(run, repo, userId) && run.id === runId, 'Ineligible run');
  const { number, base: { sha: base } } = run.pull_requests[0];
  const { merge_commit_sha: merge } = api('pulls/' + number);
  assert(sha(base) && sha(merge));
  const head = run.head_sha;
  const ticket = { repo, runId, number, userId, base, merge, head,
    context: 'molio/mac-vm/' + runId + '/3/' + merge };
  current(api, ticket);
  for (const n of [1, 2]) {
    const { jobs } = api(path + '/attempts/' + n + '/jobs');
    const failed = jobs.find(j => j.name === mac);
    assert(failed && validId(failed.id) && failed.run_attempt === n && failed.head_sha === head &&
      failed.labels.includes('macos-15') && failed.status === 'completed' &&
      failed.conclusion === 'cancelled' && !failed.runner_id && !failed.runner_name &&
      failed.steps?.length === 0 &&
      jobs.every(j => j === failed || ['success', 'skipped'].includes(j.conclusion)),
      'Previous attempt was not an isolated capacity failure');
    const notes = api('check-runs/' + failed.id + '/annotations');
    assert(notes.some(a => a.annotation_level === 'failure' &&
      a.message.includes('The job was not acquired by Runner of type hosted')), 'No capacity evidence');
  }
  assert.deepEqual(api('commits/' + merge).parents.map(p => p.sha), [base, head]);
  return ticket;
}

function receipt(api, t) {
  // The creator comes from GitHub, never from a PR artifact or the VM.
  return api('commits/' + t.head + '/statuses?per_page=100')
    .find(s => s.context === t.context && String(s.creator?.id) === t.userId);
}

export async function runBackup(api, t, execute) {
  if (receipt(api, t)) return;
  const publish = state => api('statuses/' + t.head, {
    state, context: t.context, description: t.kind === 'release'
      ? 'Isolated macOS 15 arm64 release smoke' : 'Isolated macOS 15 arm64 build and tests',
    target_url: 'https://github.com/' + t.repo + '/actions/runs/' + t.runId + '/attempts/3',
  });
  await retryRead(() => current(api, t));
  publish('pending');
  try {
    await execute(t.merge);
    await retryRead(() => current(api, t));
  } catch (e) {
    publish('failure');
    throw e;
  }
  publish('success');
}

// A missing/offline machine is not a pass. Stop waiting early if nobody claimed it.
export async function verifyBackup(api, t, expected, wait = delay) {
  assert(t.merge === expected.merge && t.head === expected.head, 'Unexpected merge commit');
  for (let i = 0; i < 120; i++) {
    const status = await retryRead(() => receipt(api, t), 3, wait);
    if (status?.state === 'success') {
      await retryRead(() => current(api, t), 3, wait);
      return;
    }
    if (status && status.state !== 'pending') throw Error('VM result: ' + status.state);
    if (!status && i >= 16) throw Error('Backup Mac offline. Re-run manually on hosted macOS.');
    await wait(15000);
  }
  throw Error('No completed macOS check within the time limit');
}
