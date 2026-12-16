import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerFileReview } from '../src/file-review-ipc.js';

test('trusted window, persisted turn, native approval and restore are all required', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'molio-ipc-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'vault');
  await mkdir(root);
  const target = path.join(root, 'notes.md');
  await writeFile(target, 'old');
  const handlers = {};
  const win = {};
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
        ? { vaults: [{ id: 'v', path: root }] }
        : url.endsWith('/messages')
          ? { messages: [message] }
          : { vaultId: 'v' },
    ),
  );
  registerFileReview({
    isReadOnly: () => readOnly,
    ipcMain: { handle: (k, v) => (handlers[k] = v) },
    BrowserWindow: { fromWebContents: () => win },
    appWindows: new Set([win]),
    base,
    origin: () => base,
    storage: path.join(dir, 'store'),
    dialog: {
      showMessageBox: async (_, opts) => {
        turns++;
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
  await assert.rejects(decide(event, locked.id, [0]), /只读/);
  await assert.rejects(preview(event, 'c', raw), /只读/);
  readOnly = false;
  const q = await preview(event, 'c', raw);
  approved = true;
  const batch = await decide(event, q.id, [0]);
  assert.equal(await readFile(target, 'utf8'), 'draft');
  readOnly = true;
  await handlers['file-review:restore'](event, batch.id);
  assert.equal(await readFile(target, 'utf8'), 'old');
  assert.equal(turns, 3);
});
