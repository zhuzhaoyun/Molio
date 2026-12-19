import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../src/core/db.js';
import { indexVaultFile, reindexVault, removeVaultFile, searchVaultFiles } from '../../src/core/vault-search.js';

let root: string;
let vault: string;
let db: ReturnType<typeof openDatabase>;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-index-'));
  vault = fs.mkdirSync(path.join(root, 'vault'), { recursive: true })!;
  db = openDatabase(root);
});
afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function write(file: string, text: string, id = 'v') {
  fs.writeFileSync(path.join(vault, file), text);
  indexVaultFile(db, id, vault, file);
}
const paths = async (id: string, q: string, limit = 20) =>
  (await searchVaultFiles(db, id, vault, q, limit)).results.map(r => r.filePath);

test('清理分片之间：旧行号被另一库复用后不能误删，新增行也不能被算作清理量', async () => {
  write('gone.md', '原始记录');
  fs.unlinkSync(path.join(vault, 'gone.md'));
  // walk has taken its snapshot. Interleave API changes before its cleanup.
  const sweep = reindexVault(db, 'v', vault);
  removeVaultFile(db, 'v', 'gone.md');
  write('new.md', '其他库记录', 'other');
  const result = await sweep;
  assert.equal(db.prepare("SELECT count(*) FROM vault_files_state WHERE vault_id='other'").pluck().get(), 1);
  assert.equal(result.removed, 0);
  assert.deepEqual(await paths('other', '其他库'), ['new.md']);
});

test('扫描期间旧行号被复用，更新必须按当前行号配对，不能覆盖其他库的正文', async () => {
  write('a.md', '未变化');
  write('b.md', '未变化');
  const second = fs.readdirSync(vault)[1]!;
  // Make the second file the highest rowid, regardless of directory order.
  removeVaultFile(db, 'v', second);
  write(second, '旧的内容');
  const sweep = reindexVault(db, 'v', vault, { yieldEvery: 1 });
  removeVaultFile(db, 'v', second);
  write('third.md', '别库原文', 'other');
  fs.writeFileSync(path.join(vault, second), '等待重建的新内容');
  await sweep;
  assert.deepEqual(await paths('other', '别库原文'), ['third.md']);
  assert.deepEqual(await paths('v', '等待重建'), [second]);
  assert.equal(db.prepare(`SELECT count(*) FROM vault_files_state s LEFT JOIN vault_files_fts f
    ON f.rowid = s.rowid WHERE f.file_path IS NOT s.file_path OR f.vault_id IS NOT s.vault_id`).pluck().get(), 0);
});

test('扫描前尚未索引的文件被并发写入索引时，重扫不违反 FTS 行号唯一性', async () => {
  for (const name of ['a.md', 'b.md']) fs.writeFileSync(path.join(vault, name), '新增文件');
  const second = fs.readdirSync(vault)[1]!;
  const sweep = reindexVault(db, 'v', vault, { yieldEvery: 1 });
  write(second, '同步写入');
  await sweep;
  assert.deepEqual(await paths('v', '同步写入'), [second]);
});

test('清理分片间停止后不再删行，下一轮可继续清理', async () => {
  for (const file of ['a.md', 'b.md']) {
    write(file, '过期文档');
    fs.unlinkSync(path.join(vault, file));
  }
  let stop = false;
  const sweep = reindexVault(db, 'v', vault, { yieldEvery: 1, shouldStop: () => stop });
  await Promise.resolve(); // first batch complete, second waiting on setImmediate
  stop = true;
  assert.equal((await sweep).removed, 1);
  assert.equal((await reindexVault(db, 'v', vault)).removed, 1);
});

test('首屏候选被整批删除时补查后续命中，第二轮修改的文件不能返回旧摘要', async () => {
  for (const name of ['a.md', 'b.md', 'c.md', 'd.md']) write(name, '知识图谱');
  assert.deepEqual(await paths('v', '知识', 1), ['a.md']);
  for (const name of ['a.md', 'b.md']) fs.unlinkSync(path.join(vault, name));
  assert.deepEqual(await paths('v', '知识', 1), ['c.md']);
  write('a.md', '知识图谱');
  write('b.md', '知识图谱');
  for (const name of ['a.md', 'b.md', 'c.md']) fs.writeFileSync(path.join(vault, name), '已经无关的文字');
  const result = await paths('v', '知识', 1);
  assert.ok(!result.includes('c.md'));
  assert.deepEqual(await paths('v', '知识', 1), ['d.md']);
});

test('短查询按 Unicode 码点判断，ASCII 大小写不同也取到匹配处', async () => {
  write('a.md', '前文'.repeat(100) + 'AI 𠮷野');
  assert.deepEqual(await paths('v', '𠮷野'), ['a.md']);
  assert.ok((await searchVaultFiles(db, 'v', vault, 'ai')).results[0]!.snippet.includes('AI'));
});
