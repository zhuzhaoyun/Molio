import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalSprings, placeLargeGraph } from './largeLayout.ts';
import { layoutFingerprint, LayoutStore, type LayoutRequest } from './layoutStore.ts';
const rawRequest: LayoutRequest = (url, init) => fetch(url, init);

const forces = { centerStrength: 0.2, linkDistance: 250, linkStrength: 0, repelStrength: -120 };

test('社区布局确定且保留孤点、死链和未归组节点，不重复分配节点', () => {
  const nodes = Array.from({ length: 2400 }, (_, i) => ({ id: String(i), x: 0, y: 0, radius: 8 }));
  const groups = Array.from({ length: 35 }, (_, i) =>
    Array.from({ length: 50 }, (_, j) => String(i * 50 + j)));
  groups.push(['orphan', '1', '2', '2300']);
  const adjacency = new Map(nodes.map((n, i) => [n.id, new Set([String(i + 1)])]));
  const second = structuredClone(nodes);
  placeLargeGraph(nodes, adjacency, groups, forces, 1);
  placeLargeGraph(second, adjacency, groups, forces, 1);
  assert.deepEqual(nodes, second);
  assert.equal(new Set(nodes.map(n => n.x + ',' + n.y)).size, nodes.length);
  assert.ok(nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)));
});

test('两跳弹簧衰减，移动不传播到三跳和孤点', () => {
  const nodes = Array.from({ length: 5 }, (_, i) => ({ id: String(i), x: i * 20, y: 0, radius: 4 }));
  const adj = new Map([['0', new Set(['1'])], ['1', new Set(['2'])], ['2', new Set(['3'])]]);
  const springs = new LocalSprings(nodes[0], adj, new Map(nodes.map(n => [n.id, n])));
  nodes[0].y = 100;
  for (let i = 0; i < 20; i++) springs.step();
  assert.ok(nodes[1].y > nodes[2].y && nodes[2].y > 0);
  assert.deepEqual(nodes.slice(3).map(n => n.y), [0, 0]);
});

test('超级枢纽邻居预算最多 96，指针大幅移动也不会把整图拉走', () => {
  const nodes = Array.from({ length: 12000 }, (_, i) => ({ id: String(i), x: i, y: 0, radius: 1 }));
  const adj = new Map([['0', new Set(nodes.slice(1).map(n => n.id))]]);
  const springs = new LocalSprings(nodes[0], adj, new Map(nodes.map(n => [n.id, n])));
  nodes[0].y = 20000;
  for (let i = 0; i < 40; i++) springs.step();
  assert.equal(nodes.filter(n => n.y !== 0).length, 97);
  assert.ok(nodes[1].y < 150);
});

test('布局签名覆盖节点顺序、边端点和参数，坐标变化不影响签名', () => {
  const a = { id: 'a', x: 2, radius: 1 }, b = { id: 'bc', x: 3, radius: 1 };
  const links = [{ source: a, target: b }];
  const key = layoutFingerprint([a, b], links, 'full');
  a.x = 55;
  assert.equal(layoutFingerprint([a, b], links, 'full'), key);
  assert.notEqual(layoutFingerprint([b, a], links, 'full'), key);
  assert.notEqual(layoutFingerprint([a, b], [], 'full'), key);
  assert.notEqual(layoutFingerprint([a, b], links, 'trunk'), key);
});

test('恢复布局拒绝维度不符、非有限值和超大坐标', async t => {
  const store = new LayoutStore('vault', '0123456789abcdef', rawRequest);
  let row = [2, 4];
  t.mock.method(globalThis, 'fetch', async () => new Response(new Float32Array(row).buffer));
  assert.deepEqual(await store.load(1), new Float32Array(row));
  assert.equal(await store.load(2), null);
  row = [NaN, 0];
  assert.equal(await store.load(1), null);
  row = [1, 1e8];
  assert.equal(await store.load(1), null);
});

test('读取失败不当作首次打开，避免用初始位置覆盖已有布局', async t => {
  const store = new LayoutStore('vault', '0123456789abcde0', rawRequest);
  let status = 204;
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }));
  assert.equal(await store.load(2), null);
  status = 503;
  assert.equal(await store.load(2), undefined);
});

test('连续拖动后立即重开，等待最后一次写入完成并恢复当时的值', async t => {
  const store = new LayoutStore('vault', '0123456789abcde1', rawRequest);
  let last: ArrayBuffer | null = null;
  const writes: number[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    if (options.method === 'PUT') {
      if (!last) await new Promise(resolve => setTimeout(resolve, 10));
      last = options.body as ArrayBuffer;
      writes.push(new Float32Array(last)[0]);
      return new Response(null, { status: 204 });
    }
    return new Response(last);
  });
  const point = { id: 'a', x: 1, y: 5, radius: 1 };
  store.save([point]);
  point.x = 10;
  store.save([point]);
  point.x = 20;
  assert.deepEqual(await store.load(1), new Float32Array([10, 5]));
  assert.deepEqual(writes, [1, 10]);
});
