import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { GraphData, GraphEdge, GraphNode } from '@molio/contracts';
import { detectCommunities } from '../../src/core/graph-communities.js';

/**
 * core/graph-communities.ts 的行为约定测试（设计 docs/2026-11-15-graph-trunk-view-design.md §4.1）。
 *
 * 全部用 GraphData 字面量构造（纯函数不碰 fs）。fixture 全用「团（clique）」形状：
 * LPA 对团的划分是稳定解，跨团单边（4:1 票数比）翻不动多数派——断言才可依赖。
 */

function md(key: string, opts: { folder?: string; dead?: boolean; type?: string; tags?: string[] } = {}): GraphNode {
  const path = opts.folder ? `${opts.folder}/${key}` : key;
  return {
    key: path,
    label: key.replace(/\.md$/, ''),
    path,
    linkCount: 0,
    nodeType: opts.type ?? 'document',
    ...(opts.tags?.length ? { tags: opts.tags } : {}),
    ...(opts.dead ? { deadLink: true } : {}),
  };
}

/** 团：keys 内两两连边（无序对去重） */
function cliqueEdges(keys: string[]): GraphEdge[] {
  const edges: GraphEdge[] = [];
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      edges.push({ source: keys[i]!, target: keys[j]! });
    }
  }
  return edges;
}

function graph(nodes: GraphNode[], edges: GraphEdge[]): GraphData {
  return { nodes, edges, deadLinks: [] };
}

it('多段链并组后每个节点只出现一次，输入顺序不影响簇编号或成员顺序', () => {
  const nodes = Array.from({ length: 160 }, (_, i) => md(`n${i}.md`));
  const edges = nodes.slice(1).map((n, i) => ({ source: nodes[i]!.key, target: n.key }));
  const result = detectCommunities(graph(nodes, edges), { minNodes: 0, recurseCap: 30 });
  assert.deepEqual(result, detectCommunities(graph([...nodes].reverse(), edges), { minNodes: 0, recurseCap: 30 }));
  assert.deepEqual(result.clusters.flatMap(c => c.memberIds).sort(), nodes.map(n => n.key).sort());
  for (const c of result.clusters) {
    assert.deepEqual(c.memberIds, [...c.memberIds].sort());
    if (c.children) assert.deepEqual(c.children.flatMap(child => child.memberIds).sort(), c.memberIds);
  }
});

/** 两个不相连的团（可指定不同文件夹），返回节点与边 */
function twoCliques(folderA: string, keysA: string[], folderB: string | null, keysB: string[]) {
  const nodes = [
    ...keysA.map((k) => md(k, { folder: folderA })),
    ...(folderB === null ? [] : keysB.map((k) => md(k, { folder: folderB }))),
  ];
  const edges = [...cliqueEdges(keysA.map((k) => `${folderA}/${k}`))];
  if (folderB !== null) edges.push(...cliqueEdges(keysB.map((k) => `${folderB}/${k}`)));
  return { nodes, edges };
}

describe('detectCommunities', () => {
  it('1. 确定性：同一图跑两次结果逐字段相等', () => {
    const { nodes, edges } = twoCliques('topic-a', ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md'], 'topic-b', ['b1.md', 'b2.md', 'b3.md', 'b4.md', 'b5.md']);
    edges.push({ source: 'topic-a/a3.md', target: 'topic-b/b3.md' });
    const g = graph(nodes, edges);
    assert.deepEqual(detectCommunities(g, { minNodes: 0 }), detectCommunities(g, { minNodes: 0 }));
  });

  it('2. 两个 5 团 + 1 跨团边：两个簇、成员各归各组、聚合边 weight=1', () => {
    const keysA = ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md'];
    const keysB = ['b1.md', 'b2.md', 'b3.md', 'b4.md', 'b5.md'];
    const { nodes, edges } = twoCliques('topic-a', keysA, 'topic-b', keysB);
    edges.push({ source: 'topic-a/a3.md', target: 'topic-b/b3.md' });
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });

    assert.equal(c.clusters.length, 2);
    assert.deepEqual(c.clusters.map((x) => x.id), ['c1', 'c2']);
    assert.deepEqual(c.clusters[0]!.memberIds, keysA.map((k) => `topic-a/${k}`));
    assert.deepEqual(c.clusters[1]!.memberIds, keysB.map((k) => `topic-b/${k}`));
    assert.deepEqual(c.clusters.map((x) => x.size), [5, 5]);
    assert.deepEqual(c.clusters.map((x) => x.label), ['topic-a', 'topic-b']);
    assert.deepEqual(c.links, [{ source: 'c1', target: 'c2', weight: 1 }]);
    assert.deepEqual(c.hubIds, []);
    assert.equal(c.crumbCount, 0);
    assert.equal(c.quality, 'ok');
  });

  it('3. hub：度数 ≥ hubThreshold 的节点进 hubIds；hub 边不进 LPA（纯 hub 卫星不成簇、计碎屑）', () => {
    // 星形：hub.md 连 s1..s4。辐条只连 hub——hub 是桥不是社区，hub 边不投票后
    // 辐条无任何社区结构 → 不成簇（hub 口径 2026-11-18 校准修订；簇间聚合边由
    // 「簇⇄hub 有真实成员间连边」的 fixture 验证，见 10）
    const nodes = [md('hub.md'), md('s1.md'), md('s2.md'), md('s3.md'), md('s4.md')];
    const edges = ['s1.md', 's2.md', 's3.md', 's4.md'].map((s) => ({ source: 'hub.md', target: s }));
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0, hubThreshold: 3, clusterMinSize: 3 });

    assert.deepEqual(c.hubIds, ['hub.md']);
    assert.deepEqual(c.clusters, [], '纯 hub 卫星不是社区');
    assert.deepEqual(c.links, [], '碎屑端点不产生聚合边');
    assert.equal(c.crumbCount, 4, '4 个卫星计入碎屑');
  });

  it('4. 口径：死链幻影与孤立节点不进簇/聚合边，计入 crumbCount', () => {
    const keysA = ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md'];
    const { nodes, edges } = twoCliques('topic-a', keysA, null, []);
    nodes.push(md('__dead__ghost.md', { dead: true }), md('lonely.md'));
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });

    const allMembers = c.clusters.flatMap((x) => x.memberIds);
    assert.ok(!allMembers.includes('__dead__ghost.md'));
    assert.ok(!allMembers.includes('lonely.md'));
    for (const l of c.links) {
      assert.ok(l.source !== '__dead__ghost.md' && l.target !== '__dead__ghost.md');
      assert.ok(l.source !== 'lonely.md' && l.target !== 'lonely.md');
    }
    assert.equal(c.clusters.length, 1);
    assert.equal(c.crumbCount, 2);
  });

  it('4b. 幻影边不计真实度数：断链废页不得成 hub，也不抬高 P90（评审 Important #1）', () => {
    // 5 团（度 4）+ stub.md 有 10 条断链出边（宽口径度 10 > hubThreshold 5）。
    // 幻影边若计入度数，stub 会进 hubIds——断链堆积的废页变成 trunk 枢纽。
    const keysA = ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md'];
    const { nodes, edges } = twoCliques('topic-a', keysA, null, []);
    nodes.push(md('stub.md'));
    for (let i = 1; i <= 10; i++) edges.push({ source: 'stub.md', target: `__dead__g${i}.md` });
    nodes.push(...Array.from({ length: 10 }, (_, i) => md(`__dead__g${i + 1}.md`, { dead: true })));
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0, hubThreshold: 5 });

    assert.deepEqual(c.hubIds, [], '幻影度数不得把 stub 推成 hub');
    const allMembers = c.clusters.flatMap((x) => x.memberIds);
    assert.ok(!allMembers.includes('stub.md'), 'stub 真实度数 0 = 孤立，不进簇');
    assert.equal(c.clusters.length, 1, '5 团完好');
    // stub（孤立真实）+ 10 幻影 = 11；团成员的度不受幻影边稀释
    assert.equal(c.crumbCount, 11);
    assert.deepEqual(c.links, [], '幻影端点不产生聚合边');
  });

  it('4c. 全幻影/孤立小图走默认 hub 阈值路径不 NaN（评审 Important #2：defaultHubThreshold([]) 曾零覆盖）', () => {
    const nodes = [md('stub.md'), md('__dead__x.md', { dead: true }), md('y.md')];
    const edges = [{ source: 'stub.md', target: '__dead__x.md' }];
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });
    // LPA 输入为空 → defaultHubThreshold([]) 必须返回有限数（曾怕 NaN → 恒 false → 永无 hub）
    assert.deepEqual(c.hubIds, []);
    assert.deepEqual(c.clusters, []);
    assert.equal(c.crumbCount, 3);
    assert.equal(c.quality, 'ok');
  });

  it('4d. 默认 hub 阈值公式钉死：星形 51 点（hub 度 50）→ max(50, 5×P90)=50 恰好入选', () => {
    // P90(非 hub 输入度数 [1×50]) = 1 → 5×1=5 → max(50,5)=50；hub 度 50 ≥ 50 入选——
    // 公式任何一处改坏（NaN / 插值错位 / 下限丢失）都会让 hubIds 空。
    const hub = 'hub.md';
    const spokes = Array.from({ length: 50 }, (_, i) => `s${i + 1}.md`);
    const nodes = [md(hub), ...spokes.map((s) => md(s))];
    const edges = spokes.map((s) => ({ source: hub, target: s }));
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });

    assert.deepEqual(c.hubIds, [hub]);
    assert.deepEqual(c.clusters, [], '辐条只连 hub → 纯卫星，不成簇（口径见 3）');
    assert.equal(c.crumbCount, 50);
    assert.equal(c.quality, 'ok');
  });

  it('5. 小簇（<clusterMinSize 默认 5）整簇计碎屑，不出 clusters', () => {
    // 4 团（碎屑）+ 5 团（保留）
    const keysSmall = ['n1.md', 'n2.md', 'n3.md', 'n4.md'];
    const { nodes, edges } = twoCliques('topic-small', keysSmall, 'topic-big', ['m1.md', 'm2.md', 'm3.md', 'm4.md', 'm5.md']);
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });

    assert.equal(c.clusters.length, 1);
    // 'topic-big' 容纳 5/9 = 56% 全集节点 → 容器目录（>50%）→ 不成名 → 仅代表篇。
    // 全库级容器目录（如 wiki/）被剥离正是 wiki·N 根治的一半；小夹具同样吃这条规则。
    assert.equal(c.clusters[0]!.label, 'm1', '容器目录剥离后仅代表篇（团平票取最小 key）');
    assert.equal(c.crumbCount, 4);
  });

  it('6. minNodes 门：图小于阈值 → 三字段全空，crumbCount 仍正确', () => {
    const keys = ['k1.md', 'k2.md', 'k3.md', 'k4.md', 'k5.md', 'k6.md'];
    const { nodes, edges } = twoCliques('topic-a', keys, null, []);
    const c = detectCommunities(graph(nodes, edges), { minNodes: 10 });
    assert.deepEqual(c.clusters, []);
    assert.deepEqual(c.hubIds, []);
    assert.deepEqual(c.links, []);
    assert.equal(c.crumbCount, 0);
    assert.equal(c.quality, 'ok');
  });

  it('7. 退化：单一巨团吞掉全部非 hub 节点 → quality degenerate', () => {
    const keys = Array.from({ length: 12 }, (_, i) => `x${i + 1}.md`);
    const c = detectCommunities(graph(keys.map((k) => md(k)), cliqueEdges(keys)), { minNodes: 0 });
    assert.equal(c.clusters.length, 1);
    assert.equal(c.clusters[0]!.size, 12);
    assert.equal(c.quality, 'degenerate');
  });

  it('7b. otherHeldShare：「其他」容器+溢出占非 hub 输入的比例（判据②数值，web 分治横幅用）', () => {
    // 12 团无 hub → 全进一个簇，其他持有 0；孤立碎屑不属判据②口径（test 5 域）
    const keys = Array.from({ length: 12 }, (_, i) => `x${i + 1}.md`);
    const clean = detectCommunities(graph(keys.map((k) => md(k)), cliqueEdges(keys)), { minNodes: 0 });
    assert.equal(clean.otherHeldShare, 0);
    // 60×6 团（test 11 同构）：超额 20 团折进容器持有 120/360 = 1/3
    const cliques = Array.from({ length: 60 }, (_, d) =>
      Array.from({ length: 6 }, (_, i) => `d${String(d).padStart(2, '0')}n${i + 1}.md`),
    );
    const nodes = cliques.flatMap((ks, d) => ks.map((k) => md(k, { folder: `dir${String(d).padStart(2, '0')}` })));
    const edges = cliques.flatMap((ks, d) => cliqueEdges(ks.map((k) => `dir${String(d).padStart(2, '0')}/${k}`)));
    const mixed = detectCommunities(graph(nodes, edges), { minNodes: 0 });
    assert.ok(Math.abs((mixed.otherHeldShare ?? -1) - 1 / 3) < 1e-9, `期望 1/3，实得 ${mixed.otherHeldShare}`);
    // 空图：nonHubTotal=0 → 0（不除零）
    assert.equal(detectCommunities(graph([], [])).otherHeldShare, 0);
  });

  it('8. 命名：同文件夹两个不相连团 → 同名簇全部带 ·size 后缀', () => {
    const { nodes, edges } = twoCliques('topic-a', ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md'], null, []);
    const keysB = ['a6.md', 'a7.md', 'a8.md', 'a9.md', 'a10.md'];
    nodes.push(...keysB.map((k) => md(k, { folder: 'topic-a' })));
    edges.push(...cliqueEdges(keysB.map((k) => `topic-a/${k}`)));
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });

    assert.equal(c.clusters.length, 2);
    // folder 100% 覆盖全集 → 容器目录不成名 → 仅代表篇（团内平票取最小 key：
    // 'topic-a/a1.md' 与 'topic-a/a10.md'——字典序 a1 < a10）。两簇代表篇不同，无需消歧
    assert.deepEqual(c.clusters.map((x) => x.label).sort(), ['a1', 'a10']);
  });

  it('9. 空图与单孤立节点：不抛错，crumbCount 正确', () => {
    const empty = detectCommunities(graph([], []));
    assert.deepEqual(empty.clusters, []);
    assert.equal(empty.crumbCount, 0);
    assert.equal(empty.quality, 'ok');

    const single = detectCommunities(graph([md('x.md')], []));
    assert.deepEqual(single.clusters, []);
    assert.equal(single.crumbCount, 1);
    assert.equal(single.quality, 'ok');
  });

  it('10. hub 漏斗回归（校准发现）：hub 桥接三个团不得把社区冲成单一巨团', () => {
    // 3 个 8 团 + hub.md 与全部 24 成员连边（hub 度 24 ≥ hubThreshold 20）。
    // hub 边若进 LPA：hub label 最小 + 平票取更小 → 一轮洪水全图塌成 1 簇
    //（#416 校准在 6.5k 合成库实测：20 目录全塌，quality=degenerate）。
    const dirs = ['ta', 'tb', 'tc'];
    const keysByDir = dirs.map((d) => Array.from({ length: 8 }, (_, i) => `${d}${i + 1}.md`));
    const nodes = [md('hub.md'), ...keysByDir.flatMap((ks, di) => ks.map((k) => md(k, { folder: dirs[di]! })))];
    // 边引用带 folder 前缀的完整 key（与节点 key 一致）
    const edges = keysByDir.flatMap((ks, di) => cliqueEdges(ks.map((k) => `${dirs[di]}/${k}`)));
    for (const [di, ks] of keysByDir.entries()) {
      for (const k of ks) edges.push({ source: 'hub.md', target: `${dirs[di]}/${k}` });
    }
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0, hubThreshold: 20 });

    assert.deepEqual(c.hubIds, ['hub.md']);
    assert.equal(c.clusters.length, 3, '三个团各自成簇，hub 边不得串票');
    assert.deepEqual(c.clusters.map((x) => x.size), [8, 8, 8]);
    // 聚合边：每簇 ↔ hub 各 8 条真实成员边；端点字典序规范化（cN < hub.md）
    assert.deepEqual(
      c.links.map((l) => [l.source, l.target, l.weight]),
      [
        ['c1', 'hub.md', 8],
        ['c2', 'hub.md', 8],
        ['c3', 'hub.md', 8],
      ],
    );
    assert.equal(c.quality, 'ok');
  });

  it('12. 聚合边 pairKey 分隔符：hub 文件名含 → 不产生歧义 key（#416 deferred minor，T2 消费方）', () => {
    // hub 文件名带 → 字符；旧分隔符 '→' 下 `${s}→${t}` 再 split('→') 会把含 → 的
    // 端点切碎 → 聚合边进错误桶/解析出错误端点。双团让 hub 度（10）与成员度（5）拉开，
    // 阈值 6 只圈中 hub。
    const hub = 'a→b.md';
    const keysA = ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md'];
    const keysB = ['b1.md', 'b2.md', 'b3.md', 'b4.md', 'b5.md'];
    const { nodes, edges } = twoCliques('topic-a', keysA, 'topic-b', keysB);
    nodes.push(md(hub));
    const full = (dir: string, ks: string[]) => ks.map((k) => `${dir}/${k}`);
    for (const t of [...full('topic-a', keysA), ...full('topic-b', keysB)]) {
      edges.push({ source: hub, target: t });
    }
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0, hubThreshold: 6 });

    assert.deepEqual(c.hubIds, [hub]);
    assert.equal(c.clusters.length, 2);
    // 两条聚合边：c1/c2 ↔ hub 各 5；source/target 必须还原为完整端点字符串。
    // 端点按字典序规范化：'a→b.md' < 'c1' < 'c2' → hub 在前（test 10 里 hub.md > c1 是反例向）
    assert.deepEqual(
      c.links.map((l) => [l.source, l.target, l.weight]),
      [
        [hub, 'c1', 5],
        [hub, 'c2', 5],
      ],
    );
  });

  it('11. 簇上限：超过 TRUNK_MAX_CLUSTERS 的最小簇折「其他」容器（带子域），容器持有占比 >20% → quality degenerate', () => {
    // 60 个 6 团 = 360 节点（全部 ≥ clusterMinSize，不触发小簇路径）。
    // cap 保留 40 团、超额 20 团 → 单个「其他」容器（chunk 30 > 20）持有 120 人
    // （= 33% > 20%）→ 不再落碎屑，但「其他」持有占比仍触发簇结构不明显信号。
    const cliques = Array.from({ length: 60 }, (_, d) =>
      Array.from({ length: 6 }, (_, i) => `d${String(d).padStart(2, '0')}n${i + 1}.md`),
    );
    const nodes = cliques.flatMap((ks, d) => ks.map((k) => md(k, { folder: `dir${String(d).padStart(2, '0')}` })));
    const edges = cliques.flatMap((ks, d) => cliqueEdges(ks.map((k) => `dir${String(d).padStart(2, '0')}/${k}`)));
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });

    assert.equal(c.clusters.length, 41, '40 真簇 + 1 个「其他」容器');
    assert.equal(c.crumbCount, 0, '超额簇不再落碎屑');
    assert.equal(c.quality, 'degenerate', '容器持有占比 33% > 20%');
    const other = c.clusters.find((x) => x.label.startsWith('其他'))!;
    assert.ok(other, '存在「其他」容器');
    assert.equal(other.size, 120);
    assert.deepEqual(other.children?.map((x) => x.size), Array.from({ length: 20 }, () => 6), '20 个超额簇成为子域');
    const union = other.children!.flatMap((x) => x.memberIds).sort();
    assert.deepEqual(union, [...other.memberIds].sort(), '覆盖不变量：∪children ≡ 容器成员');
    // 容器端点产生聚合边口径与普通簇一致（本 fixture 无跨团边，links 恒空）
    assert.deepEqual(c.links, []);
  });

  it('14. 尘埃合并：有边小簇并入边数最多的邻接簇（平票取最小成员 key 侧）', () => {
    // 5 团 A（a*）+ 5 团 B（b*）+ 3 团 C（c1-c3 三角）：C 以各 1 条边等权连 A、B
    // ——C 内聚 3 边足以在 Louvain 自成社区，但 size 3 < 5 是尘埃；等权平票 →
    // 并入最小成员 key 侧（A）。无边尘埃走碎屑由 test 5 钉。
    const keysA = ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md'];
    const keysB = ['b1.md', 'b2.md', 'b3.md', 'b4.md', 'b5.md'];
    const keysC = ['c1.md', 'c2.md', 'c3.md'];
    const { nodes, edges } = twoCliques('topic-a', keysA, 'topic-b', keysB);
    nodes.push(...keysC.map((k) => md(k, { folder: 'topic-c' })));
    edges.push(...cliqueEdges(keysC.map((k) => `topic-c/${k}`)));
    edges.push({ source: 'topic-a/a1.md', target: 'topic-c/c1.md' });
    edges.push({ source: 'topic-b/b1.md', target: 'topic-c/c3.md' });
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });

    assert.equal(c.clusters.length, 2, 'C 并入 A 后只剩两簇');
    const withC = c.clusters.find((x) => x.memberIds.includes('topic-c/c1.md'))!;
    assert.equal(withC.size, 8, 'A(5) + C(3)');
    assert.ok(!c.clusters.some((x) => x.memberIds.includes('topic-b/b1.md') && x.memberIds.includes('topic-c/c1.md')), '平票不得并入 B');
    assert.equal(c.crumbCount, 0, '有边尘埃不落碎屑');
  });

  it('15. 尘埃合并到不动点：链图小段级联合并（平票按字典序最小成员 key）', () => {
    // 自环不再阻止聚合后的节点移动。多层 Louvain 切出 1..4、5..8、
    // 9..11、12..15、16..20。前两组先合并，9..11 平票选 n1 侧，
    // 12..15 再次平票仍选 n1 侧。16..20 恰好达到门槛，无需合并。
    const n = 20;
    const nodes = Array.from({ length: n }, (_, i) => md(`n${i + 1}.md`, { folder: 'dir' }));
    const edges = Array.from({ length: n - 1 }, (_, i) => ({
      source: `dir/n${i + 1}.md`,
      target: `dir/n${i + 2}.md`,
    }));
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });

    assert.equal(c.clusters.length, 2);
    assert.deepEqual(c.clusters.map((x) => x.size), [15, 5]);
    assert.deepEqual(
      c.clusters[0]!.memberIds,
      Array.from({ length: 15 }, (_, i) => `dir/n${i + 1}.md`).sort(),
    );
    assert.deepEqual(
      c.clusters[1]!.memberIds,
      Array.from({ length: 5 }, (_, i) => `dir/n${i + 16}.md`),
    );
    // dir/ 100% 覆盖全集 → 容器目录 → 仅代表篇。簇内链边度数：中段 2、两端 1
    //（15 簇两端=n1/n15；5 簇两端=n16/n20）；平票（度 2）取最小 key——
    // 注意字典序 'dir/n10.md' < 'dir/n2.md'、'dir/n17.md' < 'dir/n18.md'
    assert.deepEqual(c.clusters.map((x) => x.label), ['n10', 'n17']);
    assert.equal(c.crumbCount, 0);
    assert.equal(c.quality, 'degenerate');
  });
});

// ─── 递归分级（Task 4，设计 §四）───
// fixture 家族：K_n 团 + 桥。「桥强度 × 图尺度 m2」控制顶并/子切——
// w10 桥的 K5 对：带 30-clique 膨胀器时顶并成 10（test 16），单独子图切回 [5,5]。

function kClique(prefix: string, folder: string, n = 5): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes = Array.from({ length: n }, (_, i) => md(`${prefix}${i}.md`, { folder }));
  const edges: GraphEdge[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) edges.push({ source: `${folder}/${prefix}${i}.md`, target: `${folder}/${prefix}${j}.md` });
  }
  return { nodes, edges };
}

/** 两个 K5 之间 w 条跨边（确定性：i—i 与 i—(i+1)%5） */
function bridgeK5(edges: GraphEdge[], f1: string, p1: string, f2: string, p2: string, w: number): void {
  for (let i = 0; i < Math.floor(w / 2); i++) {
    edges.push({ source: `${f1}/${p1}${i}.md`, target: `${f2}/${p2}${i}.md` });
    edges.push({ source: `${f1}/${p1}${i}.md`, target: `${f2}/${p2}${(i + 1) % 5}.md` });
  }
  if (w % 2) edges.push({ source: `${f1}/${p1}0.md`, target: `${f2}/${p2}2.md` });
}

/** fixture A：fa/fb 两 K5 桥 w10 + fx 30-clique 膨胀器 → L1 [10, 30]（子切 [5,5]） */
function fixtureA() {
  const a = kClique('a', 'fa');
  const b = kClique('b', 'fb');
  const inf = kClique('x', 'fx', 30);
  const nodes = [...a.nodes, ...b.nodes, ...inf.nodes];
  const edges = [...a.edges, ...b.edges, ...inf.edges];
  bridgeK5(edges, 'fa', 'a', 'fb', 'b', 10);
  return graph(nodes, edges);
}

describe('detectCommunities 递归分级', () => {
  it('16. >CAP 簇挂 children（叶子 ≤CAP、id 父.序号、成员并集=父）；不可分簇保持单团', () => {
    const c = detectCommunities(fixtureA(), { minNodes: 0, recurseCap: 8 });

    assert.equal(c.clusters.length, 2);
    const merged = c.clusters.find((x) => x.size === 10)!;
    const big = c.clusters.find((x) => x.size === 30)!;
    // 10 > cap 8 → children [5,5]
    assert.deepEqual(merged.children?.map((x) => x.size), [5, 5]);
    assert.deepEqual(merged.children?.map((x) => x.id), [`${merged.id}.1`, `${merged.id}.2`]);
    const union = merged.children!.flatMap((x) => x.memberIds).sort();
    assert.deepEqual(union, [...merged.memberIds].sort(), '覆盖不变量');
    // 30-clique 不可再分 → children 缺省
    assert.equal(big.children, undefined);
  });

  it('17. minNodes 覆盖钉：(CAP, minNodes) 区间的簇递归不空手（子图小于小库门）', () => {
    // 顶层 minNodes 15：图 40 ≥ 15 正常跑；10-簇 > cap 8 但其子图 10 < 15——
    // 递归若不覆盖 minNodes:0，子调用会被小库门挡回空 → children 缺省（builder check 抓出的坑）
    const c = detectCommunities(fixtureA(), { minNodes: 15, recurseCap: 8 });
    const merged = c.clusters.find((x) => x.size === 10)!;
    assert.deepEqual(merged.children?.map((x) => x.size), [5, 5], '递归必须覆盖 minNodes: 0');
  });

  it('18. 深度上限：recursionDepth=2 注入 → >CAP 也不挂 children', () => {
    const c = detectCommunities(fixtureA(), { minNodes: 0, recurseCap: 8, recursionDepth: 2 });
    assert.equal(c.clusters.length, 2);
    for (const cl of c.clusters) assert.equal(cl.children, undefined, '深度用尽 → 如实呈现大叶子');
  });

  it('19. 两级 happy path：children 之 children（孙代）存在且叶子 ≤CAP', () => {
    // 4×K5：两对 w10 + 交接 w12 → L1 [20, 30]；sub(20)=[10,10]；孙代 [5,5]
    const parts = ['fa', 'fb', 'fc', 'fd'].map((f, i) => kClique(String.fromCharCode(97 + i), f));
    const inf = kClique('x', 'fx', 30);
    const nodes = [...parts.flatMap((p) => p.nodes), ...inf.nodes];
    const edges = [...parts.flatMap((p) => p.edges), ...inf.edges];
    bridgeK5(edges, 'fa', 'a', 'fb', 'b', 10);
    bridgeK5(edges, 'fc', 'c', 'fd', 'd', 10);
    bridgeK5(edges, 'fa', 'a', 'fc', 'c', 12);
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0, recurseCap: 8 });

    const merged = c.clusters.find((x) => x.size === 20)!;
    assert.deepEqual(merged.children?.map((x) => x.size), [10, 10], '子代');
    for (const child of merged.children!) {
      assert.deepEqual(child.children?.map((x) => x.size), [5, 5], '孙代（深度 2 内允许）');
    }
  });

  it('20. 覆盖不变量·子级 hub：H 进「其他·N」兜底子域，不出现在任何常规子域', () => {
    // 12×K5 + H 以平行边×5 连每个成员（节点级增益压过 K5 内聚，星形粘合成 61 大簇）
    // + 70-clique 膨胀器（度 69 → 顶阈值 max(50,5×P90≈345) → H(300) 非顶 hub）；
    // 子图 61 节点 P90 ≈ 9 → 阈值 50 → H(300) 是子级 hub → 被子级排除 → 其他·1 兜底。
    const blobs = Array.from({ length: 12 }, (_, i) => kClique('k', `f${String(i).padStart(2, '0')}`));
    const inf = kClique('x', 'fx', 70);
    const hubNode = md('hub.md', { folder: 'fh' });
    const nodes = [...blobs.flatMap((x) => x.nodes), ...inf.nodes, hubNode];
    const edges = [...blobs.flatMap((x) => x.edges), ...inf.edges];
    blobs.forEach((_, i) => {
      for (let j = 0; j < 5; j++) {
        for (let r = 0; r < 5; r++) edges.push({ source: 'fh/hub.md', target: `f${String(i).padStart(2, '0')}/k${j}.md` });
      }
    });
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0, recurseCap: 8 });

    assert.ok(!c.hubIds.includes('fh/hub.md'), 'H 不是顶 hub（膨胀器抬高 P90）');
    const mega = c.clusters.find((x) => x.size === 61);
    assert.ok(mega, 'H 粘合 12 团成 61 大簇');
    const other = mega!.children!.find((x) => x.label.startsWith('其他'));
    assert.ok(other, '存在「其他」兜底子域');
    assert.equal(other!.size, 1);
    assert.deepEqual(other!.memberIds, ['fh/hub.md']);
    const union = mega!.children!.flatMap((x) => x.memberIds).sort();
    assert.deepEqual(union, [...mega!.memberIds].sort(), '覆盖不变量：∪children ≡ parent');
    for (const child of mega!.children!) {
      if (child !== other) assert.ok(!child.memberIds.includes('fh/hub.md'), 'H 不进常规子域');
    }
    // 同图两次 deepEqual（children 逐字段确定性）
    assert.deepEqual(c, detectCommunities(graph(nodes, edges), { minNodes: 0, recurseCap: 8 }));
  });

  it('27. 子层「其他」容器标签在递归 remap 后保持强制名（不被文件夹众数冒充）', () => {
    // 终审 Important #1：>recurseCap 的巨簇其子图碎成 >maxClusters(40) 块时，
    // 子调用会创建「其他」容器；父级 remap 的 clusterName(depth2) 会无条件覆盖
    // 强制标签——异质成员的文件夹众数并列 → 冒充 'document'。
    // fixture 放大 test 20 的 H 胶水：61×K5 + H 平行边×5 连全部成员 → 306 巨簇；
    // K320 膨胀器把 P90 抬到 319（阈值 1595 > H 1525，H 不进顶层 hub，胶水成立）。
    // 子图里 H 是子级 hub（阈值 50）被排除 → 61 候选 > 40 → 子层容器 2 个（40+21 块）。
    const blobs = Array.from({ length: 61 }, (_, i) => kClique('k', `f${String(i).padStart(2, '0')}`));
    const infl = kClique('x', 'fx', 320);
    const hubNode = md('hub.md', { folder: 'fh' });
    const nodes = [...blobs.flatMap((x) => x.nodes), ...infl.nodes, hubNode];
    const edges = [...blobs.flatMap((x) => x.edges), ...infl.edges];
    blobs.forEach((_, i) => {
      for (let j = 0; j < 5; j++) {
        for (let r = 0; r < 5; r++) edges.push({ source: 'fh/hub.md', target: `f${String(i).padStart(2, '0')}/k${j}.md` });
      }
    });
    const g = graph(nodes, edges);
    const c = detectCommunities(g, { minNodes: 0, recurseCap: 300 });

    assert.ok(!c.hubIds.includes('fh/hub.md'), 'H 不进顶层 hub（膨胀器抬 P90）');
    const mega = c.clusters.find((x) => x.size === 306);
    assert.ok(mega, 'H 胶水 61 团成 306 巨簇');
    const otherLabels = mega!.children!.filter((x) => x.label.startsWith('其他·')).map((x) => x.size);
    // 61 子候选 > 40：保留 40、超额 21 → 单容器（105）+ H 进「其他·1」兜底
    assert.deepEqual(
      otherLabels.sort((a, b) => a - b),
      [1, 105],
      `子层容器的「其他·N」标签必须存活（remap 后实际：${mega!.children!.filter((x) => x.label.startsWith('其他')).map((x) => `${x.label}/${x.size}`).join(',') || '无'}）`,
    );
    const union = mega!.children!.flatMap((x) => x.memberIds).sort();
    assert.deepEqual(union, [...mega!.memberIds].sort(), '覆盖不变量：∪children ≡ parent（容器在 children 里）');
    assert.deepEqual(c, detectCommunities(g, { minNodes: 0, recurseCap: 300 }), '子层容器逐字段确定性');
  });
});

// ─── cap 折叠·「其他」容器（2026-12-02，计划 docs/2026-12-02-graph-other-fold-plan.md）───
// 超额簇（> maxClusters）不再整簇落碎屑：按尺寸降序每 otherChunkClusters 个一块
// 折进「其他」容器（最多 otherMaxContainers 个，溢出仍落碎屑），容器以超额簇为
// children——渲染走 #443 嵌套机器，web 零改动。

/** dirs 各一个 size 团（folder=dirs[i]，key=dir 目录 + ni.md） */
function cliquesInFolders(dirs: string[], size: number): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  for (const d of dirs) {
    const keys = Array.from({ length: size }, (_, i) => `${d}n${i + 1}.md`);
    nodes.push(...keys.map((k) => md(k, { folder: d })));
    edges.push(...cliqueEdges(keys.map((k) => `${d}/${k}`)));
  }
  return { nodes, edges };
}

describe('detectCommunities cap 折叠·其他容器', () => {
  it('21. 超额簇折「其他」容器：children=超额簇、∪children≡成员、标签强制其他·N、确定性逐字段', () => {
    // 5×K5，cap=2：保留 da/db，超额 dc/dd/de 按 chunk=2 分块 → 容器 [dc,dd](10) + [de](5)。
    // 全体一级簇（含容器）按最小成员 key 统一编号 c1..c4；子域标签=文件夹众数。
    const { nodes, edges } = cliquesInFolders(['da', 'db', 'dc', 'dd', 'de'], 5);
    const g = graph(nodes, edges);
    const c = detectCommunities(g, { minNodes: 0, maxClusters: 2, otherChunkClusters: 2 });

    assert.deepEqual(c.clusters.map((x) => x.id), ['c1', 'c2', 'c3', 'c4']);
    assert.deepEqual(c.clusters.map((x) => x.size), [5, 5, 10, 5]);
    assert.deepEqual(
      c.clusters.map((x) => x.label),
      ['da', 'db', '其他·10', '其他·5'],
      '容器标签强制其他·N，不吃文件夹众数',
    );
    const c3 = c.clusters[2]!;
    assert.deepEqual(c3.children?.map((x) => x.id), ['c3.1', 'c3.2']);
    assert.deepEqual(c3.children?.map((x) => x.size), [5, 5]);
    assert.deepEqual(c3.children?.map((x) => x.label), ['dc', 'dd']);
    assert.deepEqual(c.clusters[3]!.children?.map((x) => x.id), ['c4.1']);
    const all = c.clusters.flatMap((x) => x.memberIds).sort();
    assert.equal(new Set(all).size, 25, '总量守恒：保留+容器 = 全部输入');
    assert.equal(c.crumbCount, 0, '无溢出时超额簇不落碎屑');
    assert.deepEqual(c.links, [], '无跨团边则无聚合边');
    assert.deepEqual(c, detectCommunities(g, { minNodes: 0, maxClusters: 2, otherChunkClusters: 2 }), '容器逐字段确定性');
  });

  it('22. 递归守卫：容器 size > recurseCap 时 children 保持折叠子域，不被递归重挂', () => {
    // 复用 test 16 的「顶层并、子图切」机制（fixtureA：w10 桥 K5 对带 30 膨胀器
    // 顶并成 10；单独子图切回 [5,5]）。cap=1 → 保留 30，那个「并成的 10」超额
    // 进容器。容器 10 > recurseCap 8——若无守卫，递归对 10 成员重切得 [5,5]
    // 覆盖折叠 children；守卫必须让它保持 [10]。
    const c = detectCommunities(fixtureA(), {
      minNodes: 0,
      maxClusters: 1,
      otherChunkClusters: 5,
      recurseCap: 8,
    });

    assert.equal(c.clusters.length, 2, '30 保留 + 容器[10]');
    const kept = c.clusters.find((x) => x.size === 30)!;
    assert.equal(kept.children, undefined, '30 团不可再分（现有递归语义不变）');
    const container = c.clusters.find((x) => x.size === 10)!;
    assert.ok(container, '顶层并成的 10 社区进容器');
    assert.equal(container.label, '其他·10');
    assert.deepEqual(container.children?.map((x) => x.size), [10], '守卫：折叠子域 [10] 存活（递归重挂会变 [5,5]）');
    const union = container.children!.flatMap((x) => x.memberIds).sort();
    assert.deepEqual(union, [...container.memberIds].sort(), '覆盖不变量');
  });

  it('23. 溢出容器预算：超出 otherMaxContainers×otherChunkClusters 的整簇仍落碎屑且计 degenerate', () => {
    // 5×K5，cap=2、chunk=1、maxContainers=1：容器只装 dc；dd/de 溢出落碎屑（10 人）。
    const { nodes, edges } = cliquesInFolders(['da', 'db', 'dc', 'dd', 'de'], 5);
    const c = detectCommunities(graph(nodes, edges), {
      minNodes: 0,
      maxClusters: 2,
      otherChunkClusters: 1,
      otherMaxContainers: 1,
    });

    assert.equal(c.clusters.length, 3, '2 真簇 + 1 容器');
    assert.equal(c.clusters[2]!.size, 5);
    assert.equal(c.crumbCount, 10, '溢出的 dd/de 整簇计入碎屑');
    assert.equal(c.quality, 'degenerate', '其他持有（含溢出）15/25 = 60% > 20%');
  });

  it('24. 容器持有占比小 → quality ok（不冤枉结构清晰的库）', () => {
    // 9 个 40 团（大头）+ 41 个 2 团（clusterMinSize=2 才成候选）：
    // candidates 50 > 旧 cap 40（旧代码必折叠 10 对），maxClusters=9 →
    // 保留 9 大团，超额 41 对（82 人 / 442 = 18.6% ≤ 20%）进容器 → ok。
    const bigs = Array.from({ length: 9 }, (_, i) => `b${String(i).padStart(2, '0')}`);
    const pairs = Array.from({ length: 41 }, (_, i) => `p${String(i).padStart(2, '0')}`);
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    for (const d of bigs) {
      const keys = Array.from({ length: 40 }, (_, i) => `${d}n${String(i + 1).padStart(2, '0')}.md`);
      nodes.push(...keys.map((k) => md(k, { folder: d })));
      edges.push(...cliqueEdges(keys.map((k) => `${d}/${k}`)));
    }
    for (const d of pairs) {
      const keys = [`${d}x.md`, `${d}y.md`];
      nodes.push(...keys.map((k) => md(k, { folder: d })));
      edges.push({ source: `${d}/${keys[0]}`, target: `${d}/${keys[1]}` });
    }
    const c = detectCommunities(graph(nodes, edges), {
      minNodes: 0,
      maxClusters: 9,
      clusterMinSize: 2,
    });

    assert.equal(c.clusters.length, 11, '9 真簇 + 2 容器（41 对按 chunk 30 分两块）');
    assert.equal(c.crumbCount, 0);
    assert.equal(c.quality, 'ok', '容器持有 82/442 = 18.6% ≤ 20%');
    assert.ok(c.clusters.filter((x) => x.label.startsWith('其他')).length === 2);
  });

  it('25. 容器端点产生聚合边：成员与保留簇的真实连边按容器 id 聚合', () => {
    const keysA = ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md'];
    const keysB = ['b1.md', 'b2.md', 'b3.md', 'b4.md', 'b5.md'];
    const { nodes, edges } = twoCliques('ka', keysA, 'kb', keysB);
    edges.push({ source: 'ka/a1.md', target: 'kb/b1.md' });
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0, maxClusters: 1, otherChunkClusters: 2 });

    assert.equal(c.clusters.length, 2);
    // kb 进容器；跨边聚合为 c1↔c2 一条 weight=1
    assert.deepEqual(c.links, [{ source: 'c1', target: 'c2', weight: 1 }]);
  });
});

// ─── 命名规则「类别 · 代表篇」（设计 docs/2026-12-11-graph-cluster-naming-design.md §4.1）───

describe('detectCommunities 命名「类别 · 代表篇」', () => {
  it('N1. 目录名同级唯一 → 簇名=目录名（簇内有不同标签众数，目录仍赢）', () => {
    const keysA = ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md'];
    const keysB = ['b1.md', 'b2.md', 'b3.md', 'b4.md', 'b5.md'];
    const nodes = [
      ...keysA.map((k) => md(k, { folder: 'phys', tags: ['力学'] })),
      ...keysB.map((k) => md(k, { folder: 'chem', tags: ['电化学'] })),
    ];
    const edges = [...cliqueEdges(keysA.map((k) => `phys/${k}`)), ...cliqueEdges(keysB.map((k) => `chem/${k}`))];
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });
    // 簇按最小成员 key 编号：'chem/b1.md' < 'phys/a1.md' → chem 是 c1
    assert.deepEqual(c.clusters.map((x) => x.label), ['chem', 'phys'], '目录可区分 → 标签不接管（反目标 2：逐字不变）');
  });

  it('N2. 容器目录（wiki/100% 覆盖）不成名，标签类别唯一 → 仅类别', () => {
    const keysA = ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md'];
    const keysB = ['b1.md', 'b2.md', 'b3.md', 'b4.md', 'b5.md'];
    const nodes = [
      ...keysA.map((k) => md(k, { folder: 'wiki', tags: ['力学'] })),
      ...keysB.map((k) => md(k, { folder: 'wiki', tags: ['电化学'] })),
    ];
    const edges = [...cliqueEdges(keysA.map((k) => `wiki/${k}`)), ...cliqueEdges(keysB.map((k) => `wiki/${k}`))];
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });
    assert.deepEqual(c.clusters.map((x) => x.label), ['力学', '电化学']);
  });

  it('人物簇用成员共同支持的总览主题，跨时期或无关总览回退到具体标签', () => {
    const people = (name: string, era: string, topic: string) => Array.from({ length: 7 }, (_, i) =>
      md(`${name}${i}.md`, { folder: 'wiki', tags: ['人物', ...(i < 5 ? [era] : []), ...(i < 3 ? [topic] : [])] }));
    const overview = (title: string, tag: string) =>
      md(title + '.md', { folder: 'wiki', type: 'overview', tags: ['概述', tag] });
    const groups = [
      [...people('曹操', '东汉', '三国'), overview('三国概述', '三国')],
      [...people('贾宝玉', '荣府', '红楼梦'), overview('红楼梦', '红楼梦')],
      [...people('刘邦', '西汉', '秦汉之际'), overview('秦汉之际概述', '秦汉之际'), overview('西汉概述', '西汉')],
      [...people('李白', '唐', '诗人'), overview('巡检报告', '巡检报告')],
      ...['物理', '化学', '生物', '数学'].map(subject => Array.from({ length: 9 }, (_, i) =>
        md(`${subject}${i}.md`, { folder: 'wiki', tags: [subject] }))),
    ];
    const data = graph(groups.flat(), groups.flatMap(g => cliqueEdges(g.map(n => n.key))));
    const { clusters } = detectCommunities(data, { minNodes: 0 });
    assert.deepEqual(groups.slice(0, 4).map(g => clusters.find(c => c.memberIds.includes(g[0]!.key))?.label),
      ['三国', '红楼梦', '西汉', '唐']);
  });

  it('N3. 类别重名 → 「类别 · 代表篇」；代表篇取簇内度数最高，平票取最小 key', () => {
    const keysA = ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md'];
    const keysB = ['b1.md', 'b2.md', 'b3.md', 'b4.md', 'b5.md'];
    const nodes = [
      ...keysA.map((k) => md(k, { folder: 'wiki', tags: ['力学'] })),
      ...keysB.map((k) => md(k, { folder: 'wiki', tags: ['力学'] })),
      md('a6.md', { folder: 'wiki', tags: ['力学'] }),
      // 杂标签稀释：力学 11/22 = 50%（不 >50%，不判通用）——两簇共用标签且不成通用
      ...Array.from({ length: 11 }, (_, i) => md(`m${i}.md`, { folder: 'misc', tags: ['热学'] })),
    ];
    const edges = [...cliqueEdges(keysA.map((k) => `wiki/${k}`)), ...cliqueEdges(keysB.map((k) => `wiki/${k}`))];
    // a6 挂 a4/a5：a4、a5 簇内度 5 > 其余 4；平票 key 'wiki/a4.md' < 'wiki/a5.md' → 代表篇 a4
    edges.push({ source: 'wiki/a6.md', target: 'wiki/a4.md' }, { source: 'wiki/a6.md', target: 'wiki/a5.md' });
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });

    assert.equal(c.clusters.length, 2);
    const withA6 = c.clusters.find((x) => x.memberIds.includes('wiki/a6.md'))!;
    const other = c.clusters.find((x) => x !== withA6)!;
    assert.equal(withA6.label, '力学 · a4', '度数优先（a4 压过 key 更小的 a1），平票按 key');
    assert.equal(other.label, '力学 · b1', '团全平票 → 最小 key');
  });

  it('N4. 通用标签（>一半带标签页）被剔除；无其他标签 → 仅代表篇', () => {
    const keysA = ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md'];
    const keysB = ['b1.md', 'b2.md', 'b3.md', 'b4.md', 'b5.md'];
    const nodes = [
      ...keysA.map((k) => md(k, { folder: 'wiki', tags: ['化学', '力学'] })),
      ...keysB.map((k) => md(k, { folder: 'wiki', tags: ['化学'] })),
    ];
    const edges = [...cliqueEdges(keysA.map((k) => `wiki/${k}`)), ...cliqueEdges(keysB.map((k) => `wiki/${k}`))];
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });
    // 化学 10/10 = 通用 → 剔除；A 剩 力学（唯一），B 无标签 → 代表篇
    assert.deepEqual(c.clusters.map((x) => x.label).sort(), ['b1', '力学']);
  });

  it('N5. 代表篇跳过 source/overview/hot；全被跳过 → 不过滤取最高', () => {
    const keys = ['x.md', 'y.md', 'z1.md', 'z2.md', 'z3.md'];
    const nodes = [
      md('x.md', { folder: 'wiki', type: 'source' }),
      md('y.md', { folder: 'wiki', type: 'overview' }),
      md('hot.md', { folder: 'wiki' }),
      ...['z1.md', 'z2.md', 'z3.md'].map((k) => md(k, { folder: 'wiki' })),
    ];
    const edges = cliqueEdges(['x.md', 'y.md', 'hot.md', 'z1.md', 'z2.md', 'z3.md'].map((k) => `wiki/${k}`));
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });

    assert.equal(c.clusters.length, 1);
    // 纯团全平票，key 序 hot < x < y < z1——前三个被跳过（hot 缓存页、source、overview）
    assert.equal(c.clusters[0]!.label, 'z1', '跳过教材/总览/热缓存后取内容页');

    const srcKeys = ['s1.md', 's2.md', 's3.md', 's4.md', 's5.md'];
    const g2 = graph(
      srcKeys.map((k) => md(k, { folder: 'wiki', type: 'source' })),
      cliqueEdges(srcKeys.map((k) => `wiki/${k}`)),
    );
    const c2 = detectCommunities(g2, { minNodes: 0 });
    assert.equal(c2.clusters[0]!.label, 's1', '全是教材页 → 不过滤，取最小 key');
  });

  it('N6. docling_output 计容器目录（PROTECTED_DIRS 同款）；目录众数重名 → 「目录 · 代表篇」', () => {
    const keysA = ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md'];
    const keysB = ['b1.md', 'b2.md', 'b3.md', 'b4.md', 'b5.md'];
    const nodes = [
      ...keysA.map((k) => md(k, { folder: 'docling_output' })),
      ...keysB.map((k) => md(k, { folder: 'other' })),
    ];
    const edges = [
      ...cliqueEdges(keysA.map((k) => `docling_output/${k}`)),
      ...cliqueEdges(keysB.map((k) => `other/${k}`)),
    ];
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });
    assert.deepEqual(c.clusters.map((x) => x.label).sort(), ['a1', 'other'], 'docling_output 不成名 → 仅代表篇；other 唯一 → 目录名');

    // 目录众数重名（同 folder 两簇、非容器）→ 两段式；无标签 → 类别=目录
    const mk = (sub: string, keys: string[]) =>
      keys.map((k) => md(k, { folder: `proj/${sub}` }));
    const pNodes = [...mk('v1', ['f.md', 'z1.md', 'z2.md', 'z3.md', 'z4.md']), ...mk('v2', ['f.md', 'z1.md', 'z2.md', 'z3.md', 'z4.md'])];
    const pEdges = [
      ...cliqueEdges(['proj/v1/f.md', 'proj/v1/z1.md', 'proj/v1/z2.md', 'proj/v1/z3.md', 'proj/v1/z4.md']),
      ...cliqueEdges(['proj/v2/f.md', 'proj/v2/z1.md', 'proj/v2/z2.md', 'proj/v2/z3.md', 'proj/v2/z4.md']),
    ];
    // 掺 11 个杂目录节点，proj/ 占 10/21 < 50% 不吃容器规则
    for (let i = 0; i < 11; i++) pNodes.push(md(`m${i}.md`, { folder: 'misc' }));
    const c3 = detectCommunities(graph(pNodes, pEdges), { minNodes: 0 });
    assert.equal(c3.clusters.length, 2);
    assert.deepEqual(
      c3.clusters.map((x) => x.label).sort(),
      ['proj · v1/f', 'proj · v2/f'],
      '目录重名两段式；代表篇同名 → 残余消歧带目录（共同上级往下取刚好区分的一级）',
    );
  });

  it('目录与另一簇的标签同名时保留唯一目录，只有标签簇加代表篇', () => {
    const a = ['加速度', '速度', '重力', '速度计', '重力场'].map(k => md(k + '.md', { folder: '力学', tags: ['物理'] }));
    const b = ['动量', '能量', '运动', '质量', '速度变化'].map(k => md(k + '.md', { folder: 'wiki', tags: ['力学'] }));
    const data = graph([...a, ...b], [a, b].flatMap(group => cliqueEdges(group.map(n => n.key))));
    const labels = () => detectCommunities(data, { minNodes: 0 }).clusters.map(c => c.label).sort();
    assert.deepEqual(labels(), ['力学', '力学 · 动量']);
    // 目录簇自己的标签没有被选用，不应迫使另一个簇加代表篇。
    for (const n of b) n.tags = ['物理'];
    data.nodes.push(...Array.from({ length: 10 }, (_, i) => md('extra' + i + '.md', { tags: ['其他'] })));
    assert.deepEqual(labels(), ['力学', '物理']);
  });

  it('代表篇文件名与唯一目录同名时，仅对代表篇加目录', () => {
    const { nodes, edges } = twoCliques('力学', ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'],
      'wiki/concepts', ['力学.md', '能量.md', '运动.md', '质量.md', '速度.md']);
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0 });
    assert.deepEqual(c.clusters.map(x => x.label).sort(), ['wiki/力学', '力学']);
  });

  it('根目录代表篇与唯一目录同名时，保留目录并仅给代表篇追加成员数', () => {
    const a = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'].map(k => md(k, { folder: '力学' }));
    const b = ['力学.md', '能量.md', '运动.md', '质量.md', '速度.md'].map(k => md(k));
    const data = graph([...a, ...b], [a, b].flatMap(group => cliqueEdges(group.map(n => n.key))));
    const c = detectCommunities(data, { minNodes: 0 });
    assert.deepEqual(c.clusters.map(x => x.label).sort(), ['力学', '力学·5']);
  });

  it('N9. 子域同规则：子层全集=父簇成员（父级通用标签在子层剔除），目录唯一仍优先', () => {
    // 两 K5（同目录 fsub）w10 桥 + 30 团膨胀器 → 顶层并成 10（>cap 8）→ 子切 [5,5]。
    // 全体 10 成员带「本体论」（子层 100% = 通用剔除）；a* 另带「概念」（5/10=50% 不通用）。
    const aKeys = ['a0.md', 'a1.md', 'a2.md', 'a3.md', 'a4.md'];
    const bKeys = ['b0.md', 'b1.md', 'b2.md', 'b3.md', 'b4.md'];
    const nodes = [
      ...aKeys.map((k) => md(k, { folder: 'fsub', tags: ['本体论', '概念'] })),
      ...bKeys.map((k) => md(k, { folder: 'fsub', tags: ['本体论'] })),
      ...Array.from({ length: 30 }, (_, i) => md(`x${i}.md`, { folder: 'fx' })),
    ];
    const edges = [
      ...cliqueEdges(aKeys.map((k) => `fsub/${k}`)),
      ...cliqueEdges(bKeys.map((k) => `fsub/${k}`)),
      ...cliqueEdges(Array.from({ length: 30 }, (_, i) => `fx/x${i}.md`)),
    ];
    for (let i = 0; i < 5; i++) {
      edges.push({ source: `fsub/a${i}.md`, target: `fsub/b${i}.md` });
      edges.push({ source: `fsub/a${i}.md`, target: `fsub/b${(i + 1) % 5}.md` });
    }
    const c = detectCommunities(graph(nodes, edges), { minNodes: 0, recurseCap: 8 });

    const merged = c.clusters.find((x) => x.size === 10)!;
    assert.ok(merged, 'w10 桥 + 膨胀器 → 顶层并成 10');
    assert.deepEqual(merged.children?.map((x) => x.size), [5, 5]);
    // 子层：fsub 100% = 容器；本体论 10/10 = 通用 → a 簇标签 = 概念（唯一），b 簇 = 代表篇 b0
    const childA = merged.children!.find((x) => x.memberIds.includes('fsub/a0.md'))!;
    const childB = merged.children!.find((x) => x.memberIds.includes('fsub/b0.md'))!;
    assert.equal(childA.label, '概念');
    assert.equal(childB.label, 'b0');
  });
});
