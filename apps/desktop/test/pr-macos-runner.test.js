import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function workflow(file) {
  return readFileSync(new URL('../../../.github/workflows/' + file, import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
}

const pr = workflow('pr-check.yml');
const build = pr.match(/^  build-and-test:\n((?:    .*\n|\n)+)/m)?.[1];

// GitHub derives the required check names from this matrix. Changing the OS
// labels without updating main's protection leaves a green PR blocked (#480).
test('PR matrix emits both build-and-test checks required by main', () => {
  assert.ok(build, 'missing build-and-test job');
  assert.doesNotMatch(build, /^    name:/m, 'job name would override the default check names');
  const matrix = build.match(/^ +os: *\[([^\]]+)\]/m)?.[1];
  assert.ok(matrix, 'missing build-and-test OS matrix');
  const platforms = matrix.split(',').map(os => os.trim().replace(/^['"]|['"]$/g, ''));
  for (const os of ['windows-latest', 'macos-latest']) {
    assert.ok(platforms.includes(os), 'missing required check build-and-test (' + os + ')');
  }
});

test('hosted macOS remains the default, matching the release ARM64 image', () => {
  assert.ok(build.includes("matrix.os == 'macos-latest' &&"));
  assert.ok(build.includes("'ubuntu-24.04' || 'macos-15')"));
  assert.ok(build.includes('|| matrix.os }}'));
  assert.match(workflow('release.yml'), /- os: macos-15\s+platform: mac\s+arch-flag: "--arm64"/);
});

test('a newer PR commit supersedes old runs and affected E2E has no build dependency', () => {
  assert.ok(pr.includes('group: pr-check-${{ github.event.pull_request.number }}'));
  assert.ok(pr.includes('cancel-in-progress: ${{ github.run_attempt == 1 }}'));
  const e2e = pr.match(/^  e2e-affected:\n((?:    .*\n|\n)+)/m)?.[1];
  assert.ok(e2e);
  assert.doesNotMatch(e2e, /^    (needs|if):/m);
  for (const cmd of ['pnpm build', 'select-specs.mjs', 'playwright test']) assert.ok(e2e.includes(cmd));
});

test('privileged retry runs only trusted default-branch code after PR Check completes', () => {
  const retry = workflow('retry-pr-macos.yml');
  assert.match(retry, /workflow_run:\s+workflows: \[PR Check\]\s+types: \[completed\]/);
  assert.ok(retry.includes('ref: ${{ github.sha }}'));
  assert.ok(retry.includes('persist-credentials: false'));
  assert.ok(retry.includes('node scripts/retry-pr-macos.mjs'));
  assert.doesNotMatch(retry, /pull_request_target|download-artifact|ref: .*head_sha|pnpm install/);
});
