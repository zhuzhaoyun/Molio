import { CleanupAudit } from '../../src/core/storage/audit.js';
import type { LegacyScan, StorageReport } from '@molio/contracts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  closeDatabase,
  openDatabase,
  createVault,
  setActiveVaultId,
  updateVaultPath,
} from '../../src/core/db.js';
import { StorageCleanupService } from '../../src/core/storage/service.js';
import { DAY, Sweep } from '../../src/core/storage/files.js';
import { sweepLogs } from '../../src/core/storage/logs.js';
import { diagnosticLine } from '../../src/core/run-log-budget.js';
import { storageRoutes } from '../../src/routes/storage.js';

const logLine = diagnosticLine(
  { id: 1, event: 'raw', data: { type: 'raw', line: 'test-only private content' }, timestamp: 1 },
  0,
);
const logBytes = Buffer.byteLength(logLine);
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-space-'));
  const vault = path.join(root, 'vault');
  fs.mkdirSync(vault);
  const db = openDatabase(root);
  createVault(db, 'book', vault);
  let busy = false;
  const runs = {
    hasActiveTurn: () => busy,
    getRunInfo: () => null,
    onRunFinished: undefined as ((id: string) => void) | undefined,
  };
  const service = new StorageCleanupService(db, runs, root);
  t.after(() => {
    service.stop();
    closeDatabase();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const write = (file: string, text = 'data') => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const log = (age: number) => {
    const file = write(path.join(root, 'runs', randomUUID(), 'events.jsonl'), logLine);
    const date = new Date(Date.now() - age * DAY);
    fs.utimesSync(file, date, date);
    return file;
  };
  return { db, root, vault, runs, service, write, log, setBusy: (value: boolean) => (busy = value) };
}

test('age and budget use log mtime, skip active runs and unknown files', async (t) => {
  const { root, log, write } = fixture(t);
  const active = log(12),
    old = log(8),
    first = log(3),
    recent = log(0);
  const other = write(path.join(path.dirname(old), 'notes.txt'));
  const user = write(path.join(root, 'runs', 'personal', 'events.jsonl'));
  const audit = new CleanupAudit(root, 'logs', { trigger: 'manual' });
  audit.write('begin');
  const sweep = new Sweep(Date.now(), () => true, false, undefined, audit);
  await sweepLogs(root, sweep, (id) => id === path.basename(path.dirname(active)), logBytes * 2);
  assert.equal(sweep.bytes, logBytes * 2);
  assert.ok([recent, active, other, user].every(fs.existsSync));
  assert.ok(!fs.existsSync(old) && !fs.existsSync(first));
  const record = { id: 1, event: 'raw', data: { type: 'raw', line: 'x'.repeat(80000) }, timestamp: 0 };
  assert.ok(JSON.parse(diagnosticLine(record, 0)).data.omittedBytes > 80000);
  assert.equal(diagnosticLine(record, 16 * 1024 ** 2), '');
});

test('automatic scans defer to persisted opt-out, coalesce, run on completion and stop', async (t) => {
  const { log, service, runs, root } = fixture(t);
  const api = storageRoutes(service);
  const expired = log(9);
  const toggle = (enabled: boolean) =>
    api.request('/auto', { method: 'PUT', body: JSON.stringify({ enabled }) });
  await toggle(false);
  service.start(5000, 10);
  runs.onRunFinished?.('a');
  await sleep(35);
  assert.ok(fs.existsSync(expired));
  await toggle(true);
  runs.onRunFinished?.('b');
  for (let i = 0; i < 100 && fs.existsSync(expired); i++) await sleep(10);
  assert.ok(!fs.existsSync(expired));
  const a = service.clean();
  assert.equal(a, service.clean());
  await a;
  const second = log(9);
  runs.onRunFinished?.('c');
  service.stop();
  await sleep(40);
  assert.ok(fs.existsSync(second));
  assert.equal(runs.onRunFinished, undefined);
  const rows = trace(root);
  const trigger = rows.find((r) => r.trigger === 'run-finished');
  assert.equal(trigger.runId, 'b');
  assert.equal(trigger.manual, false);
  assert.ok(rows.some((r) => r.id === trigger.id && r.event === 'deleted' && r.file === expired));
  assert.ok(!rows.some((r) => r.runId === 'c'));
});

function wikiScripts(vault: string) {
  return (script: string, args: string[], ok = true) => {
    const r = spawnSync(
      process.execPath,
      [path.resolve('src/tools/skills/wiki-build/scripts', script + '.mjs'), ...args, '--vault', vault],
      { encoding: 'utf8' },
    );
    if (ok) assert.equal(r.status, 0, r.stderr + r.stdout);
    else assert.notEqual(r.status, 0);
    return r.stdout;
  };
}

test('managed linkpass reports expire only after completion, with the final generated contents intact', async (t) => {
  const { vault, service, write } = fixture(t);
  const run = wikiScripts(vault);
  const base = path.join(vault, '.molio/wiki-build');
  write(path.join(vault, 'wiki/log.md'), 'build');
  write(path.join(vault, 'wiki/hot.md'), 'summary');
  write(path.join(vault, 'wiki/INDEX.md'), '# Wiki');
  write(path.join(vault, 'wiki/心理.md'), '# 心理\n');
  const note = write(path.join(vault, 'wiki/笔记.md'), '# 笔记\n\n核心理念。\n');
  const collect = (out: string) => run('linkpass', ['--dry-run', '--candidates', out]);
  const rootReports = ['linkpass-candidates.json', 'lint-linkpass-candidates.json'].map((f) => path.join(base, f));
  for (const file of rootReports) collect(file);
  const build = async (label: string) => {
    const { workDir } = JSON.parse(run('build-lock', ['acquire', label, '--managed']));
    const report = path.join(workDir, 'linkpass-candidates.json');
    const batches = path.join(workDir, 'batches');
    write(path.join(batches, 'batch-1.tsv'), '心理\tconcept\t别名: 心智\t1\t1\n');
    const args = ['--batches', batches, '--candidates', report];
    run('linkpass', args);
    run('build-lock', ['release', label]);
    await service.clean(true, Date.now() + 120 * DAY);
    assert.ok(fs.existsSync(report), 'keep an unfinished checkpoint');
    run('build-lock', ['acquire', label, '--managed', '--resume']);
    write(note, '# 笔记\n\n谈心智模型。' + label + '\n');
    run('linkpass', ['--dry-run', ...args]);
    const out = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.equal(out.job, path.basename(workDir));
    assert.equal(out.candidates[0].surface, '心智');
    assert.equal(out.candidates[0].target, '心理');
    assert.ok(out.candidates[0].context.includes(label));
    run('index-audit', ['recount']);
    run('build-lock', ['complete', label]);
    run('linkpass', ['--dry-run', '--candidates', report], false);
    return report;
  };
  const edited = await build('one');
  const savedTime = fs.statSync(edited).mtime;
  const annotated = fs.readFileSync(edited, 'utf8').replace('one', 'new');
  write(edited, annotated);
  fs.utimesSync(edited, savedTime, savedTime);
  const report = await build('two');
  await service.clean(true, Date.now() + DAY / 2);
  assert.ok(fs.existsSync(report), 'allow time for review');
  await service.clean(true, Date.now() + 2 * DAY);
  assert.ok(!fs.existsSync(report));
  assert.equal(fs.readFileSync(edited, 'utf8'), annotated);
  assert.ok(rootReports.every(fs.existsSync));
});

test('real Wiki scripts preserve failed checkpoints, then release only registered, unchanged artifacts', async (t) => {
  const { vault, service, write, setBusy } = fixture(t);
  const run = wikiScripts(vault);
  const lock = (cmd: string, ...extra: string[]) => run('build-lock', [cmd, 'test', ...extra]);
  const {
    workDir: wd,
    lock: { job },
  } = JSON.parse(lock('acquire', '--managed'));
  const source = write(path.join(vault, 'book.txt'), 'hello world');
  run('prep', [source]);
  const transcode = path.join(wd, 'transcode-book.txt');
  assert.ok(fs.existsSync(transcode));
  const original = write(path.join(vault, '.molio/docling/book.md'));
  const doc = write(path.join(wd, 'docling/book.md'));
  write(path.join(vault, 'wiki/copy.md'), 'data');
  const linked = write(path.join(wd, 'docling/copied.png'), 'image');
  const unique = write(path.join(wd, 'docling/unique.png'), 'only');
  const image = write(path.join(vault, 'wiki/images/book/001.png'), 'image');
  const edit = write(path.join(wd, 'docling/edited.md'));
  const draft = write(path.join(wd, 'drafts/example.md'), '# example');
  const digest = write(path.join(wd, 'digests/R001.md'));
  lock('capture', 'docling');
  lock('capture', 'digests');
  write(edit, 'user');
  lock('capture', 'docling'); // repeated capture must preserve the initial fingerprint
  run('build-lock', ['complete', 'test'], false);
  lock('release');
  await service.clean(true, Date.now() + 32 * DAY);
  assert.ok(fs.existsSync(transcode));
  assert.equal(JSON.parse(lock('acquire', '--managed', '--resume')).workDir, wd);
  write(path.join(vault, 'wiki/log.md'), 'build');
  write(path.join(vault, 'wiki/hot.md'), 'summary');
  write(path.join(vault, 'wiki/INDEX.md'), '# Wiki');
  run('place', ['book']);
  run('index-audit', ['recount']);
  lock('complete');
  const manifest = path.join(wd, 'generated.jsonl');
  const saved = fs.readFileSync(manifest, 'utf8');
  fs.appendFileSync(manifest, saved);
  await service.clean(false);
  assert.ok(fs.existsSync(doc), 'a changed manifest invalidates the entire build');
  write(manifest, saved);
  const protectedFile = write(
    path.join(vault, 'wiki/hot.md'),
    '![[.molio/wiki-build/jobs/' + job + '/docling/book.md]]',
  );
  await service.clean();
  assert.ok(fs.existsSync(doc));
  write(protectedFile, 'summary');
  // A long caption index can refer to the job across a read-buffer boundary.
  const caption = write(
    path.join(vault, 'wiki/images/captions.md'),
    ' '.repeat(65500) + '![[.molio/wiki-build/jobs/' + job + '/docling/book.md]]',
  );
  await service.clean();
  assert.ok(fs.existsSync(doc));
  write(caption, 'summary');
  const held = write(path.join(vault, '.molio/wiki-build/LOCK'));
  await service.clean();
  assert.ok(fs.existsSync(doc));
  fs.unlinkSync(held);
  setBusy(true);
  await service.clean();
  assert.ok(fs.existsSync(doc));
  setBusy(false);
  const report = await service.report();
  assert.equal(report.eligible, 9);
  assert.ok(fs.existsSync(doc));
  await service.clean();
  assert.ok(!fs.existsSync(doc));
  assert.ok(!fs.existsSync(linked));
  assert.ok([unique, image, edit].every(fs.existsSync));
  assert.ok(fs.existsSync(transcode));
  write(source, 'updated');
  await service.clean(false, Date.now() + 2 * DAY);
  assert.ok(fs.existsSync(transcode), 'never drop the only remaining copy of the earlier source');
  write(source, 'hello world');
  await service.clean(true, Date.now() + 2 * DAY);
  assert.ok(!fs.existsSync(transcode));
  assert.ok(fs.existsSync(digest));
  await service.clean(true, Date.now() + 8 * DAY);
  assert.ok(!fs.existsSync(draft) && !fs.existsSync(digest));
  assert.ok([original, source, edit, path.join(vault, 'wiki/entities/example.md')].every(fs.existsSync));
});

test('a forged manifest cannot remove linked directories, traversal targets or user files', async (t) => {
  const { vault, service, write, root } = fixture(t);
  const id = randomUUID(),
    dir = path.join(vault, '.molio/wiki-build/jobs', id);
  write(path.join(dir, 'job.json'), JSON.stringify({ job: id, started: new Date() }));
  write(path.join(dir, 'complete.json'), JSON.stringify({ job: id, completedAt: Date.now() + 1000 }));
  const outside = write(path.join(root, 'outside/x.md'));
  fs.symlinkSync(path.dirname(outside), path.join(dir, 'docling'), 'junction');
  const user = write(path.join(dir, 'rules.json'));
  const unknown = write(path.join(dir, 'linkpass-candidates.json'));
  write(path.join(vault, 'wiki/a.md'));
  const hash = '3a6eb0790f39ac87c94f3856b2dd2c5d110e6811602261a9a923d3bb23adc8b7';
  write(
    path.join(dir, 'generated.jsonl'),
    ['docling/x.md', 'rules.json', 'linkpass-candidates.json', 'docling/../../../../../../outside/x.md']
      .map((file) => JSON.stringify({ file, bytes: 4, hash }))
      .join('\n'),
  );
  const manifestHash = createHash('sha256')
    .update(fs.readFileSync(path.join(dir, 'generated.jsonl')))
    .digest('hex');
  write(
    path.join(dir, 'complete.json'),
    JSON.stringify({ job: id, completedAt: Date.now() + 1000, manifestHash }),
  );
  await service.clean(true, Date.now() + 10 * DAY);
  assert.ok([user, outside, unknown].every(fs.existsSync));
});

test('only expired download fragments for known model files are reclaimed', async (t) => {
  const { root, service, write } = fixture(t);
  const dir = path.join(root, 'models/Xenova/bge-small-zh-v1.5');
  const old = write(path.join(dir, 'config.json.part'));
  const model = write(path.join(dir, 'config.json'), 'data'.padEnd(716));
  const unknown = write(path.join(dir, 'other.part'));
  const recent = write(path.join(dir, 'tokenizer.json.part'));
  const past = new Date(Date.now() - 8 * DAY);
  for (const file of [old, model, unknown]) fs.utimesSync(file, past, past);
  await service.clean();
  assert.ok(!fs.existsSync(old));
  assert.ok([recent, unknown, model].every(fs.existsSync));
});

test('low disk space triggers early maintenance and keeps the normal retention window', async (t) => {
  const { service, log } = fixture(t);
  const old = log(9);
  let available = 10;
  t.mock.method(fs.promises, 'statfs', async () => ({ bavail: available, bsize: 1024 ** 3 }));
  service.start(20);
  await service.report();
  assert.ok(!fs.existsSync(old));
  const expired = log(8),
    recent = log(1);
  await sleep(60);
  assert.ok(fs.existsSync(expired));
  available = 4;
  for (let i = 0; i < 100 && fs.existsSync(expired); i++) await sleep(10);
  assert.ok(!fs.existsSync(expired));
  assert.ok(fs.existsSync(recent));
});

test('scope preview and cleanup agree, reject unknown scopes and separate model fragments', async (t) => {
  const { root, service, log, write } = fixture(t);
  const expired = log(9);
  const fragment = write(path.join(root, 'models/Xenova/bge-small-zh-v1.5/config.json.part'), 'fragment');
  write(fragment.slice(0, -5), 'fragment'.padEnd(716));
  const old = new Date(Date.now() - 9 * DAY);
  fs.utimesSync(fragment, old, old);
  const api = storageRoutes(service);
  const clean = (scope: string, preview = '') =>
    api.request('/clean?scope=' + scope, {
      method: 'POST',
      headers: { 'X-Molio-Storage': 'clean', 'X-Molio-Preview': preview },
    });
  assert.equal((await clean('other')).status, 400);
  assert.ok(fs.existsSync(expired) && fs.existsSync(fragment));
  const preview = (await (await api.request('/')).json()) as StorageReport;
  assert.equal(preview.breakdown.logs, logBytes);
  assert.equal(preview.breakdown.downloads, 8);
  assert.equal(preview.eligible, logBytes + 8);
  const result = (await (await clean('logs', preview.preview)).json()) as StorageReport;
  assert.equal(result.last?.bytes, logBytes);
  assert.equal(result.eligible, 8);
  assert.ok(!fs.existsSync(expired) && fs.existsSync(fragment));
  await clean('downloads', result.preview);
  assert.ok(!fs.existsSync(fragment));
});

test('legacy duplicates require a separate selection and revalidation of copy, content, links and lock', async (t) => {
  const { vault, service, write, setBusy } = fixture(t);
  const api = storageRoutes(service);
  const scan = async () => (await (await api.request('/legacy')).json()) as LegacyScan;
  const remove = (tokens: string[]) =>
    api.request('/legacy', {
      method: 'POST',
      headers: { 'X-Molio-Storage': 'legacy', 'Content-Type': 'application/json' },
      body: JSON.stringify({ tokens }),
    });
  const dir = path.join(vault, '.molio/wiki-build');
  const draft = write(path.join(dir, 'drafts/book.md'), 'user draft');
  const copy = write(path.join(vault, 'wiki/entities/book.md'), 'user draft');
  const unique = write(path.join(dir, 'drafts/only.md'), 'unique');
  const unknown = write(path.join(dir, 'my-notes.md'));
  const image = write(path.join(vault, '.molio/docling/page.png'), 'png');
  const published = write(path.join(vault, 'wiki/images/book/001.png'), 'png');
  const page = write(path.join(vault, 'wiki/home.md'), '![[.molio/docling/page.png]]');
  const lock = write(path.join(dir, 'LOCK'));
  assert.equal((await scan()).items.length, 0);
  fs.unlinkSync(lock);
  setBusy(true);
  assert.equal((await scan()).items.length, 0);
  setBusy(false);
  const first = await scan();
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0]!.bytes, 10);
  await service.clean();
  assert.ok(fs.existsSync(draft) && fs.existsSync(image));
  write(copy, 'changed');
  await remove([first.items[0]!.token]);
  assert.ok(fs.existsSync(draft));
  write(copy, 'user draft');
  write(page, 'no references');
  const report = await scan();
  assert.equal(report.items.length, 2);
  const tokens = report.items.map((item: { token: string }) => item.token);
  write(draft, 'edit draft');
  await remove(tokens);
  assert.ok(!fs.existsSync(image));
  const removed = trace(path.dirname(vault)).filter((r) => r.event === 'deleted');
  assert.equal(removed.length, 1);
  assert.equal(removed[0].scope, 'legacy');
  assert.equal(removed[0].file, image);
  assert.equal(removed[0].kept, 'wiki/images/book/001.png');
  assert.ok([draft, copy, unique, unknown, published].every(fs.existsSync));
  assert.equal((await remove(['../book.md'])).status, 400);
});

test('pressure endpoint checks all locations even with automatic cleanup disabled', async (t) => {
  const { service, vault } = fixture(t);
  service.enabled = false;
  t.mock.method(fs.promises, 'statfs', async (dir: string) => ({
    bavail: dir === vault ? 500 : 8000,
    bsize: 1024 ** 2,
  }));
  const res = await storageRoutes(service).request('/pressure');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { path: vault, free: 500 * 1024 ** 2 });
});

test('legacy prep keeps checkpoints and never trusts paths outside a vault', async (t) => {
  const { root, vault, service, write } = fixture(t);
  const dir = path.join(vault, '.molio/wiki-build');
  const source = write(path.join(vault, 'book.txt'), 'book source');
  const output = write(path.join(dir, 'transcode-book.txt'), 'book source\n');
  const other = write(path.join(root, 'external.txt'), 'book source');
  const progress = write(path.join(dir, 'progress-book.md'), '- [ ] R001');
  const metadata = path.join(dir, 'segments-book.json');
  const segment = (name: string) =>
    write(metadata, JSON.stringify({ generatedBy: 'wiki-build/prep.js', source: name }));
  segment(source);
  assert.equal((await service.legacy()).blocked, 1);
  write(progress, '- [x] R001');
  segment(other);
  assert.equal((await service.legacy()).items.length, 0);
  segment(source);
  const preview = await service.legacy();
  assert.equal(preview.items.length, 1);
  const token = preview.items[0]!.token;
  write(progress, '- [ ] R002');
  await service.clean(true, Date.now(), 'wiki', [token]);
  assert.ok(fs.existsSync(output));
  write(progress, '- [x] R002');
  await service.clean(true, Date.now(), 'wiki', [token]);
  assert.ok(!fs.existsSync(output));
  assert.ok([source, other, progress, metadata].every(fs.existsSync));
});

test('concurrent category requests only claim bytes released by that operation', async (t) => {
  const { root, service, log, write } = fixture(t);
  log(9);
  const file = write(path.join(root, 'models/Xenova/bge-small-zh-v1.5/config.json.part'), 'fragment');
  write(file.slice(0, -5), 'fragment'.padEnd(716));
  const past = new Date(Date.now() - 8 * DAY);
  fs.utimesSync(file, past, past);
  const api = storageRoutes(service);
  const first = await service.report(),
    second = await service.report();
  const post = async (scope: string, preview: string) =>
    (await (
      await api.request('/clean?scope=' + scope, {
        method: 'POST',
        headers: { 'X-Molio-Storage': 'clean', 'X-Molio-Preview': preview },
      })
    ).json()) as StorageReport;
  const [a, b] = await Promise.all([post('logs', first.preview), post('downloads', second.preview)]);
  assert.equal(a.last?.bytes, logBytes);
  assert.equal(b.last?.bytes, 8);
});

test('manual cleanup requires a fresh preview, excludes new or changed files and never compacts the database', async (t) => {
  const { service, log, db, write } = fixture(t);
  const api = storageRoutes(service);
  const post = (preview = '') =>
    api.request('/clean?scope=all', {
      method: 'POST',
      headers: { 'X-Molio-Storage': 'clean', 'X-Molio-Preview': preview },
    });
  db.exec(
    'PRAGMA auto_vacuum=NONE; VACUUM; CREATE TABLE scratch(x); INSERT INTO scratch VALUES (zeroblob(2000000)); DROP TABLE scratch',
  );
  const changed = log(9),
    approved = log(9);
  assert.equal((await post()).status, 409);
  const preview = await service.report();
  const added = log(9);
  const past = fs.statSync(changed).mtime;
  write(changed, 'edited file');
  fs.utimesSync(changed, past, past);
  const result = (await (await post(preview.preview)).json()) as StorageReport;
  assert.equal(result.last?.bytes, logBytes);
  assert.equal(result.history[0]?.details.logs, logBytes);
  assert.equal(db.pragma('auto_vacuum', { simple: true }), 0);
  assert.equal((await post(preview.preview)).status, 409);
  assert.ok(!fs.existsSync(approved) && fs.existsSync(added) && fs.existsSync(changed));
});

test('mixed-case Docling paths never bypass the published image check', async (t) => {
  const { vault, service, write } = fixture(t);
  const id = randomUUID();
  const dir = path.join(vault, '.molio/wiki-build/jobs', id);
  const file = 'Docling/only.PNG';
  const image = write(path.join(dir, file), 'unique');
  const hash = createHash('sha256').update('unique').digest('hex');
  const manifest = JSON.stringify({ file, bytes: 6, hash });
  const manifestHash = createHash('sha256').update(manifest).digest('hex');
  write(path.join(dir, 'job.json'), JSON.stringify({ job: id, started: new Date() }));
  write(path.join(dir, 'generated.jsonl'), manifest);
  write(
    path.join(dir, 'complete.json'),
    JSON.stringify({ job: id, completedAt: Date.now() + 1000, manifestHash }),
  );
  write(path.join(vault, 'wiki/INDEX.md'));
  await service.clean(false, Date.now() + DAY);
  assert.ok(fs.existsSync(image), 'the only extracted copy must survive automatic cleanup');
});

function multiVault(t: TestContext) {
  const f = fixture(t);
  const api = storageRoutes(f.service);
  const second = createVault(f.db, 'second', path.join(f.root, 'second'));
  const artifact = (vault: string, content: string) => {
    const job = randomUUID();
    const dir = path.join(vault, '.molio/wiki-build/jobs', job);
    const file = 'docling/book.md';
    const doc = f.write(path.join(dir, file), content);
    const past = new Date(Date.now() - DAY);
    fs.utimesSync(doc, past, past);
    const hash = createHash('sha256').update(content).digest('hex');
    const manifest = JSON.stringify({ file, bytes: Buffer.byteLength(content), hash });
    const manifestHash = createHash('sha256').update(manifest).digest('hex');
    f.write(path.join(dir, 'job.json'), JSON.stringify({ job, started: past }));
    f.write(path.join(dir, 'generated.jsonl'), manifest);
    f.write(path.join(dir, 'complete.json'), JSON.stringify({ job, completedAt: Date.now(), manifestHash }));
    f.write(path.join(vault, 'wiki/INDEX.md'), content);
    return doc;
  };
  const firstDoc = artifact(f.vault, 'first');
  const secondDoc = artifact(second.path, 'second');
  const post = (preview: string, query = 'scope=vault&vaultId=' + second.id) =>
    api.request('/clean?' + query, {
      method: 'POST',
      headers: { 'X-Molio-Storage': 'clean', 'X-Molio-Preview': preview },
    });
  return { ...f, second, firstDoc, secondDoc, post };
}

test('single-vault cleanup is bound to the preview and leaves other libraries and shared logs untouched', async (t) => {
  const { db, service, second, firstDoc, secondDoc, log, post } = multiVault(t);
  const shared = log(9);
  const preview = await service.report();
  assert.equal(preview.breakdown.wiki, 11);
  assert.equal(preview.vaults.find((v) => v.id === second.id)?.eligible, 6);
  setActiveVaultId(db, preview.vaults.find((v) => v.id !== second.id)!.id);
  for (const query of [
    'scope=vault',
    'scope=vault&vaultId=',
    'scope=all&vaultId=x',
    'scope=wiki&vaultId=x',
    'scope=vault&vaultId=a&vaultId=b',
    'scope=all&scope=vault',
  ]) {
    assert.equal((await post(preview.preview, query)).status, 400);
  }
  assert.equal((await post(preview.preview, 'scope=vault&vaultId=' + randomUUID())).status, 409);
  assert.equal((await post('stale')).status, 409);
  const result = (await (await post(preview.preview)).json()) as StorageReport;
  assert.equal(result.last?.details.wiki, 6);
  assert.equal(result.history[0]?.vault, second.name);
  assert.equal(result.breakdown.wiki, 5);
  assert.equal(result.eligible, logBytes + 5);
  assert.equal((await post(preview.preview)).status, 409);
  assert.ok(!fs.existsSync(secondDoc) && fs.existsSync(firstDoc) && fs.existsSync(shared));
});

test('vault lock, activity and offline changes are explained and never expand a confirmed cleanup', async (t) => {
  const { service, second, secondDoc, firstDoc, post, write, setBusy, db, root } = multiVault(t);
  const preview = await service.report();
  const lock = write(path.join(second.path, '.molio/wiki-build/LOCK'));
  const partial = (await (await post(preview.preview, 'scope=all')).json()) as StorageReport;
  assert.equal(partial.last?.bytes, 5);
  assert.deepEqual(partial.last?.deferred, [{ name: second.name, reason: 'locked' }]);
  assert.equal(partial.vaults.find((v) => v.id === second.id)?.reason, 'locked');
  assert.ok(!fs.existsSync(firstDoc) && fs.existsSync(secondDoc));
  fs.unlinkSync(lock);
  assert.equal((await post(partial.preview)).status, 409);
  const ready = await service.report();
  setBusy(true);
  const busy = (await (await post(ready.preview)).json()) as StorageReport;
  assert.equal(busy.last?.deferred?.[0]?.reason, 'busy');
  assert.equal(busy.last?.bytes, 0);
  setBusy(false);
  const online = await service.report();
  const moved = path.join(root, 'moved');
  fs.renameSync(second.path, moved);
  const offline = (await (await post(online.preview)).json()) as StorageReport;
  assert.equal(offline.last?.deferred?.[0]?.reason, 'unavailable');
  const row = offline.vaults.find((v) => v.id === second.id);
  assert.equal(row?.bytes, null);
  assert.equal(row?.eligible, 0);
  assert.equal(row?.reason, 'unavailable');
  fs.renameSync(moved, second.path);
  const original = await service.report();
  updateVaultPath(db, second.id, moved);
  assert.equal((await post(original.preview)).status, 409);
  assert.ok(fs.existsSync(secondDoc));
});

test('a changed Wiki output after preview stays on disk with an explanation in history', async (t) => {
  const { service, post, secondDoc, firstDoc, second, write } = multiVault(t);
  const ready = await service.report();
  write(secondDoc, 'changed by user');
  const result = (await (await post(ready.preview)).json()) as StorageReport;
  assert.deepEqual(result.history[0]?.deferred, [{ name: second.name, reason: 'changed' }]);
  assert.equal(result.last?.bytes, 0);
  assert.equal(fs.readFileSync(secondDoc, 'utf8'), 'changed by user');
  assert.ok(fs.existsSync(firstDoc));
});

test('Docling shared cache is reported separately and survives automatic and manual cleanup', async (t) => {
  const { service, root, write, log } = fixture(t);
  const previous = process.env.HF_HUB_CACHE;
  const hub = path.join(root, 'hub');
  process.env.HF_HUB_CACHE = hub;
  t.after(() => {
    if (previous === undefined) delete process.env.HF_HUB_CACHE;
    else process.env.HF_HUB_CACHE = previous;
  });
  const model = write(path.join(hub, 'models--docling-project--layout', 'weights'), 'shared');
  write(path.join(hub, 'models--unrelated', 'weights'), 'other');
  log(9);
  const preview = await service.report();
  assert.equal(preview.doclingShared, 6);
  assert.equal(preview.eligible, logBytes);
  const result = await service.cleanAndReport('all', undefined, preview.preview);
  assert.equal(result?.last?.bytes, logBytes);
  assert.equal(result?.doclingShared, 6);
  await service.clean(false);
  assert.equal(fs.readFileSync(model, 'utf8'), 'shared');
});

test('safety: unverified text, page render and missing source survive both sweeps', async (t) => {
  const { vault, service, write } = fixture(t);
  const job = randomUUID();
  const dir = path.join(vault, '.molio/wiki-build/jobs', job);
  const start = new Date(Date.now() - DAY);
  const files = ['docling/my notes.md', 'digests/R001.md', 'pages/book/page-001.png', 'transcode-book.txt'];
  const manifest = files
    .map((file) => {
      const p = write(path.join(dir, file), 'unique');
      fs.utimesSync(p, start, start);
      return JSON.stringify({ file, bytes: 6, hash: createHash('sha256').update('unique').digest('hex') });
    })
    .join('\n');
  const manifestHash = createHash('sha256').update(manifest).digest('hex');
  write(path.join(dir, 'job.json'), JSON.stringify({ job, started: start }));
  write(path.join(dir, 'generated.jsonl'), manifest);
  write(path.join(dir, 'complete.json'), JSON.stringify({ job, completedAt: Date.now(), manifestHash }));
  write(path.join(vault, 'wiki/INDEX.md'), 'published');
  await service.clean(false, Date.now() + 9 * DAY);
  await service.clean(true, Date.now() + 10 * DAY);
  assert.deepEqual(
    files.filter((f) => !fs.existsSync(path.join(dir, f))),
    [],
  );
});

test('safety: an unrelated events.jsonl in an old UUID directory is not a Molio diagnostic', async (t) => {
  const { root, write, service } = fixture(t);
  const original = write(path.join(root, 'runs', randomUUID(), 'events.jsonl'), 'private diary');
  await service.clean(false, Date.now() + 10 * DAY);
  assert.equal(fs.readFileSync(original, 'utf8'), 'private diary');
});

test('safety: cleanup requires writable audit storage, including when the folder is a link', async (t) => {
  const { root, service, log } = fixture(t);
  const old = log(8);
  const external = path.join(root, 'other');
  fs.mkdirSync(external);
  fs.symlinkSync(external, path.join(root, 'storage-audit'), 'junction');
  const api = storageRoutes(service);
  const { preview } = await service.report();
  const res = await api.request('/clean?scope=all', {
    method: 'POST',
    headers: { 'X-Molio-Storage': 'clean', 'X-Molio-Preview': preview },
  });
  assert.equal(res.status, 507);
  await assert.rejects(service.clean(false));
  assert.ok(fs.existsSync(old));
  assert.deepEqual(fs.readdirSync(external), []);
  assert.equal((await service.report()).auditWarning, true);
});

function trace(root: string) {
  return fs
    .readFileSync(path.join(root, 'storage-audit/daemon.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

test('audit: receipt identifies initiator and exact files without the diagnostic payload', async (t) => {
  const { root, log, service } = fixture(t);
  const old = log(9);
  const api = storageRoutes(service, {
    getStatus: async () => ({
      configured: true,
      loggedIn: true as const,
      stale: true,
      user: { id: 'session-123', email: 'hidden@example.test', createdAt: new Date().toISOString() },
    }),
  });
  const { preview } = await service.report();
  await service.legacy();
  assert.ok(!fs.existsSync(path.join(root, 'storage-audit')));
  const res = await api.request('/clean?scope=logs', {
    method: 'POST',
    headers: {
      'X-Molio-Storage': 'clean',
      'X-Molio-Preview': preview,
      'X-User-Id': 'spoofed',
      'X-Forwarded-For': 'spoofed',
      Authorization: 'Bearer SECRET',
    },
  });
  assert.equal(res.status, 200);
  const { last } = (await res.json()) as StorageReport;
  const events = trace(root);
  assert.ok(
    events.every((e, i) => e.id === last!.id && e.seq === i + 1 && Number.isFinite(Date.parse(e.at))),
  );
  assert.equal(events[0].trigger, 'manual');
  assert.equal(events[0].scope, 'logs');
  assert.equal(events[0].sessionUserId, 'session-123');
  assert.equal(events[0].sessionStale, true);
  assert.equal(events[0].osUser, os.userInfo().username);
  assert.deepEqual(
    events.map((e) => e.event),
    ['begin', 'intent', 'deleted', 'intent', 'deleted', 'completed'],
  );
  assert.equal(events[2].file, old);
  assert.equal(events[2].bytes, logBytes);
  assert.equal(events[4].file, path.dirname(old));
  assert.doesNotMatch(JSON.stringify(events), /hidden@example|SECRET|test-only private content|spoofed/);
});

test('audit: a failed intent flush stops the whole sweep, but turning cleanup off still works', async (t) => {
  const { root, log, service } = fixture(t);
  const first = log(10),
    second = log(9);
  const api = storageRoutes(service);
  const { preview } = await service.report();
  let count = 0;
  const flush = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (++count >= 2) throw Object.assign(Error('full'), { code: 'ENOSPC' });
    flush(fd);
  });
  const res = await api.request('/clean?scope=logs', {
    method: 'POST',
    headers: { 'X-Molio-Storage': 'clean', 'X-Molio-Preview': preview },
  });
  assert.equal(res.status, 507);
  assert.ok(fs.existsSync(first) && fs.existsSync(second));
  assert.deepEqual(
    trace(root).map((e) => e.event),
    ['begin', 'intent'],
  );
  const toggle = await api.request('/auto', { method: 'PUT', body: JSON.stringify({ enabled: false }) });
  assert.equal(toggle.status, 200);
  assert.equal(service.enabled, false);
  assert.equal(
    (await api.request('/auto', { method: 'PUT', body: JSON.stringify({ enabled: true }) })).status,
    507,
  );
  assert.equal(service.enabled, false);
});

test('audit: failure after unlink leaves an unresolved intent and prevents any further deletion', async (t) => {
  const { root, log, service } = fixture(t);
  const first = log(10),
    second = log(9);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (target: number, line: string) => {
    if (typeof target === 'number' && line.includes('"event":"deleted"')) throw Error('out of space');
    write(target, line);
  });
  await assert.rejects(service.clean(false, Date.now(), 'logs'), /audit/i);
  assert.ok(!fs.existsSync(first) && fs.existsSync(second));
  assert.deepEqual(
    trace(root).map((e) => e.event),
    ['begin', 'intent'],
  );
  assert.equal(trace(root)[1].file, first);
});

test('audit: post-intent revalidation blocks swapped files and records a failed unlink separately', async (t) => {
  const { root, log, service, write } = fixture(t);
  const first = log(10),
    second = log(9);
  const flush = fs.fsyncSync;
  let count = 0;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    flush(fd);
    if (++count === 2) write(first, 'my replacement');
  });
  t.mock.method(fs, 'unlinkSync', (file: string) => {
    assert.equal(file, second);
    throw Object.assign(Error('locked'), { code: 'EBUSY' });
  });
  const result = await service.clean(false, Date.now(), 'logs');
  assert.equal(result?.bytes, 0);
  assert.equal(result?.failed, 2);
  assert.equal(fs.readFileSync(first, 'utf8'), 'my replacement');
  assert.ok(fs.existsSync(second));
  const events = trace(root);
  assert.ok(events.some((e) => e.event === 'skipped' && e.file === first));
  assert.ok(events.some((e) => e.event === 'failed' && e.file === second && e.code === 'EBUSY'));
  assert.ok(!events.some((e) => e.event === 'deleted'));
});

test('audit: a full or linked audit file blocks automatic cleanup and preserves prior evidence', async (t) => {
  const { root, log, service, write } = fixture(t);
  const first = log(9);
  const file = write(path.join(root, 'storage-audit/daemon.jsonl'), 'previous evidence');
  const second = path.join(root, 'other.txt');
  fs.linkSync(file, second);
  await assert.rejects(service.clean(false), /audit/i);
  assert.equal(fs.readFileSync(second, 'utf8'), 'previous evidence');
  fs.unlinkSync(second);
  fs.truncateSync(file, 64 * 1024 ** 2);
  await assert.rejects(service.clean(false), /audit/i);
  assert.ok(fs.existsSync(first));
});

test('unidentified .part files and resumable fragments without installed copies are protected', async (t) => {
  const { root, service, write } = fixture(t);
  const dir = path.join(root, 'models/Xenova/bge-small-zh-v1.5');
  const fragment = write(path.join(dir, 'config.json.part'), 'private text');
  const incomplete = write(path.join(dir, 'tokenizer.json.part'), 'incomplete');
  write(path.join(dir, 'config.json'), 'a'.repeat(716));
  await service.clean(false, Date.now() + 9 * DAY);
  await service.clean(true, Date.now() + 10 * DAY, 'downloads');
  assert.equal(fs.readFileSync(fragment, 'utf8'), 'private text');
  assert.equal(fs.readFileSync(incomplete, 'utf8'), 'incomplete');
});

test('actual page render: changed PDF retains the image, verified original allows reclamation', async (t) => {
  if (spawnSync('python', ['-c', 'import fitz']).status !== 0) return t.skip('PyMuPDF unavailable');
  const { service, write, vault, root } = fixture(t);
  const pdf = path.join(vault, 'book.pdf');
  const made = spawnSync('python', [
    '-c',
    'import fitz,sys; d=fitz.open(); d.new_page(); d.save(sys.argv[1])',
    pdf,
  ]);
  assert.equal(made.status, 0, String(made.stderr));
  const contents = fs.readFileSync(pdf);
  const base = path.join(vault, '.molio/wiki-build');
  const job = randomUUID();
  const dir = path.join(base, 'jobs', job);
  const lock = write(path.join(base, 'LOCK'), JSON.stringify({ job }));
  write(path.join(dir, 'job.json'), JSON.stringify({ job, started: new Date().toISOString() }));
  write(path.join(vault, 'wiki/INDEX.md'), 'index');
  const r = spawnSync(process.execPath, [
    path.resolve('src/tools/skills/wiki-build/scripts/media.mjs'),
    'pages',
    pdf,
    'book',
    '--vault',
    vault,
  ]);
  assert.equal(r.status, 0, String(r.stderr));
  const img = path.join(dir, 'pages/book/page-001.png');
  const manifestHash = createHash('sha256')
    .update(fs.readFileSync(path.join(dir, 'generated.jsonl')))
    .digest('hex');
  write(path.join(dir, 'complete.json'), JSON.stringify({ job, completedAt: Date.now(), manifestHash }));
  fs.unlinkSync(lock);
  write(pdf, 'unrelated');
  await service.clean(false);
  assert.ok(fs.existsSync(img));
  fs.writeFileSync(pdf, contents);
  await service.clean(false);
  assert.ok(!fs.existsSync(img));
  assert.deepEqual(fs.readFileSync(pdf), contents);
  assert.ok(
    trace(root).some((row) => row.event === 'deleted' && row.file === img && row.kept === 'book.pdf'),
  );
});

test('audit: unexpected files, torn records and mid-operation rotation cannot be silently appended to', async (t) => {
  const { root, log, service, write } = fixture(t);
  const old = log(9);
  const file = write(path.join(root, 'storage-audit/daemon.jsonl'), 'not a Molio audit log\n');
  await assert.rejects(service.clean(false), /audit/i);
  assert.equal(fs.readFileSync(file, 'utf8'), 'not a Molio audit log\n');
  fs.renameSync(file, file + '.other');
  const flush = fs.fsyncSync;
  let writes = 0;
  const hook = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    flush(fd);
    if (++writes === 1) fs.renameSync(file, file + '.rotated');
  });
  await assert.rejects(service.clean(false), /audit/i);
  hook.mock.restore();
  fs.renameSync(file + '.rotated', file);
  fs.appendFileSync(file, '{"interrupted"');
  await assert.rejects(service.clean(false), /audit/i);
  assert.ok(fs.existsSync(old));
});

test('historical duplicate is protected when a published link has percent-encoded letters', async (t) => {
  const { service, vault, write } = fixture(t);
  const file = write(path.join(vault, '.molio/docling/page.png'), 'image');
  write(path.join(vault, 'wiki/images/fig.png'), 'image');
  write(path.join(vault, 'wiki/INDEX.md'), '[source](../%2em%6Flio/docling/page.png)');
  assert.equal((await service.legacy()).items.length, 0);
  assert.ok(fs.existsSync(file));
});

test('an appended note is protected and unknown logs cannot push a recent run over budget', async (t) => {
  const { root, log } = fixture(t);
  const recent = log(2);
  const mixed = log(0);
  fs.appendFileSync(mixed, 'personal notes\n');
  const audit = new CleanupAudit(root, 'logs', { trigger: 'automatic' });
  audit.write('begin');
  const sweep = new Sweep(Date.now(), () => true, false, undefined, audit);
  await sweepLogs(root, sweep, () => false, logBytes);
  assert.ok(fs.existsSync(recent) && fs.existsSync(mixed));
  const expired = new Sweep(Date.now() + 10 * DAY, () => true, false, undefined, audit);
  await sweepLogs(root, expired, () => false);
  assert.equal(fs.readFileSync(mixed, 'utf8'), logLine + 'personal notes\n');
  assert.ok(!fs.existsSync(recent));
  assert.equal(
    trace(root).find((e) => e.event === 'deleted' && e.file === recent).hash,
    createHash('sha256').update(logLine).digest('hex'),
  );
});
