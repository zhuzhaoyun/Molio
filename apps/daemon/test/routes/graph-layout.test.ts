import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { graphRoutes } from '../../src/routes/graph.js';
import { openDatabase, closeDatabase, createVault } from '../../src/core/db.js';

it('布局在 daemon 重启后仍可恢复，隔离库和拓扑，拒绝坏数据并限制历史数量', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'molio-layout-test-'));
  try {
    let db = openDatabase(dir);
    const a = createVault(db, 'a', join(dir, 'a'));
    const b = createVault(db, 'b', join(dir, 'b'));
    let api = graphRoutes(db);
    const url = (id: string, version = 0) => '/' + id + '/layout/' + version.toString(16).padStart(16, '0');
    const write = (data: number[], v = 0) => api.request(url(a.id, v), {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: new Float32Array(data).buffer,
    });
    assert.equal((await write([1, 2, 3, 4])).status, 204);
    closeDatabase();
    db = openDatabase(dir);
    api = graphRoutes(db);
    assert.equal((await api.request(url(b.id))).status, 204);
    assert.equal((await api.request(url(a.id, 1))).status, 204);
    assert.equal((await write([NaN, 0])).status, 400);
    assert.equal((await write([1])).status, 400);
    assert.equal((await write([1e8, 0])).status, 400);
    assert.equal((await write(new Array(262146).fill(0))).status, 413);
    assert.equal((await api.request(url(a.id) + 'z')).status, 400);
    assert.equal((await api.request(url(a.id), { method: 'PUT', body: '12345678' })).status, 415);
    const res = await api.request(url(a.id));
    assert.deepEqual([...new Float32Array(await res.arrayBuffer())], [1, 2, 3, 4]);
    for (let i = 1; i <= 9; i++) await write([1, -2], i);
    assert.equal((await api.request(url(a.id))).status, 204);
    assert.equal((await api.request(url(a.id, 9))).status, 200);
    db.prepare('DELETE FROM vaults WHERE id=?').run(a.id);
    assert.equal((await api.request(url(a.id, 9))).status, 404);
    assert.equal(db.prepare('SELECT COUNT(*) FROM graph_layouts').pluck().get(), 0);
  } finally {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  }
});
