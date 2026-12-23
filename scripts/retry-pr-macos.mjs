import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Only GitHub's runner acquisition failure qualifies. A cancelled job by
// itself also covers user cancellation, timeouts and superseded commits.
export function retryMac(run, repo, api) {
  if (run.event !== 'pull_request' || run.path !== '.github/workflows/pr-check.yml' ||
      run.conclusion !== 'failure' || run.head_repository?.full_name !== repo ||
      run.pull_requests?.length !== 1) return 'Not a failed same-repository PR check.';
  if (![1, 2].includes(run.run_attempt)) return 'No more automatic retries.';

  const runPath = 'actions/runs/' + run.id;
  const { jobs } = api('GET', runPath + '/attempts/' + run.run_attempt + '/jobs');
  const mac = jobs.find(job => job.name === 'build-and-test (macos-latest)');
  if (mac?.conclusion !== 'cancelled' || mac.runner_id || mac.runner_name || mac.steps?.length !== 0) {
    return 'No unassigned macOS job.';
  }
  if (jobs.some(job => job !== mac && !['success', 'skipped'].includes(job.conclusion))) {
    return 'Other jobs need attention.';
  }

  const annotations = api('GET', 'check-runs/' + mac.id + '/annotations');
  if (!annotations.some(a => a.annotation_level === 'failure' &&
      a.message.includes('The job was not acquired by Runner of type hosted'))) {
    return 'No runner acquisition failure annotation.';
  }

  // Check for manual retries and new commits just before requesting a retry.
  const latest = api('GET', runPath);
  if (latest.run_attempt !== run.run_attempt || latest.status !== 'completed' ||
      latest.conclusion !== 'failure') return 'Run already retried or superseded.';
  const pr = api('GET', 'pulls/' + run.pull_requests[0].number);
  if (pr.state !== 'open' || pr.base.ref !== 'main' || pr.head.sha !== run.head_sha) {
    return 'PR closed, retargeted or updated.';
  }

  api('POST', 'actions/jobs/' + mac.id + '/rerun');
  return `Requested macOS retry ${run.run_attempt}/2 for job ${mac.id}.`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { workflow_run } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const repo = process.env.GITHUB_REPOSITORY;
  const result = retryMac(workflow_run, repo, (method, path) => {
    const output = execFileSync('gh', ['api', '--method', method, 'repos/' + repo + '/' + path],
      { encoding: 'utf8', timeout: 30_000 });
    if (method === 'GET') return JSON.parse(output);
  });
  console.log(result);
}
