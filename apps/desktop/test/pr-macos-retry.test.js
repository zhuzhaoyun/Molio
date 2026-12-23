import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retryMac } from '../../../scripts/retry-pr-macos.mjs';

// Shape of #496: GitHub reported a failed run, but the job was cancelled
// without allocating a runner. Exercise the API sequence without credentials.
function fixture() {
  const repo = 'owner/Molio';
  const run = {
    id: 42, run_attempt: 1, status: 'completed', conclusion: 'failure',
    event: 'pull_request', path: '.github/workflows/pr-check.yml',
    head_repository: { full_name: repo }, head_sha: 'abc', pull_requests: [{ number: 496 }],
  };
  const mac = {
    id: 17, name: 'build-and-test (macos-latest)', conclusion: 'cancelled',
    runner_id: 0, runner_name: '', steps: [],
  };
  const data = {
    run, mac, other: { name: 'e2e-affected', conclusion: 'success' },
    pr: { state: 'open', head: { sha: 'abc' }, base: { ref: 'main' } },
    annotations: [{ annotation_level: 'failure', message: 'The job was not acquired by Runner of type hosted even after multiple attempts' }],
    latest: { ...run },
    posts: [],
  };
  data.execute = () => retryMac(run, repo, (method, path) => {
    if (method === 'POST') {
      data.posts.push(path);
      data.latest.status = 'queued';
      data.latest.run_attempt++;
      return;
    }
    assert.equal(method, 'GET');
    switch (path) {
      case 'actions/runs/42/attempts/' + run.run_attempt + '/jobs': return { jobs: [mac, data.other] };
      case 'check-runs/17/annotations': return data.annotations;
      case 'pulls/496': return data.pr;
      case 'actions/runs/42': return data.latest;
      default: assert.fail('unexpected request ' + path);
    }
  });
  return data;
}

test('only reruns the stranded macOS job, ignores duplicate completion and stops after two retries', () => {
  const f = fixture();
  for (let attempt = 1; attempt <= 3; attempt++) {
    f.run.run_attempt = attempt;
    f.latest = { ...f.run };
    f.execute();
    f.execute();
    assert.equal(f.posts.length, Math.min(attempt, 2));
  }
  assert.deepEqual(f.posts, ['actions/jobs/17/rerun', 'actions/jobs/17/rerun']);
});

for (const [reason, change] of Object.entries({
  'a real test failure': f => { f.mac.conclusion = 'failure'; },
  'a runner was assigned': f => { f.mac.runner_id = 99; },
  'a step started': f => { f.mac.steps.push({ name: 'Checkout' }); },
  'a manual cancellation': f => { f.run.conclusion = 'cancelled'; },
  'missing capacity evidence': f => { f.annotations = []; },
  'an unrelated failure annotation': f => { f.annotations[0].message = 'The operation was canceled.'; },
  'Windows instead of macOS': f => { f.mac.name = 'build-and-test (windows-latest)'; },
  'another test failed': f => { f.other.conclusion = 'failure'; },
  'a fork': f => { f.run.head_repository.full_name = 'fork/Molio'; },
  'another workflow with the same name': f => { f.run.path = '.github/workflows/other.yml'; },
  'a non-PR event': f => { f.run.event = 'push'; },
  'an unlinked PR': f => { f.run.pull_requests = []; },
  'a closed PR': f => { f.pr.state = 'closed'; },
  'a newer commit': f => { f.pr.head.sha = 'def'; },
  'a newer attempt': f => { f.latest.run_attempt++; },
})) {
  test('no automatic retry for ' + reason, () => {
    const f = fixture();
    change(f);
    f.execute();
    assert.deepEqual(f.posts, []);
  });
}
