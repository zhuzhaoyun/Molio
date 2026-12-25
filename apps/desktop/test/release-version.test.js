import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { resolveVersion } from '../../../scripts/release-version.mjs';

const head = '7'.repeat(40);
const old = '0'.repeat(40);
const env = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: head, RELEASE_VERSION: '0.4.13' };
const workflow = readFileSync(new URL('../../../.github/workflows/release.yml', import.meta.url), 'utf8')
  .replaceAll('\r', '');
const tag = sha => sha + '\trefs/tags/v0.4.13\n';
const main = head + '\trefs/heads/main\n';

test('#152 cannot mix an old Windows release with a new macOS build or advance OSS', () => {
  for (const requireTag of [true, false]) {
    assert.throws(() => resolveVersion(env, requireTag, () => main + tag(old)), /already points/);
    assert.equal(resolveVersion(env, requireTag, () => main + tag(head)), '0.4.13');
    assert.equal(resolveVersion(env, requireTag, () => tag(old) + tag(head).trim() + '^{}\n'), '0.4.13');
  }
  assert.throws(() => resolveVersion(env, true, () => main), /Missing/);
  assert.throws(() => resolveVersion(env, false, () => { throw Error('network down'); }), /network down/);
});

test('new manual version needs the current main tip, tag builds use the exact event ref', () => {
  assert.equal(resolveVersion({ ...env, RELEASE_VERSION: ' 0.4.14-beta.1 ' }, false, () => main), '0.4.14-beta.1');
  assert.throws(() => resolveVersion(env, false, () => main.replace(head, old)), /main/);
  const push = { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v0.4.13' };
  assert.equal(resolveVersion(push, false, () => tag(head)), '0.4.13');
  assert.throws(() => resolveVersion(push, false, () => main), /Missing/);
  for (const input of ['', 'v0.4.14', '0.4.14\nBAD=1', '0.4.14$(exit)', '0.4.15-rc.01', '01.2.3']) {
    assert.throws(() => resolveVersion({ ...env, RELEASE_VERSION: input }, false, () => main), /Invalid version/);
  }
});

test('release validates before smoke, each publish and the OSS download', () => {
  assert.match(workflow, /smoke-test:\n +needs: validate-release/);
  assert.equal(workflow.match(/node (?:scripts|"\$RUNNER_TEMP)\/release-version\.mjs/g)?.length, 3);
  assert.match(workflow, /release-version\.mjs --require-tag[\s\S]+Download release assets/);
  assert.doesNotMatch(workflow, /\$\{\{ inputs\.version \}\}(?!\n)/);
});

test('temporary credentials are masked before persistence and never printed as JSON', () => {
  const step = workflow.split('- name: Obtain STS credentials via OIDC')[1].split('- name: Upload release assets')[0];
  assert.doesNotMatch(step, /echo .*\$CREDENTIALS|sts_output.json/);
  for (const key of ['ID_TOKEN', 'AK_ID', 'AK_SECRET', 'STS_TOKEN']) {
    assert.ok(step.includes('::add-mask::$' + key), key);
    assert.ok(step.indexOf('::add-mask::$' + key) < step.indexOf('$GITHUB_ENV'));
  }
});

test('a workflow fix can build an exact main SHA, never a different PR head', () => {
  const pinned = { ...env, GITHUB_SHA: old, RELEASE_SOURCE: head };
  assert.equal(resolveVersion(pinned, false, () => main), '0.4.13');
  assert.equal(resolveVersion(pinned, true, () => main + tag(head)), '0.4.13');
  assert.throws(() => resolveVersion({ ...env, RELEASE_SOURCE: old }, false, () => main), /main/);
  assert.throws(() => resolveVersion({ ...env, RELEASE_SOURCE: 'main' }, false, () => main), /source/);
  assert.match(workflow, /smoke-test:[\s\S]*?ref: \$\{\{ env.RELEASE_SOURCE \}\}/);
  assert.match(workflow, /git checkout --detach "\$RELEASE_SOURCE"[\s\S]*?Package Desktop installer/);
});

test('only a missing tag can be created for the pinned source, never moved', () => {
  const creates = [];
  const pin = (...args) => creates.push(args);
  const read = () => main + (creates.length ? tag(head) : '');
  assert.equal(resolveVersion(env, false, read, pin), '0.4.13');
  assert.deepEqual(creates, [['refs/tags/v0.4.13', head]]);
  assert.equal(resolveVersion(env, false, read, pin), '0.4.13');
  assert.throws(() => resolveVersion(env, false, () => main + tag(old), pin));
  assert.throws(() => resolveVersion(env, false, () => main, () => {}), /Missing/);
  assert.equal(creates.length, 1);
});

test('invocation from a symlinked macOS temporary folder still validates version inputs',
  { skip: process.platform !== 'darwin' }, () => {
    const tmp = mkdtempSync(join(tmpdir(), 'molio-guard-'));
    try {
      symlinkSync(new URL('../../../scripts/release-version.mjs', import.meta.url), join(tmp, 'guard.mjs'));
      const result = spawnSync(process.execPath, [join(tmp, 'guard.mjs')], {
        env: { ...env, RELEASE_VERSION: 'bad', GITHUB_OUTPUT: join(tmp, 'output') }, encoding: 'utf8',
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Invalid version/);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

test('OIDC step passes complete masked values to the upload and rejects incomplete credentials',
  { skip: process.platform === 'win32' || spawnSync('jq', ['--version']).status !== 0 }, () => {
    const tmp = mkdtempSync(join(tmpdir(), 'molio-oidc-'));
    try {
      const step = workflow.split('- name: Obtain STS credentials via OIDC')[1]
        .split('- name: Upload release assets')[0].split('run: |\n')[1]
        .replaceAll('${{ github.run_id }}', '123');
      const script = `
        pip() { return 0; }
        curl() { echo '{"value":"oidc-example"}'; }
        python3() { test "$ID_TOKEN" = oidc-example && echo "$RESPONSE"; }
        ${step}
      `;
      for (const secret of [null, '', 'secret-example']) {
        const file = join(tmp, 'env');
        const result = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: {
          PATH: process.env.PATH, GITHUB_ENV: file, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fake',
          ACTIONS_ID_TOKEN_REQUEST_URL: 'unused', ALIYUN_ROLE_ARN: 'unused', ALIYUN_OIDC_PROVIDER_ARN: 'unused',
          RESPONSE: JSON.stringify({ AccessKeyId: 'key-example', AccessKeySecret: secret, SecurityToken: 'token-example' }),
        } });
        if (secret) {
          assert.equal(result.status, 0, result.stderr);
          assert.match(readFileSync(file, 'utf8'), /OSS_ACCESS_KEY_SECRET=secret-example/);
          assert.equal(result.stdout.trim().split('\n').length, 4);
        } else {
          assert.notEqual(result.status, 0);
          assert.equal(existsSync(file), false);
        }
        assert.doesNotMatch(result.stdout.replace(/^::add-mask::.*$/gm, '') + result.stderr, /-example/);
      }
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
