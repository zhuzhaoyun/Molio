import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerFileReview } from '../src/file-review-ipc.js';

test('trusted window, persisted turn, native approval and restore are all required', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'molio-ipc-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const writeSession = randomUUID();
  const lock = path.join(tmpdir(), 'molio-write-' + writeSession);
  const root = path.join(dir, 'vault');
  await mkdir(root);
  const target = path.join(root, 'notes.md');
  await writeFile(target, 'old');
  const handlers = {};
  const notifications = [];
  const windowStub = () => ({ webContents: { getURL: () => base + '/knowledge',
    send: (...args) => notifications.push(args) } });
  const win = windowStub();
  let readOnly = false;
  let approved = false,
    turns = 0;
  const base = 'http://localhost:3100';
  const sender = { once() {}, id: 12, mainFrame: { url: base + '/knowledge' } };
  const event = { sender, senderFrame: sender.mainFrame };
  const raw = '[{"op":"write","path":"notes.md","content":"draft"}]\n';
  const message = { id: 'm', runId: 'r', role: 'assistant', content: '草稿\n```molio-files\n' + raw + '```' };
  t.mock.method(globalThis, 'fetch', async (url) =>
    Response.json(
      url.endsWith('/vaults')
        ? { writeSession, vaults: [{ id: 'v', path: root }] }
        : url.endsWith('/messages')
          ? { messages: [message] }
          : { vaultId: 'v' },
    ),
  );
  registerFileReview({
    isReadOnly: () => readOnly,
    ipcMain: { handle: (k, v) => (handlers[k] = v) },
    BrowserWindow: { fromWebContents: () => win },
    appWindows: new Set([win, windowStub()]),
    base,
    origin: () => base,
    storage: path.join(dir, 'store'),
    dialog: {
      showMessageBox: async (_, opts) => {
        turns++;
        if (opts.title !== 'Molio · 恢复文件') {
          assert.equal(opts.title, 'Molio · AI 文件草稿');
          assert.match(opts.detail, /仅适用于所选草稿，不改变运行时权限/);
        }
        assert.equal(opts.defaultId, 0);
        return { response: approved ? 1 : 0 };
      },
    },
  });
  const preview = handlers['file-review:preview'];
  const decide = handlers['file-review:decide'];
  await assert.rejects(preview({ ...event, senderFrame: {} }, 'c', raw));
  await assert.rejects(preview(event, 'c', '[]'));
  const p = await preview(event, 'c', raw);
  assert.equal(await decide(event, p.id, [0]), null);
  assert.equal(await readFile(target, 'utf8'), 'old');
  await assert.rejects(decide(event, p.id, [0]));
  const locked = await preview(event, 'c', raw);
  readOnly = true;
  await assert.rejects(decide(event, locked.id, [0]), /禁止执行 AI 文件草稿.*不改变运行时权限/);
  await assert.rejects(preview(event, 'c', raw), /禁止执行 AI 文件草稿.*不改变运行时权限/);
  readOnly = false;
  assert.deepEqual(notifications, []);
  const exact = message.content;
  message.content += '\n这是后续说明。';
  await assert.rejects(preview(event, 'c', raw.replace('draft', 'forged')));
  message.content += '\n' + exact;
  await assert.rejects(preview(event, 'c', raw));
  message.content = exact + '\n这是后续说明。';
  approved = true;
  const busy = await preview(event, 'c', raw);
  await mkdir(lock);
  try {
    await assert.rejects(decide(event, busy.id, [0]), /保存/);
    assert.equal(await readFile(target, 'utf8'), 'old');
    assert.deepEqual(notifications, []);
  } finally {
    await rm(lock, {recursive: true});
  }
  const q = await preview(event, 'c', raw);
  const batch = await decide(event, q.id, [0]);
  assert.equal(await readFile(target, 'utf8'), 'draft');
  readOnly = true;
  await handlers['file-review:restore'](event, batch.id);
  assert.equal(await readFile(target, 'utf8'), 'old');
  assert.equal(turns, 4);
  assert.equal(existsSync(lock), false);
  assert.deepEqual(notifications, Array(4).fill(['file-review:changed', 'v']));
});

test('batch and folder removals require native scope acknowledgement and restore only the approved group', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'molio-ipc-delete-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'vault');
  const file = (name) => path.join(root, name);
  await mkdir(file('merged/sub/empty'), { recursive: true });
  const names = ['merged/1.md', 'merged/sub/2.md', 'manifest.json', 'other.md'];
  for (const name of names) await writeFile(file(name), name);
  async function intact() {
    for (const name of names) assert.equal(await readFile(file(name), 'utf8'), name);
    assert.ok(existsSync(file('merged/sub/empty')));
  }
  const base = 'http://localhost:3100';
  const sender = { id: 1, mainFrame: { url: base + '/knowledge' }, once() {} };
  const event = { sender, senderFrame: sender.mainFrame };
  const win = { webContents: { getURL: () => base, send() {} } };
  const writeSession = randomUUID();
  const raw = JSON.stringify(['merged', 'manifest.json', 'other.md'].map(path => ({ op: 'remove', path }))) + '\n';
  const message = { id: 'm', runId: 'r', role: 'assistant', content: '```molio-files\n' + raw + '```' };
  t.mock.method(globalThis, 'fetch', async url => Response.json(
    url.endsWith('/vaults') ? { writeSession, vaults: [{ id: 'v', path: root }] }
      : url.endsWith('/messages') ? { messages: [message] } : { vaultId: 'v' },
  ));
  const handlers = {};
  const prompts = [];
  let reply;
  registerFileReview({
    ipcMain: { handle: (k, fn) => { handlers[k] = fn; } },
    BrowserWindow: { fromWebContents: () => win }, appWindows: new Set([win]),
    base, origin: () => base, storage: path.join(dir, 'history'),
    dialog: { showMessageBox: async (_, opts) => {
      assert.equal(opts.defaultId, 0);
      assert.equal(opts.cancelId, 0);
      prompts.push(opts);
      return reply();
    } },
  });
  const preview = () => handlers['file-review:preview'](event, 'c', raw);
  const decide = (p, indexes) => handlers['file-review:decide'](event, p.id, indexes);
  const restore = id => handlers['file-review:restore'](event, id);
  const p = await preview();
  await intact();
  assert.equal(await decide(p, []), null);
  assert.equal(prompts.length, 0);
  await intact();

  reply = () => ({ response: 1, checkboxChecked: false });
  await assert.rejects(decide(await preview(), [1, 2]), /勾选/);
  assert.equal(prompts.at(-1).checkboxChecked, false);
  assert.match(prompts.at(-1).checkboxLabel, /2 个文件/);
  await intact();
  reply = () => ({ response: 1 });
  await assert.rejects(decide(await preview(), [0]), /勾选/);
  assert.match(prompts.at(-1).checkboxLabel, /3 个文件夹/);
  await intact();
  reply = () => ({ response: 0, checkboxChecked: true });
  assert.equal(await decide(await preview(), [0, 1]), null);
  await intact();

  reply = async () => {
    await writeFile(file('merged/new.md'), 'later');
    return { response: 1, checkboxChecked: true };
  };
  await assert.rejects(decide(await preview(), [0, 1]), /变化/);
  await intact();
  assert.equal(await readFile(file('merged/new.md'), 'utf8'), 'later');

  reply = () => ({ response: 1, checkboxChecked: true });
  const updated = await preview();
  assert.deepEqual(updated.groups[0].directories, ['merged', 'merged/sub', 'merged/sub/empty']);
  const batch = await decide(updated, [0]);
  assert.equal(batch.count, 3);
  assert.equal(existsSync(file('merged')), false);
  assert.equal(await readFile(file('manifest.json'), 'utf8'), 'manifest.json');
  assert.equal(await readFile(file('other.md'), 'utf8'), 'other.md');
  reply = () => ({ response: 0 });
  assert.equal(await restore(batch.id), null);
  assert.equal(existsSync(file('merged')), false);
  reply = () => ({ response: 1 });
  await restore(batch.id);
  await intact();
  assert.equal(await readFile(file('merged/new.md'), 'utf8'), 'later');
  message.id = 'next';
  reply = () => ({ response: 1, checkboxChecked: true });
  const pair = await decide(await preview(), [1, 2]);
  assert.equal(existsSync(file('manifest.json')), false);
  assert.equal(existsSync(file('other.md')), false);
  assert.equal(await readFile(file('merged/sub/2.md'), 'utf8'), 'merged/sub/2.md');
  await restore(pair.id);
  await intact();
});
