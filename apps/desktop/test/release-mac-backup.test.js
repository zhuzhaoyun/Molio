import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { repo } from '../../../scripts/mac-backup/api.mjs';
import { verifyBackup } from '../../../scripts/mac-backup/policy.mjs';
import * as watcher from '../../../scripts/mac-backup/worker.mjs';

const head = 'a'.repeat(40);
const user = '12';
const file = path => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8').replaceAll('\r', '');
const loadPolicy = () => import('../../../scripts/mac-backup/release.mjs');

test('#154: only automatic third Mac smoke can verify offline results, publishing stays hosted', () => {
  const [before, publish] = file('.github/workflows/release.yml').split('\n  build:\n');
  assert.match(before, /Enable isolated Mac smoke retries/);
  assert.match(before, /env.RELEASE_SOURCE == github.sha/);
  const smoke = before.split('\n  smoke-test:\n')[1];
  for (const guard of ["matrix.platform == 'mac'", "github.run_attempt == '3'",
    "github.triggering_actor == 'github-actions[bot]'", 'github.actor_id == vars.MOLIO_MAC_BACKUP_USER_ID',
    "vars.MOLIO_RELEASE_MAC_SMOKE == 'true'", "'ubuntu-24.04' || matrix.os"]) assert.ok(smoke.includes(guard), guard);
  assert.match(smoke, /Verify isolated macOS smoke\s+if: runner.os == 'Linux'/);
  assert.match(smoke, /statuses: read/);
  assert.doesNotMatch(smoke, /: write|secrets\.|self-hosted/);
  for (const step of smoke.split('\n      - ').slice(1)) {
    if (/^(name: (Get |Verify isolated ))/.test(step)) continue;
    assert.match(step, /if: .*(runner.os != 'Linux'|matrix.platform == 'win')/);
  }
  assert.match(publish, /needs: smoke-test/);
  assert.doesNotMatch(publish, /mac-backup|self-hosted|MOLIO_MAC_BACKUP|MOLIO_RELEASE_MAC/);
  const retry = file('.github/workflows/retry-release-macos.yml');
  assert.match(retry, /workflow_run:\s+workflows: \[Release\]\s+types: \[completed\]/);
  assert.ok(retry.includes('ref: ' + '$' + '{{ github.sha }}'));
  assert.match(retry, /persist-credentials: false/);
  assert.doesNotMatch(retry, /ref: .*head_sha|download-artifact|contents: write|statuses: write|secrets\./);
});

function fixture() {
  const original = { id: 42, path: '.github/workflows/release.yml', event: 'workflow_dispatch',
    repository: { full_name: repo }, head_repository: { full_name: repo },
    head_branch: 'main', head_sha: head, actor: { id: 12 }, status: 'completed', conclusion: 'failure' };
  const attempt = n => ({ ...original, run_attempt: n, triggering_actor: { id: n === 1 ? 12 : 41898282 } });
  const first = attempt(1), second = attempt(2);
  const active = { ...attempt(3), status: 'in_progress', conclusion: null };
  const mac = 'Smoke test (macOS arm64)';
  const verifier = { name: mac, run_attempt: 3, head_sha: head, status: 'in_progress', labels: ['ubuntu-24.04'],
    steps: [{ name: 'Verify isolated macOS smoke', status: 'in_progress' }] };
  const states = [], retries = [];
  const pages = {
    'actions/runs/42': active, 'actions/runs/42/attempts/2': second,
    'actions/runs/42/jobs': { jobs: [verifier] },
    'actions/workflows/release.yml/runs?per_page=1': { workflow_runs: [active] },
    'git/ref/heads/main': { object: { sha: head } },
    'actions/variables/MOLIO_MAC_BACKUP_USER_ID': { value: user },
    'actions/variables/MOLIO_RELEASE_MAC_SMOKE': { value: 'true' },
    ['commits/' + head + '/statuses?per_page=100']: states,
  };
  // Same job shape as #154. A rerun carries forward Windows + validation.
  const history = [1, 2].map(n => {
    const job = (name, conclusion) => ({ name, head_sha: head, run_attempt: n, status: 'completed', conclusion });
    const cancelled = { ...job(mac, 'cancelled'), id: 500 + n, runner_id: 0, runner_name: '', steps: [], labels: ['macos-15'] };
    const validation = { ...job('validate-release', 'success'),
      steps: [{ name: 'Enable isolated Mac smoke retries', conclusion: 'success' }] };
    const windows = job('Smoke test (Windows x64)', 'success');
    const build = job('Build ...', 'skipped');
    const notes = [{ annotation_level: 'failure', message: 'The job was not acquired by Runner of type hosted even after multiple attempts' }];
    pages['actions/runs/42/attempts/' + n + '/jobs'] = { jobs: [cancelled, validation, windows, build, job('Upload to Alibaba Cloud OSS', 'skipped')] };
    pages['check-runs/' + cancelled.id + '/annotations'] = notes;
    return { cancelled, validation, windows, build, notes };
  });
  const api = (path, data) => {
    if (data) {
      if (path.endsWith('/rerun')) retries.push(path);
      else {
        assert.equal(path, 'statuses/' + head);
        states.unshift({ ...data, creator: { id: 12 } });
      }
      return;
    }
    assert.ok(pages[path], path);
    return structuredClone(pages[path]);
  };
  const select = run => {
    pages['actions/runs/42'] = run;
    pages['actions/workflows/release.yml/runs?per_page=1'].workflow_runs = [run];
  };
  return { api, first, second, active, history, pages, verifier, states, retries, select };
}

test('two capacity failures retry only the smoke job, then the worker tests the exact release once', async () => {
  const { retryRelease, releaseRequest } = await loadPolicy();
  const f = fixture();
  const retry = run => retryRelease(f.api, run, user);
  f.select(f.first);
  retry(f.first);
  f.select(f.second);
  retry(f.first); // delayed event
  retry(f.second);
  f.select(f.active);
  retry(f.active);
  assert.deepEqual(f.retries, ['actions/jobs/501/rerun', 'actions/jobs/502/rerun']);
  const calls = [];
  const go = () => watcher.pollRelease(f.api, user, () => user, async (ticket, commit) => {
    assert.equal(f.states[0].state, 'pending');
    calls.push([ticket.kind, commit]);
  });
  await go();
  await go();
  assert.deepEqual(calls, [['release', head]]);
  assert.deepEqual(f.states.map(s => s.state), ['success', 'pending']);
  assert.equal(f.states[0].context, 'molio/release-mac-smoke/42/3/' + head);
  await verifyBackup(f.api, releaseRequest(f.api, user, 42), { head, merge: head }, async () => assert.fail());
});

test('retry and worker both refuse ineligible histories before any side effect', async t => {
  const { retryRelease, releaseRequest } = await loadPolicy();
  for (const [name, change] of Object.entries({
    'wrong repo': f => { f.second.head_repository.full_name = 'owner/fork'; },
    'wrong actor': f => { f.second.actor.id = 8; },
    'wrong workflow': f => { f.second.path = '.github/workflows/pr-check.yml'; },
    'non-main dispatch': f => { f.second.head_branch = 'fix/workflow'; },
    'other event': f => { f.second.event = 'pull_request'; },
    'manual retry': f => { f.second.triggering_actor.id = 12; },
    'old workflow or source override': f => { f.history[0].validation.steps[0].conclusion = 'skipped'; },
    'validation failed': f => { f.history[1].validation.conclusion = 'failure'; },
    'Windows failed': f => { f.history[0].windows.conclusion = 'failure'; },
    'build started': f => { f.history[1].build.conclusion = 'success'; },
    'Mac build instead of smoke': f => { f.history[0].cancelled.name = 'Build macOS arm64'; },
    'wrong SHA': f => { f.history[1].cancelled.head_sha = '0'.repeat(40); },
    'real test failure': f => { f.history[0].cancelled.conclusion = 'failure'; },
    'ran checkout': f => { f.history[1].cancelled.steps.push({ name: 'Checkout' }); },
    'assigned runner': f => { f.history[0].cancelled.runner_id = 7; },
    'user cancellation': f => { f.history[1].notes.length = 0; },
    'notice only': f => { f.history[0].notes[0].annotation_level = 'notice'; },
    'main moved': f => { f.pages['git/ref/heads/main'].object.sha = 'b'.repeat(40); },
  })) {
    await t.test(name, () => {
      const f = fixture();
      change(f);
      f.select(f.second);
      retryRelease(f.api, f.second, user);
      assert.deepEqual(f.retries, []);
      f.select(f.active);
      assert.throws(() => releaseRequest(f.api, user, 42));
      assert.deepEqual(f.states, []);
    });
  }
});

test('a moved tag or a newer release invalidates the previous request', async () => {
  const { releaseRequest, retryRelease } = await loadPolicy();
  const f = fixture();
  for (const r of [f.second, f.active]) Object.assign(r, { event: 'push', head_branch: 'v1.0.0-beta.1' });
  f.pages['git/ref/tags/v1.0.0-beta.1'] = { object: { type: 'tag', sha: 'b'.repeat(40) } };
  const target = { type: 'commit', sha: head };
  f.pages['git/tags/' + 'b'.repeat(40)] = { object: target };
  assert.equal(releaseRequest(f.api, user, 42).head, head);
  target.sha = 'c'.repeat(40);
  assert.throws(() => releaseRequest(f.api, user, 42));
  target.sha = head;
  const newer = { id: 43 };
  f.pages['actions/workflows/release.yml/runs?per_page=1'].workflow_runs.unshift(newer);
  assert.throws(() => releaseRequest(f.api, user, 42));
  f.pages['actions/runs/42'] = f.second;
  retryRelease(f.api, f.second, user);
  assert.deepEqual(f.retries, []);
});

test('offline, wrong worker, wrong context, stale verifier and disabled release are never accepted', async () => {
  const { releaseRequest } = await loadPolicy();
  const f = fixture();
  const ticket = releaseRequest(f.api, user, 42);
  const verify = () => verifyBackup(f.api, ticket, { merge: head, head }, async () => {});
  const success = { state: 'success', context: ticket.context, creator: { id: 12 } };
  f.states.push({ ...success, creator: { id: 9 } }, { ...success, context: 'molio/mac-vm/42/3/' + head });
  await assert.rejects(verify(), /offline/);
  const poll = identity => watcher.pollRelease(f.api, user, () => identity, async () => assert.fail());
  await assert.rejects(poll('9'), /account/);
  f.pages['actions/variables/MOLIO_RELEASE_MAC_SMOKE'].value = 'false';
  await assert.rejects(poll(user), /disabled/);
  f.states.unshift(success);
  f.verifier.steps[0].status = 'completed';
  await assert.rejects(verify(), /ended/);
  f.active.triggering_actor.id = 12;
  await poll(user);
});

test('a real failure or cancellation during the VM run never unblocks publishing or launches twice', async () => {
  const { releaseRequest } = await loadPolicy();
  for (const cancelled of [true, false]) {
    const f = fixture();
    const ticket = releaseRequest(f.api, user, 42);
    let count = 0;
    const poll = () => watcher.pollRelease(f.api, user, () => user, async () => {
      count++;
      if (cancelled) f.active.status = 'completed';
      else throw Error('search failed');
    });
    await assert.rejects(poll(), /Stale release|search failed/);
    await poll();
    assert.equal(count, 1);
    assert.deepEqual(f.states.map(s => s.state), ['failure', 'pending']);
    await assert.rejects(verifyBackup(f.api, ticket, { merge: head, head }), /failure/);
  }
});

test('guest runs the real offline package, startup and vector smoke without any publish credentials', () => {
  const sh = file('scripts/mac-backup/check.sh');
  for (const command of ['pnpm install --offline --frozen-lockfile', 'pnpm build',
    'pnpm exec electron-builder --mac --arm64 --dir --publish never',
    'vec-size-report.mjs', '/MacOS/Molio', '/api/health', 'root|app|molio', 'vec-smoke.mjs', '--timeout-ms 480000']) {
    assert.ok(sh.includes(command), command);
  }
  assert.doesNotMatch(sh, /--publish always|GH_TOKEN|GITHUB_TOKEN|OSS_ACCESS|CSC_LINK/);
  assert.match(file('scripts/mac-backup/worker.mjs'), /ticket.kind === 'release'.*'--release-smoke'/);
  assert.match(file('scripts/mac-backup/install.py'), /"release.mjs"/);
  assert.ok(file('scripts/mac-backup/vm.py').includes(
    file('apps/daemon/src/core/vec-preload.ts').match(/VEC_MODEL_REVISION = '([0-9a-f]+)'/)[1]));
});

test('model transfer pins bytes, ignores unrelated data and selects the installed release script',
  { skip: process.platform !== 'darwin' }, () => {
    const vm = fileURLToPath(new URL('../../../scripts/mac-backup/vm.py', import.meta.url));
    execFileSync('/usr/bin/python3', ['-IB', '-c', `
import sys, hashlib, importlib.util, tarfile, tempfile
from pathlib import Path
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('vm', sys.argv[1])
vm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vm)
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    (root/'unrelated').write_bytes(b'private')
    vm.MODEL = {'config.json': hashlib.sha256(b'public').hexdigest()}
    src = root / 'config.json'
    src.write_bytes(b'public')
    archive = vm.model_archive(root, root / 'model.tar')
    with tarfile.open(archive) as opened:
        assert opened.getnames() == ['.molio/models/Xenova/bge-small-zh-v1.5/config.json']
    for release in [True, False]:
        with patch.object(vm, 'tart') as run:
            vm.transfer('guest', archive, False, release)
            args = run.call_args[0]
            assert args[-3] == vm.SCRIPT.read_text()
            assert args[-1] == ('release' if release else 'pr')
    for case in ['tampered','symlink']:
        src.unlink()
        if case == 'tampered':
            src.write_bytes(b'forged')
        else:
            src.symlink_to(root/'unrelated')
        try:
            vm.model_archive(root, root / (case + '.tar'))
            raise AssertionError('bad cache accepted')
        except ValueError:
            pass
`, vm]);
  });
