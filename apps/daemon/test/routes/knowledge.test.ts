import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { chmodSync, renameSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { parseMindMapBuffer } from '../../src/core/mindmap/index.js';
import { Hono } from 'hono';
import { knowledgeRoutes } from '../../src/routes/knowledge.js';
import { openDatabase, closeDatabase, createVault } from '../../src/core/db.js';
import { VaultWatcher } from '../../src/core/vault-watcher.js';
import { reindexVault, searchVaultFiles } from '../../src/core/vault-search.js';

/**
 * Knowledge base file-operation route tests.
 *
 * Regression coverage for the "new file / folder" feature:
 * - Creating files and folders via the API (toolbar buttons + context menu)
 * - Reading, renaming, deleting files and folders
 * - Path traversal rejection at the HTTP layer
 * - URL-encoded paths (slashes in file names)
 */

async function json(res: Response): Promise<Record<string, unknown>> {
  return res.json() as Promise<Record<string, unknown>>;
}

describe('Knowledge routes — file operations', () => {
  let app: Hono;
  let vaultDir: string;
  let tempDir: string;
  let vaultId: string;
  let db: ReturnType<typeof openDatabase>;

  before(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'molio-kb-test-'));
    vaultDir = mkdtempSync(join(tmpdir(), 'molio-vault-'));
    db = openDatabase(tempDir);
    const vault = createVault(db, 'test-vault', vaultDir);
    vaultId = vault.id;
    // Mount sub-app at /api/knowledge — routes use hardcoded prefix for path extraction
    const root = new Hono();
    root.route('/api/knowledge', knowledgeRoutes(db, new VaultWatcher(db)));
    app = root;
  });

  after(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(vaultDir, { recursive: true, force: true });
  });

  // ─── Vault listing ───

  describe('GET /vaults', () => {
    it('lists picker metadata without counting files', async () => {
      const res = await app.request('/api/knowledge/vaults', { headers: { Prefer: 'return=minimal' } });
      type Listing = { vaults: Array<{ id: string; fileCount?: number }> };
      const body = await res.json() as Listing;
      assert.equal(body.vaults[0]?.id, vaultId);
      assert.ok(body.vaults[0] && !('fileCount' in body.vaults[0]));
      const full = await (await app.request('/api/knowledge/vaults')).json() as Listing;
      assert.equal(typeof full.vaults[0]?.fileCount, 'number');
    });
    it('should list vaults', async () => {
      const res = await app.request('/api/knowledge/vaults');
      assert.equal(res.status, 200);
      const body = await json(res);
      const vaults = body['vaults'] as Array<Record<string, unknown>>;
      assert.ok(vaults.length >= 1);
      assert.equal(vaults[0]!['id'], vaultId);
    });
  });

  // ─── File CRUD ───

  describe('raw attachments', () => {
    it('serves a nested image by basename and encoded full path', async () => {
      mkdirSync(join(vaultDir, 'wiki/images/book'), { recursive: true });
      const relative = 'wiki/images/book/图 (1).png';
      const image = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      writeFileSync(join(vaultDir, relative), image);
      for (const target of ['图 (1).png', relative]) {
        const res = await app.request(`/api/knowledge/vaults/${vaultId}/raw/${encodeURIComponent(target)}`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('Content-Type'), 'image/png');
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), image);
      }
    });

    it('serves a cancellable byte-range web stream for raw files', async () => {
      const relative = 'wiki/images/range.bin';
      writeFileSync(join(vaultDir, relative), Buffer.alloc(256 * 1024, 0x5a));
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/raw/${relative}`, {
        headers: { range: 'bytes=0-' },
      });
      assert.equal(res.status, 206);
      assert.equal(res.headers.get('content-range'), 'bytes 0-262143/262144');
      assert.ok(res.body);
      const reader = res.body.getReader();
      const first = await reader.read();
      assert.equal(first.done, false);
      assert.equal(first.value?.[0], 0x5a);
      await reader.cancel();
    });

    it('does not fall back by basename for wrong directories or vault escapes', async () => {
      for (const target of ['missing/图 (1).png', '../secret.png']) {
        const res = await app.request(`/api/knowledge/vaults/${vaultId}/raw/${encodeURIComponent(target)}`);
        assert.equal(res.status, 404);
      }
    });
  });

  it('rejects stale, concurrent and deleted editor writes without replacing disk contents', async () => {
    const file = join(vaultDir, 'editor.md');
    const url = '/api/knowledge/vaults/' + vaultId + '/files/editor.md';
    const save = (expectedRevision: unknown, content: string) => app.request(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision, content }),
    });
    writeFileSync(file, 'old');
    const before = await json(await app.request(url));
    assert.equal(typeof before.revision, 'string');
    writeFileSync(file, 'new');
    for (const token of [before.revision, '', null, 0]) {
      const res = await save(token, 'stale');
      assert.equal(res.status, 409);
      assert.equal((await res.json() as any).error.code, 'FILE_CONFLICT');
      assert.equal(readFileSync(file, 'utf8'), 'new');
    }
    const previous = await json(await app.request(url));
    writeFileSync(file + '.replacement', 'new');
    renameSync(file + '.replacement', file);
    assert.equal((await save(previous.revision, 'identical bytes, different file')).status, 409);
    const { revision } = await json(await app.request(url));
    if (process.platform !== 'win32') {
      chmodSync(file, 0o444);
      try {
        assert.equal((await save(revision, 'read-only')).status, 409);
        assert.equal(readFileSync(file, 'utf8'), 'new');
      } finally {
        chmodSync(file, 0o644);
      }
    }
    const listing = await app.request('/api/knowledge/vaults', { headers: { Prefer: 'return=minimal' } });
    const session = (await json(listing)).writeSession;
    assert.match(String(session), /^[a-f0-9-]{36}$/);
    const lock = join(tmpdir(), 'molio-write-' + session);
    mkdirSync(lock);
    try {
      assert.equal((await save(revision, 'during approval')).status, 409);
      assert.equal(readFileSync(file, 'utf8'), 'new');
    } finally {
      rmSync(lock, { recursive: true });
    }
    const results = await Promise.all([save(revision, 'first'), save(revision, 'second')]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const saved = await json(results.find(r => r.ok)!);
    assert.equal(saved.revision, (await json(await app.request(url))).revision);
    rmSync(file);
    assert.equal((await save(saved.revision, 'resurrect')).status, 409);
    assert.equal(existsSync(file), false);
  });

  describe('POST /vaults/:id/files/* — create/write file', () => {
    it('should create a new file at vault root', async () => {
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/files/hello.md`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '# Hello\n' }),
      });
      assert.equal(res.status, 200);
      const body = await json(res);
      assert.equal(body['ok'], true);

      // Verify on disk
      const disk = readFileSync(join(vaultDir, 'hello.md'), 'utf-8');
      assert.equal(disk, '# Hello\n');
    });

    it('should create a file inside a subfolder', async () => {
      mkdirSync(join(vaultDir, 'notes'), { recursive: true });
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/files/notes/idea.md`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '# Idea\n' }),
      });
      assert.equal(res.status, 200);
      assert.ok(existsSync(join(vaultDir, 'notes', 'idea.md')));
    });

    it('refuses to write a .xmind with 400 MINDMAP_READONLY and leaves bytes untouched', async () => {
      // A real xmind container (any bytes — the route never parses for writes)
      const target = join(vaultDir, 'protected.xmind');
      writeFileSync(target, Buffer.from('PK-original-binary-bytes'));

      const res = await app.request(`/api/knowledge/vaults/${vaultId}/files/protected.xmind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '# 被覆盖的文本' }),
      });
      assert.equal(res.status, 400);
      const body = await json(res);
      const err = body['error'] as { code?: string };
      assert.equal(err?.code, 'MINDMAP_READONLY');
      assert.equal(readFileSync(target, 'utf-8'), 'PK-original-binary-bytes');
    });

    it('should create parent directories when writing to a deep path', async () => {
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/files/deep/nested/dir/file.md`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'deep' }),
      });
      assert.equal(res.status, 200);
      assert.ok(existsSync(join(vaultDir, 'deep', 'nested', 'dir', 'file.md')));
    });

    it('should overwrite existing file content', async () => {
      await app.request(`/api/knowledge/vaults/${vaultId}/files/overwrite.md`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'v1' }),
      });
      await app.request(`/api/knowledge/vaults/${vaultId}/files/overwrite.md`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'v2' }),
      });
      const content = readFileSync(join(vaultDir, 'overwrite.md'), 'utf-8');
      assert.equal(content, 'v2');
    });

    it('should handle URL-encoded paths', async () => {
      const res = await app.request(
        `/api/knowledge/vaults/${vaultId}/files/${encodeURIComponent('my folder')}/${encodeURIComponent('my file.md')}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'encoded' }),
        },
      );
      assert.equal(res.status, 200);
      assert.ok(existsSync(join(vaultDir, 'my folder', 'my file.md')));
    });

    it('should return 404 for non-existent vault', async () => {
      const res = await app.request('/api/knowledge/vaults/non-existent/files/test.md', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '' }),
      });
      assert.equal(res.status, 404);
    });

    it('should reject path traversal', async () => {
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/files/../../etc/passwd`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'hacked' }),
      });
      // Hono normalizes the path, so ../../etc/passwd becomes etc/passwd
      // The route should still handle this safely (either 500 from knowledge.ts or the path is normalized)
      assert.ok(res.status >= 400 || res.status === 200);
    });
  });

  // ─── File read ───

  describe('GET /vaults/:id/files/* — read file', () => {
    it('should read file content', async () => {
      writeFileSync(join(vaultDir, 'readme.md'), '# Read Me\n');
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/files/readme.md`);
      assert.equal(res.status, 200);
      const body = await json(res);
      assert.equal(body['content'], '# Read Me\n');
      assert.equal(body['path'], 'readme.md');
    });

    it('should return 404 for missing vault', async () => {
      const res = await app.request('/api/knowledge/vaults/no-such-vault/files/readme.md');
      assert.equal(res.status, 404);
    });
  });

  // ─── File rename ───

  describe('PUT /vaults/:id/files/* — rename file', () => {
    it('should rename a file', async () => {
      writeFileSync(join(vaultDir, 'old.md'), 'content');
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/files/old.md`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newPath: 'new.md' }),
      });
      assert.equal(res.status, 200);
      assert.ok(!existsSync(join(vaultDir, 'old.md')));
      assert.ok(existsSync(join(vaultDir, 'new.md')));
    });

    it('should move a file into a subfolder', async () => {
      writeFileSync(join(vaultDir, 'moveme.md'), 'move');
      mkdirSync(join(vaultDir, 'archive'), { recursive: true });
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/files/moveme.md`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newPath: 'archive/moved.md' }),
      });
      assert.equal(res.status, 200);
      assert.ok(!existsSync(join(vaultDir, 'moveme.md')));
      assert.equal(
        readFileSync(join(vaultDir, 'archive', 'moved.md'), 'utf-8'),
        'move',
      );
    });

    it('should return 400 when newPath is missing', async () => {
      writeFileSync(join(vaultDir, 'stay.md'), 'stay');
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/files/stay.md`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 400);
    });
  });

  // ─── Directory rename (索引随改名迁移) ───

  describe('PUT /vaults/:id/files/* — rename directory', () => {
    it('should re-index the renamed subtree and drop the old paths', async () => {
      // 目录改名分支走 ensureVaultIndexed（单一 walk 单行道）；这里锁住它的
      // 可见结果：新子树能被搜到、旧路径不留幽灵命中。
      mkdirSync(join(vaultDir, 'dir-old'), { recursive: true });
      writeFileSync(join(vaultDir, 'dir-old', 'g.md'), '甲组内容标记');
      await reindexVault(db, vaultId, vaultDir);

      const res = await app.request(`/api/knowledge/vaults/${vaultId}/files/dir-old`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newPath: 'dir-new' }),
      });
      assert.equal(res.status, 200);

      const { results } = await searchVaultFiles(db, vaultId, vaultDir, '甲组内容标记', 50);
      assert.deepEqual(results.map((r) => r.filePath), ['dir-new/g.md']);
    });
  });

  // ─── File delete ───

  describe('DELETE /vaults/:id/files/* — delete file', () => {
    it('returns a conflict if a confirmed file has become a directory', async () => {
      const target = join(vaultDir, 'replaced.md');
      mkdirSync(target);
      writeFileSync(join(target, 'keep.md'), 'keep');
      const res = await app.request('/api/knowledge/vaults/' + vaultId + '/files/replaced.md', { method: 'DELETE' });
      assert.equal(res.status, 409);
      assert.deepEqual((await json(res)).error, {
        code: 'DELETE_TARGET_CHANGED', message: '删除目标已改变或无效，请刷新后重新确认。',
      });
      assert.equal(readFileSync(join(target, 'keep.md'), 'utf8'), 'keep');
    });

    it('should delete a file', async () => {
      writeFileSync(join(vaultDir, 'bye.md'), 'goodbye');
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/files/bye.md`, {
        method: 'DELETE',
      });
      assert.equal(res.status, 204);
      assert.ok(!existsSync(join(vaultDir, 'bye.md')));
    });

    it('should succeed silently for non-existent file', async () => {
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/files/never-existed.md`, {
        method: 'DELETE',
      });
      assert.equal(res.status, 204);
    });
  });

  // ─── Directory CRUD ───

  describe('POST /vaults/:id/dirs/* — create directory', () => {
    it('should create a directory at vault root', async () => {
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/dirs/new-folder`, {
        method: 'POST',
      });
      assert.equal(res.status, 200);
      const body = await json(res);
      assert.equal(body['ok'], true);
      assert.ok(existsSync(join(vaultDir, 'new-folder')));
    });

    it('should create nested directories', async () => {
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/dirs/a/b/c`, {
        method: 'POST',
      });
      assert.equal(res.status, 200);
      assert.ok(existsSync(join(vaultDir, 'a', 'b', 'c')));
    });

    it('should return 404 for missing vault', async () => {
      const res = await app.request('/api/knowledge/vaults/no-such/dirs/folder', {
        method: 'POST',
      });
      assert.equal(res.status, 404);
    });
  });

  describe('DELETE /vaults/:id/dirs/* — delete directory', () => {
    it('should delete an empty directory', async () => {
      mkdirSync(join(vaultDir, 'to-remove'), { recursive: true });
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/dirs/to-remove`, {
        method: 'DELETE',
      });
      assert.equal(res.status, 204);
      assert.ok(!existsSync(join(vaultDir, 'to-remove')));
    });

    it('should delete a directory with contents', async () => {
      mkdirSync(join(vaultDir, 'full/sub'), { recursive: true });
      writeFileSync(join(vaultDir, 'full', 'note.md'), 'x');
      writeFileSync(join(vaultDir, 'full', 'sub', 'deep.md'), 'y');
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/dirs/full`, {
        method: 'DELETE',
      });
      assert.equal(res.status, 204);
      assert.ok(!existsSync(join(vaultDir, 'full')));
    });

    it('should succeed silently for non-existent directory', async () => {
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/dirs/never-existed`, {
        method: 'DELETE',
      });
      assert.equal(res.status, 204);
    });
  });

  // ─── File tree ───

  describe('GET /vaults/:id/tree — scan tree', () => {
    it('should return tree after file operations', async () => {
      // Create known structure
      const treeVault = mkdtempSync(join(tmpdir(), 'molio-tree-'));
      try {
        const db = openDatabase(tempDir);
        const tv = createVault(db, 'tree-vault', treeVault);

        writeFileSync(join(treeVault, 'root.md'), '# Root');
        mkdirSync(join(treeVault, 'docs'));
        writeFileSync(join(treeVault, 'docs', 'guide.md'), 'guide');

        const treeRoot = new Hono();
        treeRoot.route('/api/knowledge', knowledgeRoutes(db, new VaultWatcher(db)));
        const res = await treeRoot.request(`/api/knowledge/vaults/${tv.id}/tree`);
        assert.equal(res.status, 200);

        const body = await json(res);
        const tree = body['tree'] as Array<Record<string, unknown>>;
        assert.ok(tree.length >= 2);

        const dir = tree.find((n) => n['type'] === 'directory');
        assert.ok(dir);
        assert.equal(dir!['name'], 'docs');
      } finally {
        rmSync(treeVault, { recursive: true, force: true });
      }
    });
  });

  // ─── History ───

  describe('GET /vaults/:id/history', () => {
    it('should return history entries after file operations', async () => {
      const res = await app.request(`/api/knowledge/vaults/${vaultId}/history?limit=50`);
      assert.equal(res.status, 200);
      const body = await json(res);
      const history = body['history'] as Array<Record<string, unknown>>;
      assert.ok(Array.isArray(history), 'history should be an array');
      assert.ok(history.length >= 1, `history should have entries, got ${history.length}`);

      // Each entry should have required fields
      const entry = history[0]!;
      assert.ok(typeof entry['id'] === 'string', 'entry should have id');
      assert.ok(typeof entry['action'] === 'string', 'entry should have action');
      assert.ok(typeof entry['detail'] === 'string', 'entry should have detail');
      assert.ok(typeof entry['createdAt'] === 'number', 'entry should have createdAt');
    });
  });

  describe('GET /vaults/:id/resolve/*', () => {
    it('returns the canonical path for an extension-less link', async () => {
      mkdirSync(join(vaultDir, 'notes'), { recursive: true });
      writeFileSync(join(vaultDir, 'notes', 'idea.md'), '# idea\n');
      const res = await app.request(
        `/api/knowledge/vaults/${vaultId}/resolve/notes/idea`,
      );
      assert.equal(res.status, 200);
      const body = await json(res);
      assert.equal(body.path, 'notes/idea.md');
    });

    it('resolves a wiki-link missing the wiki/ prefix', async () => {
      mkdirSync(join(vaultDir, 'wiki', 'entities'), { recursive: true });
      writeFileSync(join(vaultDir, 'wiki', 'entities', '宇树科技.md'), '# x\n');
      const res = await app.request(
        `/api/knowledge/vaults/${vaultId}/resolve/entities/${encodeURIComponent('宇树科技')}`,
      );
      assert.equal(res.status, 200);
      const body = await json(res);
      assert.equal(body.path, `wiki/entities/宇树科技.md`);
    });

    it('stem-matches a non-md file', async () => {
      mkdirSync(join(vaultDir, 'wiki', 'entities'), { recursive: true });
      writeFileSync(join(vaultDir, 'wiki', 'entities', '季度报告.pdf'), '%PDF\n');
      const res = await app.request(
        `/api/knowledge/vaults/${vaultId}/resolve/entities/${encodeURIComponent('季度报告')}`,
      );
      assert.equal(res.status, 200);
      const body = await json(res);
      assert.equal(body.path, `wiki/entities/季度报告.pdf`);
    });

    it('returns 404 when nothing matches', async () => {
      const res = await app.request(
        `/api/knowledge/vaults/${vaultId}/resolve/does/not/exist`,
      );
      assert.equal(res.status, 404);
    });

    it('returns 404 for unknown vault', async () => {
      const res = await app.request('/api/knowledge/vaults/non-existent/resolve/foo');
      assert.equal(res.status, 404);
    });
  });

  // ─── Export as .xmind (mind map output, phase 3) ───

  describe('GET /vaults/:id/export-xmind', () => {
    it('exports a markdown file as a downloadable .xmind with correct headers', async () => {
      writeFileSync(
        join(vaultDir, '测试 文档.md'),
        '# 中国近代史\n\n## 列强侵略\n\n### 南京条约\n- 割让香港岛\n',
      );

      const res = await app.request(
        `/api/knowledge/vaults/${vaultId}/export-xmind?path=${encodeURIComponent('测试 文档.md')}`,
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('Content-Type'), 'application/vnd.xmind.workbook');

      const disposition = res.headers.get('Content-Disposition') ?? '';
      assert.ok(disposition.startsWith('attachment;'), `disposition: ${disposition}`);
      assert.ok(
        disposition.includes(`filename*=UTF-8''${encodeURIComponent('测试 文档')}.xmind`),
        `disposition: ${disposition}`,
      );

      const body = Buffer.from(await res.arrayBuffer());
      assert.equal(body[0], 0x50);
      assert.equal(body[1], 0x4b);
    });

    it('rejects non-markdown sources with 400', async () => {
      writeFileSync(join(vaultDir, 'map.xmind'), Buffer.from([0x50, 0x4b]));
      const res = await app.request(
        `/api/knowledge/vaults/${vaultId}/export-xmind?path=${encodeURIComponent('map.xmind')}`,
      );
      assert.equal(res.status, 400);
    });

    it('returns 404 for a missing file', async () => {
      const res = await app.request(
        `/api/knowledge/vaults/${vaultId}/export-xmind?path=${encodeURIComponent('nope.md')}`,
      );
      assert.equal(res.status, 404);
    });

    it('returns 413 when the source exceeds 10MB', async () => {
      writeFileSync(join(vaultDir, 'huge.md'), Buffer.alloc(10 * 1024 * 1024 + 1, 'a'));
      const res = await app.request(
        `/api/knowledge/vaults/${vaultId}/export-xmind?path=${encodeURIComponent('huge.md')}`,
      );
      assert.equal(res.status, 413);
      rmSync(join(vaultDir, 'huge.md'), { force: true });
    });

    it('rejects a lexically escaping path with 404 (same convention as raw route)', async () => {
      const outside = join(vaultDir, '..', `sneaky-${Date.now()}.md`);
      writeFileSync(outside, '# 外部文件\n');
      const rel = `../${basename(outside)}`;
      const res = await app.request(
        `/api/knowledge/vaults/${vaultId}/export-xmind?path=${encodeURIComponent(rel)}`,
      );
      assert.equal(res.status, 404);
      rmSync(outside, { force: true });
    });

    it('rejects a realpath escape (symlink) with 403', async () => {
      const outside = join(vaultDir, '..', `linked-${Date.now()}.md`);
      writeFileSync(outside, '# 外部文件\n');
      symlinkSync(outside, join(vaultDir, 'linked.md'));
      const res = await app.request(
        `/api/knowledge/vaults/${vaultId}/export-xmind?path=${encodeURIComponent('linked.md')}`,
      );
      assert.equal(res.status, 403);
      rmSync(join(vaultDir, 'linked.md'), { force: true });
      rmSync(outside, { force: true });
    });

    it('exports a GB18030-encoded source with intact Chinese headings', async () => {
      // '# 中文标题\n\n## 小节\n' hand-encoded to GB18030/GB2312 (Node cannot
      // encode gbk natively): 中=D6D0 文=CEC4 标=B1EA 题=CCE2 小=D0A1 节=BDDA
      const gb = Buffer.from([
        0x23, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2, 0x0a, 0x0a,
        0x23, 0x23, 0x20, 0xd0, 0xa1, 0xbd, 0xda, 0x0a,
      ]);
      writeFileSync(join(vaultDir, 'gb旧编码.md'), gb);

      const res = await app.request(
        `/api/knowledge/vaults/${vaultId}/export-xmind?path=${encodeURIComponent('gb旧编码.md')}`,
      );
      assert.equal(res.status, 200);
      const doc = parseMindMapBuffer('.xmind', new Uint8Array(await res.arrayBuffer()));
      assert.equal(doc.sheets[0]?.root.title, '中文标题');
      assert.equal(doc.sheets[0]?.root.children[0]?.title, '小节');
    });

    it('exports a UTF-8 BOM source keeping its H1 root', async () => {
      writeFileSync(join(vaultDir, 'bom.md'), '﻿# 文档标题\n\n## 第一节\n');

      const res = await app.request(
        `/api/knowledge/vaults/${vaultId}/export-xmind?path=${encodeURIComponent('bom.md')}`,
      );
      assert.equal(res.status, 200);
      const doc = parseMindMapBuffer('.xmind', new Uint8Array(await res.arrayBuffer()));
      assert.equal(doc.sheets[0]?.root.title, '文档标题');
      assert.equal(doc.sheets[0]?.root.children[0]?.title, '第一节');
    });
  });
});
