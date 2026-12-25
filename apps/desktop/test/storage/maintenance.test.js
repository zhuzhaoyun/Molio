import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
const trace = (root) =>
  fs
    .readFileSync(path.join(root, 'storage-audit', 'desktop.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);
import { moveDatabase, installedUpdate, registerDatabaseMove } from '../../src/storage.js';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-transfer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const parent = path.join(root, 'target');
  fs.mkdirSync(parent);
  const db = path.join(root, 'app.sqlite');
  fs.writeFileSync(db, 'fixture data');
  return { root, parent, db };
}

test('migration refuses active files and existing destinations, publishes only verified database', async (t) => {
  const { root, parent, db } = setup(t);
  const wal = db + '-wal';
  fs.writeFileSync(wal, 'in use');
  await assert.rejects(moveDatabase(root, parent), /仍在使用/);
  fs.unlinkSync(wal);
  const dest = path.join(parent, 'Molio-Database');
  fs.mkdirSync(dest);
  await assert.rejects(moveDatabase(root, parent), /EEXIST/);
  fs.rmdirSync(dest);
  assert.ok(fs.existsSync(db));
  assert.equal(await moveDatabase(root, parent), true);
  assert.equal(fs.existsSync(db), false);
  const pointer = JSON.parse(fs.readFileSync(path.join(root, 'database-location.json'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(pointer.dir, 'app.sqlite'), 'utf8'), 'fixture data');
});

test('no migration from other frames, and cancelling native confirmation never stops the backend', async (t) => {
  const { root, parent, db } = setup(t);
  let handler,
    prompts = 0;
  const win = {},
    frame = { url: 'http://localhost:3100/settings' };
  const sender = { mainFrame: frame };
  registerDatabaseMove({
    root,
    base: 'http://localhost:3100',
    appWindows: new Set([win]),
    ipcMain: { handle: (_, cb) => (handler = cb) },
    BrowserWindow: { fromWebContents: () => win },
    app: { isPackaged: true },
    dialog: {
      showOpenDialog: async () => ({ filePaths: [parent] }),
      showMessageBox: async () => {
        prompts++;
        return { response: 0 };
      },
    },
    stop: async () => assert.fail(),
  });
  await handler({ sender, senderFrame: { ...frame } });
  assert.equal(prompts, 0);
  await handler({ sender, senderFrame: frame });
  assert.equal(prompts, 1);
  assert.ok(fs.existsSync(db));
});

test('cleanup leaves a newer Windows installer and unrelated executables untouched', async (t) => {
  const { root } = setup(t);
  const pending = path.join(root, '@moliodesktop-updater', 'pending');
  fs.mkdirSync(pending, { recursive: true });
  const fileName = 'Molio-Setup-0.4.14-windows.exe';
  const installer = path.join(pending, fileName);
  fs.writeFileSync(path.join(pending, 'update-info.json'), JSON.stringify({ fileName }));
  fs.writeFileSync(installer, 'installer');
  fs.writeFileSync(path.join(pending, 'other.exe'), 'other');
  await installedUpdate(root, '0.4.13');
  assert.ok(fs.existsSync(installer));
  await installedUpdate(root, '0.4.14');
  assert.ok(fs.existsSync(installer), 'a name alone cannot verify a pending installer');
  const sha512 = createHash('sha512').update('installer').digest('base64');
  fs.writeFileSync(path.join(pending, 'update-info.json'), JSON.stringify({ fileName, sha512 }));
  fs.writeFileSync(installer, 'different file');
  await installedUpdate(root, '0.4.14');
  assert.ok(fs.existsSync(installer));
  fs.writeFileSync(installer, 'installer');
  await installedUpdate(root, '0.4.14');
  assert.deepEqual(
    trace(root)
      .filter((r) => r.file === installer && ['intent', 'deleted'].includes(r.event))
      .map((r) => r.event),
    ['intent', 'deleted'],
  );
  assert.ok(!fs.existsSync(installer));
  assert.ok(fs.existsSync(path.join(pending, 'other.exe')));
});

test('migration rejects inconsistent locations and vault destinations, keeping originals', async (t) => {
  const { root, parent, db } = setup(t);
  const pointer = path.join(root, 'database-location.json');
  fs.writeFileSync(pointer, JSON.stringify({ dir: root }));
  await assert.rejects(moveDatabase(root, parent), /配置无效/);
  fs.unlinkSync(pointer);
  fs.writeFileSync(path.join(root, 'vaults.json'), JSON.stringify({ vaults: [{ path: parent }] }));
  await assert.rejects(moveDatabase(root, parent), /知识库/);
  assert.ok(fs.existsSync(db));
  assert.ok(!fs.existsSync(path.join(parent, 'Molio-Database')));
});

test('desktop startup and daily maintenance honor opt-out and recover from a failed check', async (t) => {
  const { scheduleMaintenance } = await import('../../src/storage.js');
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let enabled = false,
    online = true,
    cache = 300,
    clears = 0,
    prunes = 0,
    failures = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (!online) throw new Error('offline');
    return { ok: true, json: async () => ({ enabled }) };
  });
  const { root } = setup(t);
  scheduleMaintenance({
    auditRoot: root,
    base: 'http://localhost:3100',
    version: 'test',
    log: () => failures++,
    prune: async () => {
      prunes++;
    },
    session: {
      getCacheSize: async () => cache * 1024 ** 2,
      clearCache: async () => {
        clears++;
        cache = 0;
      },
    },
  });
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await tick(30000);
  assert.equal(prunes, 0);
  assert.equal(clears, 0);
  enabled = true;
  online = false;
  await tick(86400000);
  assert.equal(failures, 1);
  assert.equal(prunes, 0);
  online = true;
  await tick(86400000);
  assert.equal(prunes, 1);
  assert.equal(clears, 1);
  await tick(86400000);
  assert.equal(prunes, 2);
  assert.ok(trace(root).some((r) => r.trigger === 'daily'));
  assert.ok(trace(root).some((r) => r.event === 'cleared' && r.bytes === 300 * 1024 ** 2));
  assert.equal(clears, 1);
});

test('migration rolls back a failed checksum and leaves its destination reusable', async (t) => {
  const { root, parent, db } = setup(t);
  const copy = fs.promises.copyFile;
  const mock = t.mock.method(fs.promises, 'copyFile', async (...args) => {
    await copy(...args);
    fs.writeFileSync(args[1], 'corrupt');
  });
  await assert.rejects(moveDatabase(root, parent), /校验失败/);
  assert.equal(fs.readFileSync(db, 'utf8'), 'fixture data');
  assert.ok(!fs.existsSync(path.join(root, 'database-location.json')));
  mock.mock.restore();
  assert.equal(await moveDatabase(root, parent), true);
});

test('desktop storage IPC measures actual cache bytes, restricts actions and protects subframes', async (t) => {
  const { registerStorageActions } = await import('../../src/storage.js');
  let handler,
    cache = 109,
    views = 0;
  const win = {},
    frame = { url: 'http://localhost:3100/settings' },
    sender = { mainFrame: frame };
  const { root } = setup(t);
  win.id = 7;
  let account = 'test-user';
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'http://localhost:3100/api/auth/status');
    return {
      ok: true,
      json: async () => ({
        loggedIn: !!account,
        user: { id: account, email: 'never.log@example.com' },
        stale: true,
      }),
    };
  });
  registerStorageActions({
    auditRoot: root,
    base: 'http://localhost:3100',
    appWindows: new Set([win]),
    ipcMain: { handle: (_, cb) => (handler = cb) },
    BrowserWindow: { fromWebContents: () => win },
    session: {
      getCacheSize: async () => cache,
      clearCache: async () => {
        cache = 9;
      },
    },
    showHistory: async () => {
      views++;
    },
  });
  const run = (action) => handler({ sender, senderFrame: frame }, action);
  await assert.rejects(handler({ sender, senderFrame: { ...frame } }, 'clear'));
  await assert.rejects(run('../delete'));
  assert.equal(await run('size'), 109);
  const relatedId = randomUUID();
  assert.equal(await handler({ sender, senderFrame: frame }, 'clear', relatedId), 100);
  const events = trace(root);
  assert.equal(events[0].windowId, 7);
  assert.equal(events[0].relatedId, relatedId);
  assert.equal(events[0].sessionUserId, 'test-user');
  assert.deepEqual(
    events.map((r) => r.event),
    ['begin', 'intent', 'cleared', 'completed'],
  );
  assert.equal(events[0].sessionStale, true);
  assert.doesNotMatch(JSON.stringify(events), /never.log/);
  account = null;
  cache = 109;
  const released = await Promise.all([run('clear'), run('clear')]);
  assert.equal(released[0] + released[1], 100);
  const manual = trace(root).filter((e) => e.event === 'begin');
  assert.equal(manual.length, 3);
  assert.equal(manual[1].sessionUserId, null);
  assert.notEqual(manual[1].id, manual[2].id);
  fs.renameSync(path.join(root, 'storage-audit'), path.join(root, 'saved'));
  fs.writeFileSync(path.join(root, 'storage-audit'), 'keep');
  cache = 80;
  await assert.rejects(run('clear'), /STORAGE_AUDIT_UNAVAILABLE/);
  assert.equal(cache, 80);
  await run('history');
  assert.equal(views, 1);
});

test('migration records the original, verified destination and result, or stops before a blocked audit', async (t) => {
  const { root, parent, db } = setup(t);
  const auditDir = path.join(root, 'storage-audit');
  fs.writeFileSync(auditDir, 'existing');
  await assert.rejects(moveDatabase(root, parent), /STORAGE_AUDIT_UNAVAILABLE/);
  assert.equal(fs.readFileSync(db, 'utf8'), 'fixture data');
  assert.ok(!fs.existsSync(path.join(root, 'database-location.json')));
  fs.renameSync(auditDir, auditDir + '.saved');
  assert.equal(await moveDatabase(root, parent), true);
  assertMigrationAudit(root, parent, db);
});

test('migration through a directory alias records the actual database location', async (t) => {
  const { root, parent, db } = setup(t);
  const alias = path.join(root, 'target-alias');
  fs.symlinkSync(parent, alias, 'junction');
  assert.equal(await moveDatabase(root, alias), true);
  assertMigrationAudit(root, parent, db);
});

function assertMigrationAudit(root, parent, db) {
  // The pointer and audit use the resolved destination, even when TMPDIR
  // itself is an alias (e.g. /var on macOS). The source keeps its input path.
  const dir = path.join(fs.realpathSync(parent), 'Molio-Database');
  const pointer = JSON.parse(fs.readFileSync(path.join(root, 'database-location.json'), 'utf8'));
  assert.equal(pointer.dir, dir);
  const kept = path.join(dir, 'app.sqlite');
  const events = trace(root);
  const intent = events.find((e) => e.event === 'intent' && e.action === 'remove-previous-database');
  const deleted = events.find((e) => e.event === 'deleted');
  assert.ok(intent && deleted && intent.seq < deleted.seq);
  assert.equal(intent.id, deleted.id);
  for (const entry of [intent, deleted]) {
    assert.equal(entry.file, db);
    assert.equal(entry.kept, kept);
  }
  assert.equal(fs.existsSync(db), false);
  assert.equal(fs.readFileSync(kept, 'utf8'), 'fixture data');
}

test('an audit failure after database removal still reports the published location as authoritative', async (t) => {
  const { root, parent, db } = setup(t);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, data, ...options) => {
    if (typeof file === 'number' && data.includes('"event":"deleted"')) throw Error('full');
    return write(file, data, ...options);
  });
  await assert.rejects(moveDatabase(root, parent), { databaseSwitched: true });
  const { dir } = JSON.parse(fs.readFileSync(path.join(root, 'database-location.json'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(dir, 'app.sqlite'), 'utf8'), 'fixture data');
  assert.ok(!fs.existsSync(db));
  const last = trace(root).at(-1);
  assert.equal(last.action, 'remove-previous-database');
  assert.equal(last.event, 'intent');
});
