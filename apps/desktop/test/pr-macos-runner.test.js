import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function workflow(name) {
  return readFileSync(new URL('../../../.github/workflows/' + name + '.yml', import.meta.url), 'utf8')
    .replace(/\r\n?/g, '\n');
}

// PR #480 twice ran out of time acquiring macos-latest before checkout.
// Keep the PR runner on the same explicit Apple Silicon image as release.
test('PR builds use the pinned macOS release image', () => {
  const pin = workflow('release').match(/^\s*- os: (macos-\d+)\s*\n\s+platform: mac$/m)?.[1];
  assert.ok(pin, 'expected a versioned macOS release runner');
  const matrix = workflow('pr-check').match(/^  build-and-test:\n[\s\S]*?^ +os: \[([^\]]+)\]/m)?.[1];
  assert.ok(matrix, 'missing build-and-test OS matrix');
  const mac = matrix.split(',').map(os => os.trim()).filter(os => os.startsWith('macos-'));
  assert.deepEqual(mac, [pin]);
});
