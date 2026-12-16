import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// GitHub derives the required check names from this matrix. Changing the OS
// labels without updating main's protection leaves a green PR blocked (#480).
test('PR matrix emits both build-and-test checks required by main', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/pr-check.yml', import.meta.url), 'utf8');
  const job = workflow.replace(/\r\n?/g, '\n').match(/^  build-and-test:\n((?:    .*\n|\n)+)/m)?.[1];
  assert.ok(job, 'missing build-and-test job');
  assert.doesNotMatch(job, /^    name:/m, 'job name would override the default check names');
  const matrix = job.match(/^ +os: *\[([^\]]+)\]/m)?.[1];
  assert.ok(matrix, 'missing build-and-test OS matrix');
  const platforms = matrix.split(',').map(os => os.trim().replace(/^['"]|['"]$/g, ''));
  for (const os of ['windows-latest', 'macos-latest']) {
    assert.ok(platforms.includes(os), 'missing required check build-and-test (' + os + ')');
  }
});
