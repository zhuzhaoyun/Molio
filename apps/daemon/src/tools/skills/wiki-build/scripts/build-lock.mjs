// A lock is held across short-lived CLI invocations. Releasing it after
// failure must never authorize removal of resumable work.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs, resolveVault } from './lib/cli.mjs';
import { baseDir, workspace, recordGenerated } from './lib/workspace.mjs';

const opts = parseArgs(process.argv.slice(2));
const [cmd, label] = opts._;
const vault = resolveVault(opts);
const base = baseDir(vault);
const lock = path.join(base, 'LOCK');
const managed = opts._.includes('--managed');
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};
for (const dir of [path.join(vault, '.molio'), base]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  if (!fs.lstatSync(dir).isDirectory()) fail('Invalid build directory');
}
const current = () => (fs.existsSync(lock) ? JSON.parse(fs.readFileSync(lock, 'utf8')) : null);
const existing = current();
if (cmd === 'status') {
  console.log(JSON.stringify(existing));
  process.exit(0);
}
if (!label) fail('Missing build label');
if (cmd === 'acquire') {
  if (existing && existing.label !== label && !opts.force) fail('构建被占用：' + existing.label);
  const same = existing?.label === label;
  if (!same && managed && !opts._.includes('--resume')) {
    const disk = fs.statfsSync(vault);
    if (disk.bavail * disk.bsize < 1024 ** 3) fail('知识库磁盘剩余不足 1 GiB，请先释放空间再开始构建。');
  }
  let resume;
  if (!same && managed && opts._.includes('--resume')) {
    const jobs = path.join(base, 'jobs');
    if (!fs.lstatSync(jobs).isDirectory()) fail('Invalid jobs directory');
    for (const item of fs.readdirSync(jobs, { withFileTypes: true })) {
      if (!item.isDirectory() || !/^[a-f0-9-]{36}$/.test(item.name)) continue;
      const dir = path.join(jobs, item.name);
      if (fs.existsSync(path.join(dir, 'complete.json'))) continue;
      const previous = JSON.parse(fs.readFileSync(path.join(dir, 'job.json'), 'utf8'));
      if (previous.job === item.name && previous.label === label) {
        if (resume) fail('多个断点匹配，请核对工作目录');
        resume = previous;
      }
    }
    if (!resume) fail('未找到断点');
  }
  const me = same
    ? existing
    : resume
      ? resume
      : { label, started: new Date().toISOString(), ...(managed ? { job: randomUUID() } : {}) };
  if (!same) {
    if (existing) fs.unlinkSync(lock);
    if (me.job && !resume) {
      const jobs = path.join(base, 'jobs');
      fs.mkdirSync(jobs, { recursive: true });
      if (!fs.lstatSync(jobs).isDirectory()) fail('Invalid jobs directory');
      const dir = path.join(jobs, me.job);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(me), { flag: 'wx' });
    }
    fs.writeFileSync(lock, JSON.stringify(me), { flag: 'wx' });
  }
  console.log(
    JSON.stringify({ acquired: true, lock: me, workDir: workspace(vault), replacedStale: !!existing && !same }),
  );
  process.exit(0);
}
if (cmd === 'release' && !existing) {
  console.log(JSON.stringify({ released: false, reason: 'no-lock' }));
  process.exit(0);
}
if (existing?.label !== label) fail('LOCK 属于另一会话，无权代删');
if (cmd === 'complete' || cmd === 'capture') {
  if (!existing.job) fail('未托管的构建请使用 release，原有断点保留。');
  const dir = workspace(vault);
  if (cmd === 'capture') {
    // Called immediately after conversion or digest generation, before editing.
    const group = opts._[2];
    if (!['docling', 'digests'].includes(group)) fail('Expected docling or digests');
    const root = path.join(dir, group);
    if (!fs.lstatSync(root).isDirectory()) fail('Invalid output folder');
    const files = fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile() && /\.(md|png|jpe?g|webp)$/i.test(f.name))
      .map((f) => path.join(f.parentPath, f.name));
    recordGenerated(vault, files, true);
    process.exit(0);
  }
  for (const name of ['INDEX.md', 'log.md', 'hot.md']) {
    if (!fs.statSync(path.join(vault, 'wiki', name)).isFile()) fail('Missing Wiki output');
  }
  for (const [script, ...args] of [
    ['index-audit.mjs', 'check'],
    ['deadcheck.mjs'],
    ['media.mjs', 'check'],
    ['cjk-emphasis-check.mjs'],
  ]) {
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL(script, import.meta.url)), ...args, '--vault', vault],
      {
        stdio: ['ignore', 'ignore', 'inherit'],
      },
    );
  }
  const manifest = path.join(dir, 'generated.jsonl');
  const info = fs.lstatSync(manifest, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) fail('Invalid build manifest');
  const hash = createHash('sha256');
  if (info) for await (const chunk of fs.createReadStream(manifest)) hash.update(chunk);
  const manifestHash = hash.digest('hex');
  if (current()?.job !== existing.job) fail('Lock changed');
  fs.writeFileSync(
    path.join(dir, 'complete.json'),
    JSON.stringify({ job: existing.job, completedAt: Date.now(), manifestHash }),
    { flag: 'wx' },
  );
} else if (cmd !== 'release') fail('Unknown command');
fs.unlinkSync(lock);
console.log(JSON.stringify({ released: true, label }));
