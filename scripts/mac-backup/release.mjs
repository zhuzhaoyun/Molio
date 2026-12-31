// The trusted retry workflow, verifier and installed worker independently
// check the same GitHub evidence. Never accept a requested SHA or job ID.
import assert from 'node:assert/strict';
import { repo } from './api.mjs';

const mac = 'Smoke test (macOS arm64)';
const validId = n => Number.isSafeInteger(n) && n > 0;
const bot = 41898282; // github-actions[bot]

export function latestRelease(api) {
  return api('actions/workflows/release.yml/runs?per_page=1').workflow_runs[0];
}

function eligible(run, userId, attempt) {
  return validId(run?.id) && run.path === '.github/workflows/release.yml' &&
    run.repository?.full_name === repo && run.head_repository?.full_name === repo &&
    validId(run.actor?.id) && String(run.actor.id) === userId &&
    run.run_attempt === attempt && run.triggering_actor?.id === (attempt === 1 ? run.actor.id : bot) &&
    /^[a-f0-9]{40}$/.test(run.head_sha) &&
    ((run.event === 'workflow_dispatch' && run.head_branch === 'main') ||
     (run.event === 'push' && /^v\d+\.\d+\.\d+(?:-[a-z]+(?:\.\d+)?)?$/.test(run.head_branch)));
}

export function availableRelease(run, userId) {
  return eligible(run, userId, 3) && run.status === 'in_progress';
}

function currentSource(api, run) {
  const latest = latestRelease(api);
  if (latest?.id !== run.id || latest.run_attempt !== run.run_attempt ||
      latest.status !== run.status || latest.head_sha !== run.head_sha) return false;
  if (run.event === 'workflow_dispatch') return api('git/ref/heads/main').object.sha === run.head_sha;
  // Peel an annotated tag to its commit, just like release-version.mjs.
  const tag = api('git/ref/tags/' + run.head_branch).object;
  const target = tag.type === 'tag' ? api('git/tags/' + tag.sha).object : tag;
  return target.type === 'commit' && target.sha === run.head_sha;
}

function unassigned(api, run, n) {
  const { jobs } = api('actions/runs/' + run.id + '/attempts/' + n + '/jobs');
  const failed = jobs.find(j => j.name === mac);
  const validated = jobs.find(j => j.name === 'validate-release');
  const windows = jobs.find(j => j.name === 'Smoke test (Windows x64)');
  if (!validId(failed?.id) || failed.run_attempt !== n || failed.head_sha !== run.head_sha ||
      failed.status !== 'completed' || failed.conclusion !== 'cancelled' ||
      !failed.labels.includes('macos-15') || failed.runner_id || failed.runner_name ||
      failed.steps?.length !== 0 || validated?.conclusion !== 'success' || windows?.conclusion !== 'success' ||
      jobs.some(j => j !== failed && j !== validated && j !== windows && j.conclusion !== 'skipped')) return;
  // The first preflight authenticates the actual source and excludes legacy
  // releases, disabled machines and dispatches with a source override.
  if (n === 1 && !validated.steps.some(s =>
    s.name === 'Enable isolated Mac smoke retries' && s.conclusion === 'success')) return;
  const notes = api('check-runs/' + failed.id + '/annotations');
  if (notes.some(a => a.annotation_level === 'failure' &&
    a.message.includes('The job was not acquired by Runner of type hosted'))) return failed.id;
}

export function retryRelease(api, event, userId) {
  const n = event.run_attempt;
  if (!validId(event.id) || ![1, 2].includes(n) || event.conclusion !== 'failure' ||
      event.path !== '.github/workflows/release.yml' || event.head_repository?.full_name !== repo)
    return 'Not an eligible release retry.';
  // Use the live run for account, triggering actor and source checks.
  const run = api('actions/runs/' + event.id);
  if (!eligible(run, userId, n) || run.id !== event.id || run.head_sha !== event.head_sha ||
      run.status !== 'completed' || run.conclusion !== 'failure') return 'Run already retried or ineligible.';
  let job;
  for (let i = 1; i <= n; i++) {
    job = unassigned(api, run, i);
    if (!job) return 'Not an isolated Mac runner acquisition failure.';
  }
  if (!currentSource(api, run)) return 'Run or source superseded.';
  api('actions/jobs/' + job + '/rerun', {});
  return 'Requested Mac smoke retry ' + n + '/2 for job ' + job;
}

export function currentRelease(api, ticket) {
  const path = 'actions/runs/' + ticket.runId;
  const run = api(path);
  assert(availableRelease(run, ticket.userId) && run.id === ticket.runId &&
    run.head_sha === ticket.head && currentSource(api, run), 'Stale release or changed source');
  const jobs = api(path + '/jobs').jobs.filter(j => j.name === mac);
  const job = jobs[0];
  assert(jobs.length === 1 && job.run_attempt === 3 && job.head_sha === ticket.head &&
    job.status === 'in_progress' && job.labels.includes('ubuntu-24.04'), 'No active release verifier');
  const step = job.steps.find(s => s.name === 'Verify isolated macOS smoke');
  if (!step || step.status === 'queued') throw Error('Waiting for release verifier');
  assert.equal(step.status, 'in_progress', 'Release verifier already ended');
}

export function releaseRequest(api, userId, runId) {
  assert(validId(runId));
  const second = api('actions/runs/' + runId + '/attempts/2');
  assert(eligible(second, userId, 2) && second.id === runId && second.conclusion === 'failure',
    'Second attempt was not an automatic failure');
  const head = second.head_sha;
  const ticket = { kind: 'release', repo, userId, runId, head, merge: head,
    context: 'molio/release-mac-smoke/' + runId + '/3/' + head };
  currentRelease(api, ticket);
  assert(unassigned(api, second, 1) && unassigned(api, second, 2), 'Missing Mac capacity evidence');
  return ticket;
}
