import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { openDatabase, closeDatabase, createVault, type SqliteDb } from '../../../src/core/db.js';
import { scanTree, readFile, writeFile, ALLOWED_EXTS } from '../../../src/core/knowledge.js';
import { indexVaultFile, searchVaultFiles, isIndexableExt } from '../../../src/core/vault-search.js';
import { MindMapProtectedError } from '../../../src/core/mindmap/index.js';

function makeXmind(title: string, children: string[], encrypted = false): Buffer {
  const files: Record<string, Uint8Array> = {
    'content.json': strToU8(
      JSON.stringify([
        {
          id: 's1',
          title,
          rootTopic: {
            id: 'r1',
            title,
            children: {
              attached: children.map((c, i) => ({ id: `t${i}`, title: c })),
            },
          },
        },
      ]),
    ),
  };
  if (encrypted) {
    files['manifest.json'] = strToU8(
      JSON.stringify({ 'file-entries': { 'content.json': { 'encryption-data': { algorithm: 'AES' } } } }),
    );
  }
  return Buffer.from(zipSync(files));
}

describe('core/mindmap vault integration', () => {
  let tmpDir: string;
  let vaultDir: string;
  let db: SqliteDb;
  let vaultId: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-xmind-int-'));
    vaultDir = path.join(tmpDir, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    db = openDatabase(tmpDir);
    const vault = createVault(db, 'XMind Vault', vaultDir);
    vaultId = vault.id;
  });

  afterEach(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('includes .xmind in ALLOWED_EXTS, scanTree, and readFile without modifying original file', () => {
    assert.ok(ALLOWED_EXTS.includes('.xmind'));
    assert.equal(isIndexableExt('课程/物理导图.xmind'), true);

    const sub = path.join(vaultDir, '课程');
    fs.mkdirSync(sub, { recursive: true });
    const filePath = path.join(sub, '物理导图.xmind');
    const raw = makeXmind('经典力学', ['牛顿第一定律', '动量守恒']);
    fs.writeFileSync(filePath, raw);

    const tree = scanTree(vaultDir);
    const folder = tree.find((n) => n.name === '课程');
    assert.ok(folder?.children?.some((c) => c.name === '物理导图.xmind'));

    const read = readFile(vaultDir, '课程/物理导图.xmind');
    assert.match(read.content, /# 经典力学/);
    assert.match(read.content, /## 牛顿第一定律/);
    assert.match(read.content, /## 动量守恒/);
    assert.equal(read.mimeType, 'application/vnd.xmind.workbook');

    assert.deepEqual(fs.readFileSync(filePath), raw);
  });

  it('returns friendly warning markdown for encrypted .xmind in readFile', () => {
    const filePath = path.join(vaultDir, 'secret.xmind');
    fs.writeFileSync(filePath, makeXmind('机密', ['节点'], true));

    const read = readFile(vaultDir, 'secret.xmind');
    assert.match(read.content, /无法解析/);
    assert.match(read.content, /加密/);
  });

  it('indexes .xmind into FTS and updates on modification', async () => {
    const filePath = path.join(vaultDir, 'biology.xmind');
    fs.writeFileSync(filePath, makeXmind('细胞生物学', ['线粒体呼吸作用']));

    indexVaultFile(db, vaultId, vaultDir, 'biology.xmind');
    const hit1 = await searchVaultFiles(db, vaultId, vaultDir, '线粒体呼吸作用');
    assert.equal(hit1.results.length, 1);
    assert.equal(hit1.results[0]?.filePath, 'biology.xmind');

    const updated = makeXmind('细胞生物学', ['叶绿体光合作用', '高尔基体分泌']);
    fs.writeFileSync(filePath, updated);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(filePath, future, future);

    indexVaultFile(db, vaultId, vaultDir, 'biology.xmind');
    assert.equal((await searchVaultFiles(db, vaultId, vaultDir, '线粒体呼吸作用')).results.length, 0);
    const hit2 = await searchVaultFiles(db, vaultId, vaultDir, '叶绿体光合作用');
    assert.equal(hit2.results.length, 1);
    assert.equal(hit2.results[0]?.filePath, 'biology.xmind');
  });

  it('safely skips corrupt or encrypted .xmind during FTS indexing', async () => {
    fs.writeFileSync(path.join(vaultDir, 'bad.xmind'), Buffer.from('not-zip'));
    fs.writeFileSync(path.join(vaultDir, 'enc.xmind'), makeXmind('A', ['B'], true));

    assert.doesNotThrow(() => indexVaultFile(db, vaultId, vaultDir, 'bad.xmind'));
    assert.doesNotThrow(() => indexVaultFile(db, vaultId, vaultDir, 'enc.xmind'));
    assert.equal((await searchVaultFiles(db, vaultId, vaultDir, 'not-zip')).results.length, 0);
  });

  it('writeFile refuses .xmind targets and leaves original bytes untouched', () => {
    const filePath = path.join(vaultDir, 'protected.xmind');
    const raw = makeXmind('受保护', ['节点']);
    fs.writeFileSync(filePath, raw);

    assert.throws(
      () => writeFile(vaultDir, 'protected.xmind', '# 被覆盖的文本'),
      (err: unknown) => err instanceof MindMapProtectedError,
    );
    assert.deepEqual(fs.readFileSync(filePath), raw);

    // Overwrite via a case-variant path must be refused too (case-insensitive FS)
    assert.throws(
      () => writeFile(vaultDir, 'Protected.XMIND', '# 大小写变体覆盖'),
      (err: unknown) => err instanceof MindMapProtectedError,
    );
    assert.deepEqual(fs.readFileSync(filePath), raw);

    // Creating a brand-new .xmind via the text write path is also refused
    assert.throws(
      () => writeFile(vaultDir, 'new.xmind', '# 新建文本'),
      (err: unknown) => err instanceof MindMapProtectedError,
    );
    assert.equal(fs.existsSync(path.join(vaultDir, 'new.xmind')), false);

    // Ordinary text files remain writable
    assert.doesNotThrow(() => writeFile(vaultDir, 'note.md', '# ok'));
  });

  it('readFile marks mindmap responses with kind and parseError metadata', () => {
    const okPath = path.join(vaultDir, 'ok.xmind');
    fs.writeFileSync(okPath, makeXmind('标记', ['节点']));
    const ok = readFile(vaultDir, 'ok.xmind');
    assert.equal(ok.kind, 'mindmap');
    assert.equal(ok.parseError, undefined);

    const badPath = path.join(vaultDir, 'broken.xmind');
    fs.writeFileSync(badPath, makeXmind('损坏', ['节点'], true));
    const bad = readFile(vaultDir, 'broken.xmind');
    assert.equal(bad.kind, 'mindmap');
    assert.equal(bad.parseError, 'XMIND_ENCRYPTED');
    assert.match(bad.content, /无法解析/);
  });

  it('indexes .xmind whose ZIP container exceeds the 2MB text cap (embedded assets)', async () => {
    // 2.5MB stored (uncompressed) junk entry — real maps carry embedded
    // images/thumbnails; the parser ignores non-content entries entirely.
    const bigJunk = Buffer.alloc(2.5 * 1024 * 1024, 0x61);
    const zip = zipSync({
      'content.json': strToU8(JSON.stringify([
        { id: 's1', title: '大容器', rootTopic: { id: 'r1', title: '大容器导图', children: { attached: [{ id: 't1', title: '可检索节点' }] } } },
      ])),
      // level 0 = stored, so the junk stays ~2.5MB on disk
      'assets/big.png': [bigJunk, { level: 0 }],
    });
    const filePath = path.join(vaultDir, 'big.xmind');
    fs.writeFileSync(filePath, zip);
    assert.ok(zip.length > 2 * 1024 * 1024, 'fixture container must exceed the 2MB text cap');

    indexVaultFile(db, vaultId, vaultDir, 'big.xmind');
    const hit = await searchVaultFiles(db, vaultId, vaultDir, '可检索节点');
    assert.equal(hit.results.length, 1);
    assert.equal(hit.results[0]?.filePath, 'big.xmind');
  });

  it('re-indexes .xmind when the parser revision bumps, even with identical mtime/size', async () => {
    // Stored (level-0) zips with same-length payloads → identical size; mtime
    // restored manually. The ONLY trigger for re-indexing is parser_rev.
    const storedXmind = (keyword: string) => Buffer.from(zipSync({
      'content.json': [strToU8(JSON.stringify([
        { id: 's1', title: keyword, rootTopic: { id: 'r1', title: keyword } },
      ])), { level: 0 }],
    }));
    const a = storedXmind('旧解析关键词');
    const b = storedXmind('新解析关键词');
    assert.equal(a.length, b.length, 'fixtures must be byte-size identical');

    const filePath = path.join(vaultDir, 'rev.xmind');
    fs.writeFileSync(filePath, a);
    const mtime = new Date();
    fs.utimesSync(filePath, mtime, mtime);
    indexVaultFile(db, vaultId, vaultDir, 'rev.xmind');
    assert.equal((await searchVaultFiles(db, vaultId, vaultDir, '旧解析关键词')).results.length, 1);

    // Simulate a row written by an OLDER parser revision, then swap content
    // keeping size + mtime identical — skip logic must still re-read it.
    db.prepare('UPDATE vault_files_state SET parser_rev = 0 WHERE vault_id = ? AND file_path = ?')
      .run(vaultId, 'rev.xmind');
    fs.writeFileSync(filePath, b);
    fs.utimesSync(filePath, mtime, mtime);

    indexVaultFile(db, vaultId, vaultDir, 'rev.xmind');
    assert.equal((await searchVaultFiles(db, vaultId, vaultDir, '旧解析关键词')).results.length, 0);
    const hit = await searchVaultFiles(db, vaultId, vaultDir, '新解析关键词');
    assert.equal(hit.results.length, 1);
    assert.equal(hit.results[0]?.filePath, 'rev.xmind');

    // And the row now carries the current revision (subsequent runs skip)
    const row = db.prepare('SELECT parser_rev FROM vault_files_state WHERE vault_id = ? AND file_path = ?')
      .get(vaultId, 'rev.xmind') as { parser_rev: number };
    assert.ok(row.parser_rev >= 1);
  });
});
