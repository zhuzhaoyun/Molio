import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { openDatabase, closeDatabase, createVault, type SqliteDb } from '../../../src/core/db.js';
import { scanTree, readFile, ALLOWED_EXTS } from '../../../src/core/knowledge.js';
import { indexVaultFile, searchVaultFiles, isIndexableExt } from '../../../src/core/vault-search.js';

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
});
