import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { poll } from '../../../scripts/mac-backup/worker.mjs';
import { repo as project } from '../../../scripts/mac-backup/api.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  backupRequest, verifyBackup, runBackup, availableRun,
} from '../../../scripts/mac-backup/policy.mjs';

const sha = 'a'.repeat(40), base = 'b'.repeat(40), merge = 'c'.repeat(40);
const repo = 'owner/demo', actor = '12';
function fixture() {
  const op = 'build-and-test (macos-latest)';
  const pr = {
    number: 7, user: { id: 12 }, state: 'open', merge_commit_sha: merge,
    head: { sha, repo: { full_name: repo } }, base: { ref: 'main', sha: base, repo: { full_name: repo } },
  };
  const run = {
    id: 42, status: 'in_progress', run_attempt: 3, path: '.github/workflows/pr-check.yml',
    head_sha: sha, event: 'pull_request', actor: { id: 12 }, triggering_actor: { id: 41898282 },
    repository: { full_name: repo }, head_repository: { full_name: repo },
    pull_requests: [{ number: 7, base: { sha: base } }],
  };
  const job = { name: op, run_attempt: 3, status: 'in_progress', labels: ['ubuntu-24.04'],
    steps: [{ name: 'Verify isolated macOS result', status: 'in_progress' }] };
  const receipts = [];
  const pages = {
    'actions/runs/42': run, 'pulls/7': pr,
    ['commits/' + merge]: { parents: [{ sha: base }, { sha }] },
    'actions/runs/42/jobs': { jobs: [job] },
    ['commits/' + sha + '/statuses?per_page=100']: receipts,
  };
  const history = [1, 2].map(i => {
    const mac = { id: 200 + i, name: op, run_attempt: i, status: 'completed', labels: ['macos-15'],
      head_sha: sha, conclusion: 'cancelled', runner_id: 0, runner_name: '', steps: [] };
    const other = { name: 'build-and-test (windows-latest)', conclusion: 'success' };
    const annotations = [{ annotation_level: 'failure', message: 'The job was not acquired by Runner of type hosted even after multiple attempts' }];
    pages['actions/runs/42/attempts/' + i + '/jobs'] = { jobs: [mac, other] };
    pages['check-runs/' + mac.id + '/annotations'] = annotations;
    return { mac, other, annotations };
  });
  const api = (path, body) => {
    if (body) {
      assert.equal(path, 'statuses/' + sha);
      receipts.unshift({ ...body, creator: { id: 12 } });
      return;
    }
    assert.ok(pages[path], 'unexpected lookup ' + path);
    return structuredClone(pages[path]);
  };
  const request = () => backupRequest(api, repo, actor, 42);
  return { run, job, pr, pages, receipts, history, api, request };
}

test('only the authorized account and a live automatic third attempt can request the VM', () => {
  const f = fixture();
  assert.equal(availableRun(f.run, repo, actor), true);
  for (const id of [undefined, '', '0', '12.0', '13']) assert.equal(availableRun(f.run, repo, id), false);
  assert.equal(availableRun(f.run, 'another/repo', actor), false);
});

for (const [reason, change] of Object.entries({
  'a fork': f => { f.pr.head.repo.full_name = 'external/fork'; },
  'a forked run': f => { f.run.head_repository.full_name = 'external/fork'; },
  'untrusted PR author': f => { f.pr.user.id++; },
  'untrusted submitter': f => { f.run.actor.id++; },
  'manual re-run': f => { f.run.triggering_actor.id = 12; },
  'wrong event': f => { f.run.event = 'workflow_dispatch'; },
  'wrong workflow': f => { f.run.path = 'other.yml'; },
  'a superseded attempt': f => { f.run.run_attempt++; },
  'a merged or unlinked run': f => { f.run.pull_requests = []; },
  'closed PR': f => { f.pr.state = 'closed'; },
  'new head': f => { f.pr.head.sha = 'd'.repeat(40); },
  'new base': f => { f.pr.base.sha = 'e'.repeat(40); },
  'mismatched merge': f => { f.pages['commits/' + merge].parents.reverse(); },
  'a different worker': f => { f.job.labels = ['macos-15']; },
  'a stopped verifier': f => { f.job.steps[0].status = 'completed'; },
  'a real first build failure': f => { f.history[0].mac.conclusion = 'failure'; },
  'a real second build failure': f => { f.history[1].mac.conclusion = 'failure'; },
  'a cancelled job after checkout': f => { f.history[1].mac.steps.push({}); },
  'an assigned runner': f => { f.history[0].mac.runner_id = 1; },
  'a user cancellation': f => { f.history[1].annotations.length = 0; },
  'a mismatched head': f => { f.history[1].mac.head_sha = base; },
  'a failed Windows job': f => { f.history[0].other.conclusion = 'failure'; },
})) {
  test('VM denied for ' + reason, () => {
    const f = fixture();
    change(f);
    assert.throws(f.request);
    assert.equal(f.receipts.length, 0);
  });
}

test('verified VM success, including status publication and duplicate polling', async () => {
  const f = fixture();
  const ticket = f.request();
  let calls = 0;
  const execute = async (commit) => {
    calls++;
    assert.equal(commit, merge);
    assert.equal(f.receipts[0].state, 'pending');
  };
  await runBackup(f.api, ticket, execute);
  await runBackup(f.api, ticket, execute);
  assert.equal(calls, 1);
  assert.deepEqual(f.receipts.map(v => v.state), ['success', 'pending']);
  await verifyBackup(f.api, ticket, { merge, head: sha }, async () => assert.fail());
});

test('a failed VM check is never retried or reported as passing', async () => {
  const f = fixture(), t = f.request();
  await assert.rejects(runBackup(f.api, t, async () => { throw Error('failed test'); }), /failed test/);
  assert.equal(f.receipts[0].state, 'failure');
  await runBackup(f.api, t, async () => assert.fail());
  await assert.rejects(verifyBackup(f.api, t, { merge, head: sha }), /failure/);
});

test('PR changes during the run suppress success, even if guest exited cleanly', async () => {
  const f = fixture();
  await assert.rejects(runBackup(f.api, f.request(), async () => { f.pr.head.sha = base; }));
  assert.ok(!f.receipts.some(s => s.state === 'success'));
});

test('offline, forged, stale and cancelled results cannot satisfy the check', async () => {
  const f = fixture(), ticket = f.request();
  const verify = () => verifyBackup(f.api, ticket, { merge, head: sha }, async () => {});
  await assert.rejects(verify(), /offline/);
  await runBackup(f.api, ticket, async () => {});
  const real = f.receipts[0];
  f.receipts.length = 0;
  f.receipts.push({ ...real, creator: { id: 13 } }, { ...real, context: 'previous' });
  await assert.rejects(verify(), /offline/);
  f.receipts.unshift(real);
  await assert.rejects(verifyBackup(f.api, ticket, { merge: sha, head: sha }));
  f.run.status = 'completed';
  await assert.rejects(verify());
});

test('macOS defaults to hosted, no public self-hosted runner or local publishing', () => {
  const workflow = name => readFileSync(new URL('../../../.github/workflows/' + name, import.meta.url), 'utf8');
  const pr = workflow('pr-check.yml');
  assert.match(pr, /MOLIO_MAC_BACKUP_USER_ID/);
  assert.match(pr, /github.run_attempt == '3'/);
  assert.match(pr, /github.triggering_actor == 'github-actions\[bot\]'/);
  assert.match(pr, /github.event.pull_request.head.repo.full_name == github.repository/);
  assert.doesNotMatch(pr, /runs-on:.*self-hosted/);
  const release = workflow('release.yml');
  assert.doesNotMatch(release, /self-hosted/);
  assert.doesNotMatch(release.slice(release.indexOf('  build:')), /mac-backup|MOLIO_MAC_BACKUP/);
});

test('the local watcher ignores unrelated runs and only hands the merged tree to one build', async () => {
  const f = fixture();
  for (const r of [f.run.repository, f.run.head_repository, f.pr.head.repo, f.pr.base.repo]) r.full_name = project;
  const list = { workflow_runs: [{ ...f.run, run_attempt: 2 }] };
  const variable = { value: '12' };
  const api = (path, payload) => {
    if (path.startsWith('actions/workflows/')) return list;
    if (path.startsWith('actions/variables/')) return variable;
    return f.api(path, payload);
  };
  const calls = [];
  const go = () => poll(api, actor, () => actor, async (t, commit) => calls.push([t.runId, commit]));
  await go();
  assert.equal(calls.length, 0);
  list.workflow_runs.push(f.run);
  await assert.rejects(poll(api, actor, () => '9', async () => assert.fail()), /account/);
  variable.value = '';
  await assert.rejects(go(), /disabled/);
  variable.value = actor;
  await go();
  await go();
  assert.deepEqual(calls, [[42, merge]]);
  assert.equal(f.receipts[0].state, 'success');
});

test('a real pending claim must finish; bounded polling cannot turn an outage into a pass', async () => {
  const f = fixture(), t = f.request();
  let ticks = 0;
  f.receipts.push({ creator: { id: 12 }, state: 'pending', context: t.context });
  await assert.rejects(verifyBackup(f.api, t, { merge, head: sha }, async ms => {
    ticks++;
    assert.equal(ms, 15000);
  }), /time limit/);
  assert.equal(ticks, 120);
  await verifyBackup(f.api, t, { merge, head: sha }, async () => {
    f.receipts[0].state = 'success';
  });
});

test('the guest runs the full hosted Mac command set, with no host network or token', () => {
  const script = path => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8');
  const sh = script('scripts/mac-backup/check.sh');
  const workflow = script('.github/workflows/pr-check.yml').split('  e2e-affected:')[0];
  const commands = s => s.split(/\r?\n/).map(l => l.trim().replace(/^run: /, ''))
    .filter(l => /^(pnpm |node |cd apps\/desktop|test [!-])/.test(l))
    .filter(l => !/package:win|mac-backup\/verify|^test .*\$\(/.test(l))
    .map(l => l.split(' || ')[0].replace(' --offline', ''));
  assert.deepEqual(commands(sh.slice(sh.indexOf('set -x'))).filter(l => !l.startsWith('test !')), commands(workflow));
  assert.match(sh, /test ! -e resources\/daemon\/daemon\.js/);
  assert.match(sh, /install --offline --frozen-lockfile/);
  assert.match(sh, /sw_vers/);
  assert.doesNotMatch(sh, /GH_TOKEN|GITHUB_TOKEN/);
  assert.match(workflow, /name: Verify isolated macOS result\s+if: runner\.os == 'Linux'/);
  assert.match(workflow, /ref: \$\{\{ github.event.pull_request.base.sha \}\}/);
  const vm = script('scripts/mac-backup/vm.py');
  assert.match(vm, /"--net-fd"/);
  assert.match(vm, /"--no-clipboard"/);
  assert.match(vm, /\.molio-transfer-.*uuid\.uuid4/);
  assert.match(vm, /rmdir "\$payload"\s+\/bin\/sync/);
  assert.doesNotMatch(vm, /"--dir"|os\.environ|shell=True|--overwrite/);
});

test('disposable guest is stopped and discarded on error, excluding host directories and credentials',
  { skip: process.platform !== 'darwin' }, () => {
    const vm = fileURLToPath(new URL('../../../scripts/mac-backup/vm.py', import.meta.url));
    execFileSync('/usr/bin/python3', ['-IB', '-c', `
import sys, importlib.util, subprocess as sp
from unittest.mock import patch, Mock
spec = importlib.util.spec_from_file_location('vm',sys.argv[1])
vm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vm)
assert 'GH_TOKEN' not in vm.ENV and 'GITHUB_TOKEN' not in vm.ENV
for case in ['success', 'clone', 'boot', 'ready', 'guest']:
    calls = []
    def track(*args, **kw):
        calls.append(args)
        if args[0] == case:
            raise RuntimeError(case)
    def guard(stage):
        if stage == case:
            raise RuntimeError(case)
    def fake_boot(*args, **kw):
        guard('boot')
        assert kw['env'] == vm.ENV
        assert '--no-clipboard' in args[0] and '--net-fd' in args[0] and '--dir' not in args[0]
        return Mock(poll=lambda: None)
    with patch.object(vm, 'tart', track), patch.object(vm.sp, 'Popen', fake_boot), \\
        patch.object(vm, 'wait_ready', lambda *a: guard('ready')), \\
        patch.object(vm, 'transfer', lambda *a: guard('guest')):
        try:
            vm.run('unused')
            assert case == 'success'
        except RuntimeError as e:
            assert str(e) == case
    name = calls[0][2]
    assert name.startswith('molio-once-')
    if case == 'clone':
        assert len(calls) == 1
    else:
        assert calls[-1] == ('delete',name)
        if case != 'boot':
            assert calls[-2][0:2] == ('stop',name)
`, vm]);
  });

test('slow public fetch can recover once; wrong commits are never archived',
  { skip: process.platform !== 'darwin' }, () => {
    const vm = fileURLToPath(new URL('../../../scripts/mac-backup/vm.py', import.meta.url));
    execFileSync('/usr/bin/python3', ['-IB', '-c', `
import sys, importlib.util, subprocess as sp
from unittest.mock import patch, Mock
spec = importlib.util.spec_from_file_location('vm',sys.argv[1])
vm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vm)
vm.ROOT = vm.Path('unused')
for scenario in ('recover', 'outage', 'mismatch', 'cached'):
    attempts = []
    def git(cmd, **kw):
        assert 'GH_TOKEN' not in kw['env']
        if 'cat-file' in cmd:
            return Mock(returncode=0 if scenario == 'cached' else 1)
        if 'fetch' in cmd:
            attempts.append('fetch')
            if len(attempts) == 1 or scenario == 'outage':
                raise sp.TimeoutExpired(cmd, 1)
        if 'archive' in cmd:
            attempts.append('archive')
        return Mock(stdout=(b'b' if scenario == 'mismatch' else b'a') * 40)
    with patch.object(vm.sp, 'run', git), patch.object(vm.time, 'sleep'):
        try:
            vm.fetch('a' * 40, 'unused')
            assert scenario in ('recover', 'cached')
        except sp.TimeoutExpired:
            assert scenario == 'outage'
        except RuntimeError:
            assert scenario == 'mismatch'
    expected = ['archive'] if scenario == 'cached' else ['fetch', 'fetch'] + (['archive'] if scenario == 'recover' else [])
    assert attempts == expected
`, vm]);
  });

test('a delayed verifier step is retried, but a completed verifier is rejected', async () => {
  const { retryRead } = await import('../../../scripts/mac-backup/api.mjs');
  const f = fixture();
  const original = f.job.steps;
  let count = 0;
  const read = () => {
    f.job.steps = ++count === 1 ? [] : original;
    return f.request();
  };
  const ticket = await retryRead(read, 3, async () => {});
  assert.equal(ticket.merge, merge);
  assert.equal(count, 2);
  f.job.steps[0].status = 'completed';
  await assert.rejects(retryRead(f.request, 3, () => assert.fail('must stop immediately')));
});

test('temporary read failures do not run the VM twice or accept stale results', async () => {
  const f = fixture();
  const ticket = f.request();
  let reads = 0;
  const unreliable = (p, body) => {
    if (p.endsWith('per_page=100') && ++reads === 2) throw Error('Temporary network failure');
    return f.api(p, body);
  };
  let builds = 0;
  await runBackup(unreliable, ticket, async () => { builds++; });
  await verifyBackup(unreliable, ticket, { merge, head: sha }, async () => {});
  assert.equal(builds, 1);
  assert.equal(reads, 3);
});

test('a cancelled job must not receive a positive receipt after a delayed guest', async () => {
  const f = fixture(), t = f.request();
  await assert.rejects(runBackup(f.api, t, async () => { f.job.status = 'completed'; }));
  assert.deepEqual(f.receipts.map(r => r.state), ['failure', 'pending']);
});

test('installer is user-scoped, requires a private directory and runs the offline test before registration',
  { skip: process.platform !== 'darwin' }, () => {
    const installer = fileURLToPath(new URL('../../../scripts/mac-backup/install.py', import.meta.url));
    execFileSync('/usr/bin/python3', ['-IB', '-c', `
import sys, os, tempfile, importlib.util, plistlib
from pathlib import Path
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('installer',sys.argv[1])
service = importlib.util.module_from_spec(spec)
spec.loader.exec_module(service)
for case in ['public', 'test failure', 'already installed', 'success']:
    with tempfile.TemporaryDirectory() as tmp:
        service.ROOT = Path(tmp) / 'ci'
        service.ROOT.mkdir(mode=0o700)
        service.PLIST = Path(tmp) / 'LaunchAgents' / 'demo.plist'
        if case == 'public':
            service.ROOT.chmod(0o755)
        if case == 'already installed':
            (service.ROOT / 'worker').mkdir()
        def launch(args, check):
            assert check
            if args[0] == '/usr/bin/python3':
                assert args[-2:] == ['--commit', 'a'*40] and not service.PLIST.exists()
                if case == 'test failure':
                    raise RuntimeError('smoke failed')
            else:
                assert args[0:3] == ['/bin/launchctl', 'bootstrap', 'gui/' + str(os.getuid())]
        with patch.object(service.subprocess, 'check_output', return_value='42'), \\
             patch.object(service.subprocess, 'run', side_effect=launch) as called:
            try:
                service.install('a'*40)
                assert case == 'success'
            except RuntimeError:
                assert case != 'success'
            assert called.call_count == {'success':2, 'test failure':1}.get(case,0)
            if case == 'success':
                plist = plistlib.loads(service.PLIST.read_bytes())
                assert plist['StartInterval'] == 90
                assert 'GH_TOKEN' not in plist['EnvironmentVariables']
                assert plist['EnvironmentVariables']['MOLIO_MAC_BACKUP_USER_ID'] == '42'
                assert Path(plist['ProgramArguments'][1]).is_file()
                assert (service.ROOT / 'worker' / 'release.mjs').is_file()
            else:
                assert not service.PLIST.exists()
`, installer]);
  });

test('no default route on macOS can return zero, so inspect the table instead', () => {
  const sh = readFileSync(new URL('../../../scripts/mac-backup/check.sh', import.meta.url), 'utf8');
  assert.doesNotMatch(sh, /if .*route -n get/);
  assert.match(sh, /netstat -rn -f inet/);
  assert.match(sh, /\^default/);
});

test('Tart re-sends only the incomplete chunk and verifies the full archive before extraction',
  { skip: process.platform !== 'darwin' }, () => {
    const vm = fileURLToPath(new URL('../../../scripts/mac-backup/vm.py', import.meta.url));
    execFileSync('/usr/bin/python3', ['-IB', '-c', `
import sys, hashlib, importlib.util, io, subprocess as sp
from unittest.mock import patch, Mock
spec = importlib.util.spec_from_file_location('vm',sys.argv[1])
vm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vm)
data = b'a' * 4194304 + b'b' * 4194304 + b'end'
for prepare, outage in [(True, False), (False, False), (False, True)]:
    chunks = []
    extracted = []
    def receiver(*args, **kw):
        command = args[-1]
        if '-i' in args:
            assert len(kw['input']) <= 4194304
            chunks.append((command, kw['input']))
            if outage or len(chunks) == 2:
                raise sp.CalledProcessError(1, 'tart')
        elif 'tar -xf' in command:
            assert hashlib.sha256(data).hexdigest() in command
            assert command.index('shasum') < command.index('tar -xf')
            extracted.append(True)
    with patch.object(vm, 'tart', receiver), patch.object(vm.time, 'sleep'):
        try:
            vm.transfer('example', Mock(open=lambda *args: io.BytesIO(data)), prepare)
            assert not outage and extracted == [True]
            assert chunks[1] == chunks[2] and len(chunks) == 4
            assert chunks[0][1] + chunks[2][1] + chunks[3][1] == data
        except sp.CalledProcessError:
            assert outage and not extracted and len(chunks) == 3
`, vm]);
  });

test('offline installs must reuse the verified lock and reject dependency drift before pnpm starts', () => {
  const script = readFileSync(new URL('../../../scripts/mac-backup/check.sh', import.meta.url), 'utf8');
  const preflight = script.slice(0, script.indexOf('pnpm install'));
  assert.match(preflight, /lockfile-verified\.jsonl/);
  assert.match(preflight, /shasum -a 256 -c .*pnpm-lock\.sha256/);
  assert.doesNotMatch(script, /minimum-release-age|ignore-scripts|--no-frozen-lockfile/);
});
