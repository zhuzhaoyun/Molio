// Run from the owner's installed copy, never from a PR checkout.
// launchd serializes invocations. No incoming network service or runner token.
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readdirSync, lstatSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { github, repo, retryRead } from './api.mjs';
import { availableRun, backupRequest, runBackup } from './policy.mjs';

const root = join(homedir(), 'Library/Application Support/MolioCI');
const script = fileURLToPath(new URL('./vm.py', import.meta.url));

function execute(ticket, commit) {
  const dir = join(root, 'logs');
  mkdirSync(dir, { mode: 0o700, recursive: true });
  if (!lstatSync(dir).isDirectory()) throw Error('Invalid log directory');
  const bytes = readdirSync(dir).reduce((n, p) => n + lstatSync(join(dir, p)).size, 0);
  if (bytes >= 64 * 1024 * 1024) throw Error('Archive local CI logs before the next run');
  // Never overwrite a previous attempt, even after a power loss.
  const fd = openSync(join(dir, ticket.runId + '-' + commit + '.log'), 'wx', 0o600);
  return new Promise((resolve, reject) => {
    let remaining = 8 * 1024 * 1024;
    const child = spawn('/usr/bin/python3', ['-I', '-B', script, '--commit', commit], {
      cwd: root, timeout: 24 * 60 * 1000, stdio: ['ignore', 'pipe', 'pipe'],
      env: { HOME: homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' },
    });
    let error;
    const record = chunk => {
      if (remaining <= 0 || error) return;
      try {
        remaining -= writeSync(fd, chunk.subarray(0, remaining));
      } catch (e) { error = e; child.kill(); }
    };
    child.stdout.on('data', record);
    child.stderr.on('data', record);
    child.on('error', e => { error = e; });
    child.on('close', code => {
      closeSync(fd);
      if (error || code !== 0) reject(error ?? Error('Mac VM failed: ' + code));
      else resolve();
    });
  });
}

export async function poll(api, userId, identity, build) {
  const runs = api('actions/workflows/pr-check.yml/runs?event=pull_request&status=in_progress&per_page=30');
  for (const run of runs.workflow_runs) {
    if (!availableRun(run, repo, userId)) continue;
    if (identity() !== userId || api('actions/variables/MOLIO_MAC_BACKUP_USER_ID').value !== userId) {
      throw Error('Unexpected account or disabled worker');
    }
    const ticket = await retryRead(() => backupRequest(api, repo, userId, run.id));
    await runBackup(api, ticket, commit => build(ticket, commit));
    return;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const account = () => execFileSync('gh',
    ['api', '--hostname', 'github.com', 'user', '--jq', '.id'],
    { timeout: 20000, encoding: 'utf8' }).trim();
  await poll(github, process.env.MOLIO_MAC_BACKUP_USER_ID, account, execute);
}
