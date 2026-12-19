import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { GraphData, GraphNode, GraphCommunities } from '@molio/contracts';
import {
  buildTrunkScene,
  resolveTrunkView,
  trunkBlobRadius,
  trunkRingWidth,
  trunkEdgeWidth,
  trunkClusterColor,
  trunkExportMeta,
  budgetChildLabels,
  findClusterDeep,
  flattenSearchableClusters,
  topIdOf,
  filterTrunkLinks,
  trunkEdgeAlpha,
  childSceneOf,
  memberSubgraphOf,
  segmentRingAngles,
  revalidateNavStack,
  degenerateBannerKind,
  FULL_VIEW_READABLE_MAX,
  truncateTrunkLabel,
  trunkLabelCols,
  TRUNK_LABEL_MAX_COLS,
  type TrunkCluster,
  type TrunkNavEntry,
  type TrunkScene,
} from './trunkScene.ts';
import { NODE_TYPE_COLORS } from './types.ts';

/** trunkScene 纯模块的行为约定测试（设计 docs/2026-11-15-graph-trunk-view-design.md §4.2 + roadmap H1 代拍）。 */

function md(key: string, opts: { folder?: string; dead?: boolean } = {}): GraphNode {
  const path = opts.folder ? `${opts.folder}/${key}` : key;
  return {
    key: path,
    label: key.replace(/\.md$/, ''),
    path,
    linkCount: 0,
    nodeType: 'document',
    ...(opts.dead ? { deadLink: true } : {}),
  };
}

function communitiesFixture(): GraphCommunities {
  return {
    clusters: [
      { id: 'c1', label: '主题甲', memberIds: ['topic-a/a1.md', 'topic-a/a2.md'], size: 2 },
      { id: 'c2', label: '主题乙', memberIds: ['topic-b/b1.md', 'topic-b/b2.md'], size: 2 },
    ],
    hubIds: ['总目录.md'],
    links: [
      { source: 'c1', target: '总目录.md', weight: 2 },
      { source: 'c2', target: 'c1', weight: 3 },
    ],
    crumbCount: 5,
    quality: 'ok',
  };
}

function graphFixture(): GraphData {
  return {
    nodes: [
      md('总目录.md'),
      ...['a1.md', 'a2.md'].map((k) => md(k, { folder: 'topic-a' })),
      ...['b1.md', 'b2.md'].map((k) => md(k, { folder: 'topic-b' })),
      md('__dead__x.md', { dead: true }),
      md('lonely.md'),
    ],
    edges: [
      { source: 'topic-a/a1.md', target: 'topic-a/a2.md' },
      { source: 'topic-b/b1.md', target: 'topic-b/b2.md' },
      { source: 'topic-a/a1.md', target: '总目录.md' },
      { source: 'topic-a/a2.md', target: '总目录.md' },
      { source: 'topic-b/b2.md', target: '总目录.md' },
      { source: '总目录.md', target: '__dead__x.md' }, // 幻影边：不计 hub 度数
    ],
    deadLinks: [],
    communities: communitiesFixture(),
  };
}

describe('buildTrunkScene', () => {
  it('① 派生 hubs（真实度数）/clusters/links/crumbCount/quality', () => {
    const s = buildTrunkScene(graphFixture())!;
    assert.ok(s);
    assert.deepEqual(s.hubs, [
      { key: '总目录.md', label: '总目录', path: '总目录.md', nodeType: 'document', linkCount: 3 },
    ], 'hub 度数=3 条真实边（幻影边剔除）');
    assert.deepEqual(s.clusters.map((c) => c.id), ['c1', 'c2']);
    assert.deepEqual(s.clusters[0]!.memberIds, ['topic-a/a1.md', 'topic-a/a2.md']);
    assert.deepEqual(s.links, [
      { source: 'c2', target: 'c1', weight: 3 },
      { source: 'c1', target: '总目录.md', weight: 2 },
    ], '聚合边过 LOD 后透传（filterTrunkLinks 按 weight 降序；端点序由 daemon 规范化）');
    assert.equal(s.crumbCount, 5);
    assert.equal(s.quality, 'ok');
  });

  it('② communities 缺失或 clusters 空 → null', () => {
    const noComm = { ...graphFixture(), communities: undefined };
    assert.equal(buildTrunkScene(noComm), null);
    const emptyClusters = {
      ...graphFixture(),
      communities: { ...communitiesFixture(), clusters: [] },
    };
    assert.equal(buildTrunkScene(emptyClusters), null);
  });

  it('③ hub 度数剔死链幻影边（daemon 同口径防御）', () => {
    const s = buildTrunkScene(graphFixture())!;
    assert.equal(s.hubs[0]!.linkCount, 3, '总目录 4 条边中 1 条指向幻影 → 度数 3');
  });

  it('③b 引用不存在节点的边不计度数（防御：不抛错）', () => {
    const g = graphFixture();
    g.edges.push({ source: '总目录.md', target: 'nope.md' });
    const s = buildTrunkScene(g)!;
    assert.equal(s.hubs[0]!.linkCount, 3);
  });
});

describe('resolveTrunkView', () => {
  const base = {
    scope: null,
    scene: buildTrunkScene(graphFixture()),
    globalView: 'trunk' as const,
    showOrphans: true,
    showDeadLinks: true,
    visibleTypes: [],
    companion: false,
  };

  it('④a 全条件满足 → ok/active', () => {
    const r = resolveTrunkView(base);
    assert.deepEqual(r, { active: true, reason: 'ok' });
  });

  it('④b 用户关了枝干 → off', () => {
    const r = resolveTrunkView({ ...base, globalView: 'full' });
    assert.deepEqual(r, { active: false, reason: 'off' });
  });

  it('④c scope 非 null / companion / clusters 空 → no-communities', () => {
    assert.deepEqual(resolveTrunkView({ ...base, scope: { type: 'file', path: 'a.md' } }), { active: false, reason: 'no-communities' });
    assert.deepEqual(resolveTrunkView({ ...base, companion: true }), { active: false, reason: 'no-communities' });
    assert.deepEqual(resolveTrunkView({ ...base, scene: null }), { active: false, reason: 'no-communities' });
  });

  it('④d 筛选偏离默认（三开关任一）→ filters', () => {
    assert.deepEqual(resolveTrunkView({ ...base, showOrphans: false }), { active: false, reason: 'filters' });
    assert.deepEqual(resolveTrunkView({ ...base, showDeadLinks: false }), { active: false, reason: 'filters' });
    assert.deepEqual(resolveTrunkView({ ...base, visibleTypes: ['document'] }), { active: false, reason: 'filters' });
  });

  it('④e reason 优先级：off 与 filters 同时成立 → filters 优先（用户看得到为什么）', () => {
    const r = resolveTrunkView({ ...base, globalView: 'full', showOrphans: false });
    assert.deepEqual(r, { active: false, reason: 'filters' });
  });
});

describe('渲染公式', () => {
  it('⑤a trunkBlobRadius：size 324 → 22（4 + √324）', () => {
    assert.equal(trunkBlobRadius(324), 22);
    assert.equal(trunkBlobRadius(1), 5);
  });

  it('⑤b trunkEdgeWidth：weight 1 → 1；weight 58 → 1+log2(58)', () => {
    assert.equal(trunkEdgeWidth(1), 1);
    assert.ok(Math.abs(trunkEdgeWidth(58) - (1 + Math.log2(58))) < 1e-9);
    assert.equal(trunkEdgeWidth(0), 1, 'weight<1 钳到 1');
  });

  it('⑤b′ trunkRingWidth：随半径成比例、夹 [4, 8]（round 6 环带取值范围）', () => {
    assert.equal(trunkRingWidth(6.2), 4, '最小簇（size 5，r≈6.2）钳下限');
    assert.equal(trunkRingWidth(14.2), 4, 'r 14.2 仍在下限（14.2×0.28≈3.98）');
    assert.ok(Math.abs(trunkRingWidth(20) - 5.6) < 1e-9, '比例段：20×0.28');
    assert.ok(Math.abs(trunkRingWidth(28.1) - 7.868) < 1e-3, '其他-581 级簇（r≈28.1）仍比例段');
    assert.equal(trunkRingWidth(40), 8, '巨簇钳上限（40×0.28=11.2 → 8）');
    assert.equal(trunkRingWidth(200), 8, '超大簇不随盘面无限变粗');
    // 单调不降（比例段线性、两端钳平）
    for (let r = 4; r <= 60; r += 0.5) {
      assert.ok(trunkRingWidth(r + 0.5) >= trunkRingWidth(r), `r=${r} 单调`);
    }
  });

  it('⑤c trunkClusterColor：确定性 + 落在调色板内', () => {
    const palette = [...new Set(Object.values(NODE_TYPE_COLORS))];
    for (const id of ['c1', 'c2', 'c3', 'c10', 'c40']) {
      const c1 = trunkClusterColor(id);
      const c2 = trunkClusterColor(id);
      assert.equal(c1, c2, `${id} 两次同色`);
      assert.ok(palette.includes(c1), `${id} 色 ${c1} ∈ 调色板`);
    }
  });

  it('⑥ trunkExportMeta：trunk 态出图统计描述画面上的 trunk 对象（终审 Important-3）', () => {
    const s = buildTrunkScene(graphFixture())!; // 2 簇 1 hub
    assert.equal(trunkExportMeta(s, '簇', '枢纽'), '簇 2 · 枢纽 1');
    const noHub = { ...s, hubs: [] };
    assert.equal(trunkExportMeta(noHub, '簇', '枢纽'), '簇 2');
    const noCluster = { ...s, clusters: [] };
    assert.equal(trunkExportMeta(noCluster, '簇', '枢纽'), '枢纽 1');
  });
  // ⑦ expanded 用例随进入式导航 T3 删除（就地展开机器不在，签名收为三参）
});

describe('degenerate 横幅分治（round 6：按库规模拍板）', () => {
  it('quality ok → null；可全量读库 → advice；巨库 → info（阈值边界含等号钉）', () => {
    assert.equal(degenerateBannerKind('ok', 5000), null);
    assert.equal(degenerateBannerKind('degenerate', 0), 'advice');
    assert.equal(degenerateBannerKind('degenerate', FULL_VIEW_READABLE_MAX), 'advice', '边界含等号');
    assert.equal(degenerateBannerKind('degenerate', FULL_VIEW_READABLE_MAX + 1), 'info');
    assert.equal(degenerateBannerKind('degenerate', 7039), 'info', 'digitaleemployee 级巨库');
  });

  it('buildTrunkScene 透传 otherHeldShare（旧 payload 缺省 → undefined）', () => {
    const data = graphFixture();
    assert.equal(buildTrunkScene(data)!.otherHeldShare, undefined);
    const withShare = buildTrunkScene({
      ...data,
      communities: { ...data.communities!, otherHeldShare: 0.456 },
    })!;
    assert.equal(withShare.otherHeldShare, 0.456);
  });
});

// ─── 嵌套子域（换核设计 §五：形态 A；layoutChildClusters/blendChildPlacements/planChildCorrections
// 的用例随进入式导航 T1 移除——旧排布机器由 T3 删除，此处不再为其钉行为）───
describe('嵌套子域（budgetChildLabels / children 透传）', () => {
  const mkChildren = (sizes: number[]): TrunkCluster[] =>
    sizes.map((s, i) => ({ id: `c1.${i + 1}`, label: `子域${i + 1}`, size: s, memberIds: [] }));

  it('⑩ 标签预算：size 降序前 5 常显，其余 +K；同 size 按 id 稳定', () => {
    const children = mkChildren([50, 40, 30, 20, 10, 5, 3, 2]);
    const b = budgetChildLabels(children);
    assert.deepEqual(b.visible, ['c1.1', 'c1.2', 'c1.3', 'c1.4', 'c1.5']);
    assert.equal(b.overflow, 3);
    // 同 size 平票按 id 字典序
    const tie = budgetChildLabels(mkChildren([9, 9, 9, 9, 9, 9, 9]), 5);
    assert.deepEqual(tie.visible, ['c1.1', 'c1.2', 'c1.3', 'c1.4', 'c1.5']);
    assert.equal(tie.overflow, 2);
    // ≤5 全显不溢出
    assert.deepEqual(budgetChildLabels(mkChildren([5, 4, 3])), { visible: ['c1.1', 'c1.2', 'c1.3'], overflow: 0 });
  });

  it('⑪ children 透传：payload 带 children 进 scene（递归）；无 children 平面（fail-open）', () => {
    const base = communitiesFixture();
    const nested: GraphCommunities = {
      ...base,
      clusters: [
        {
          ...base.clusters[0]!,
          children: [
            { id: 'c1.1', label: 'fa/a·5', memberIds: ['topic-a/a1.md'], size: 1, children: [{ id: 'c1.1.1', label: 'x·1', memberIds: ['topic-a/a1.md'], size: 1 }] },
            { id: 'c1.2', label: 'fb/b·1', memberIds: ['topic-a/a2.md'], size: 1 },
          ],
        },
        base.clusters[1]!,
      ],
    };
    const g = { ...graphFixture(), communities: nested };
    const scene = buildTrunkScene(g)!;
    assert.equal(scene.clusters[0]!.children?.length, 2);
    assert.equal(scene.clusters[0]!.children![0]!.children![0]!.id, 'c1.1.1');
    // 旧 payload（无 children）→ 全部平面
    const flat = buildTrunkScene(graphFixture())!;
    for (const c of flat.clusters) assert.equal(c.children, undefined);
  });

  it('⑫ findClusterDeep：嵌套 id 深解析（含孙代）；不存在 → null', () => {
    const base = communitiesFixture();
    const nested: GraphCommunities = {
      ...base,
      clusters: [
        {
          ...base.clusters[0]!,
          children: [
            { id: 'c1.1', label: 'a', memberIds: ['topic-a/a1.md'], size: 1, children: [{ id: 'c1.1.1', label: 'x', memberIds: ['topic-a/a1.md'], size: 1 }] },
            { id: 'c1.2', label: 'b', memberIds: ['topic-a/a2.md'], size: 1 },
          ],
        },
        base.clusters[1]!,
      ],
    };
    const scene = buildTrunkScene({ ...graphFixture(), communities: nested })!;
    assert.equal(findClusterDeep(scene.clusters, 'c1')!.label, '主题甲');
    assert.equal(findClusterDeep(scene.clusters, 'c1.2')!.label, 'b');
    assert.equal(findClusterDeep(scene.clusters, 'c1.1.1')!.label, 'x');
    assert.equal(findClusterDeep(scene.clusters, 'c9'), null);
  });

  it('⑭ 搜索拍平：子域主标签=子域名（简洁），跨父簇重名才带「父 › 子」消歧（簇名自带「 · 」后无空格点号会连串）', () => {
    const clusters: TrunkCluster[] = [
      { id: 'c1', label: '工厂', size: 100, memberIds: [], children: [
        { id: 'c1.1', label: 'V1.6', size: 60, memberIds: [] },
        { id: 'c1.2', label: 'wiki', size: 40, memberIds: [] },
      ] },
      { id: 'c2', label: '培训', size: 30, memberIds: [], children: [
        { id: 'c2.1', label: 'wiki', size: 20, memberIds: [] },
      ] },
    ];
    const flat = flattenSearchableClusters(clusters);
    assert.deepEqual(
      flat.map((x) => [x.id, x.label]),
      [
        ['c1', '工厂'],
        ['c1.1', 'V1.6'], // 无重名 → 纯子域名
        ['c1.2', '工厂 › wiki'], // 跨父簇重名 → 带父缀消歧（面包屑同款视觉语言）
        ['c2', '培训'],
        ['c2.1', '培训 › wiki'],
      ],
    );
  });

  it('⑯ 聚合边 LOD：w<minWeight 滤除、每簇 top-N 封顶、确定性', () => {
    const mk = (s: string, t: string, w: number) => ({ source: s, target: t, weight: w });
    const links = [
      mk('c1', 'c2', 10),
      mk('c1', 'c3', 1), // 弱边滤除
      mk('c1', 'c4', 8),
      mk('c1', 'c5', 7),
      mk('c1', 'c6', 6),
      mk('c1', 'c7', 5),
      mk('c1', 'c8', 4),
      mk('c1', 'c9', 3),
      mk('c2', 'c4', 9),
      mk('hub.md', 'c1', 100),
    ];
    const out = filterTrunkLinks(links, { minWeight: 2, perClusterTop: 3 });
    // w=1 滤除；按权降序贪心：hub(100)、c1-c2(10)、c2-c4(9)、c1-c4(8)；
    // c1 度到 3 后 c1-c5(7) 起全让位
    assert.deepEqual(
      out.map((l) => `${l.source}-${l.target}:${l.weight}`),
      ['hub.md-c1:100', 'c1-c2:10', 'c2-c4:9', 'c1-c4:8'],
    );
    assert.equal(out.filter((l) => l.source === 'c1' || l.target === 'c1').length, 3, 'c1 封顶 3 根');
    assert.equal(filterTrunkLinks(links, { minWeight: 2, perClusterTop: 0 }).length, 9, '不限时仅滤弱边');
    assert.deepEqual(filterTrunkLinks(links), filterTrunkLinks(links), '确定性');
  });

  it('⑯b 边透明度分级：强边 0.7 / 中 0.45 / 弱 0.22', () => {
    assert.equal(trunkEdgeAlpha(264), 0.7);
    assert.equal(trunkEdgeAlpha(50), 0.7);
    assert.equal(trunkEdgeAlpha(10), 0.45);
    assert.equal(trunkEdgeAlpha(9), 0.22);
  });

  it('⑮ topIdOf 归一：嵌套 id → 一级簇 id（blob 节点身份恒为一级 id）', () => {
    assert.equal(topIdOf('c1'), 'c1');
    assert.equal(topIdOf('c1.2'), 'c1');
    assert.equal(topIdOf('c1.2.3'), 'c1');
  });
});

// ─── 进入式导航（2026-12-03-graph-enter-navigation：进入单焦点模型的纯函数层，T2/T3 消费）───

describe('childSceneOf', () => {
  /** 两子簇复合簇：子域甲（size 5，3 成员）/ 子域乙（size 3，2 成员） */
  function twoChildCluster(): TrunkCluster {
    return {
      id: 'c1',
      label: '主题甲',
      size: 5,
      memberIds: ['topic-a/a1.md', 'topic-a/a2.md', 'topic-a/a3.md', 'topic-b/b1.md', 'topic-b/b2.md'],
      children: [
        { id: 'c1.1', label: '子域甲', size: 5, memberIds: ['topic-a/a1.md', 'topic-a/a2.md', 'topic-a/a3.md'] },
        { id: 'c1.2', label: '子域乙', size: 3, memberIds: ['topic-b/b1.md', 'topic-b/b2.md'] },
      ],
    };
  }

  it('⑰ children → L1 场景（blobs=children、hubs 空、crumbCount 0、quality ok）', () => {
    const s = childSceneOf(twoChildCluster(), graphFixture())!;
    assert.ok(s);
    assert.deepEqual(s.clusters.map((c) => [c.id, c.size]), [['c1.1', 5], ['c1.2', 3]], 'size 透传');
    assert.deepEqual(s.hubs, [], 'L1 层无 hub');
    assert.equal(s.crumbCount, 0);
    assert.equal(s.quality, 'ok');
  });

  it('⑰b 无 children（缺省/空数组）→ null（叶子簇走成员层）', () => {
    const leaf: TrunkCluster = { id: 'c2', label: '主题乙', size: 2, memberIds: ['topic-b/b1.md', 'topic-b/b2.md'] };
    assert.equal(childSceneOf(leaf, graphFixture()), null);
    assert.equal(childSceneOf({ ...leaf, children: [] }, graphFixture()), null);
  });

  it('⑰c 聚合边按 memberIds 从全图边聚合（跨子簇 2 条 → weight 2；端点在外 → 丢弃）', () => {
    const g = graphFixture();
    g.edges = [
      { source: 'topic-a/a1.md', target: 'topic-a/a2.md' }, // A 内部：不计
      { source: 'topic-a/a3.md', target: 'topic-b/b1.md' }, // A→B
      { source: 'topic-b/b2.md', target: 'topic-a/a2.md' }, // B→A（方向无关，同 pair 聚合）
      { source: 'topic-b/b1.md', target: '总目录.md' }, // 端点在子簇外：丢弃
    ];
    const s = childSceneOf(twoChildCluster(), g)!;
    assert.deepEqual(s.links, [{ source: 'c1.1', target: 'c1.2', weight: 2 }], '恰 1 条 pair，端点序归一（c1.1<c1.2）');
  });

  it('⑰d 聚合确定性：同输入两次 deepEqual + (source,target) 字典序', () => {
    const cluster: TrunkCluster = {
      id: 'c1',
      label: '主题甲',
      size: 7,
      memberIds: ['a1.md', 'a2.md', 'a3.md', 'b1.md', 'b2.md', 'd1.md', 'd2.md'],
      children: [
        { id: 'c1.1', label: '甲', size: 3, memberIds: ['a1.md', 'a2.md', 'a3.md'] },
        { id: 'c1.2', label: '乙', size: 2, memberIds: ['b1.md', 'b2.md'] },
        { id: 'c1.3', label: '丙', size: 2, memberIds: ['d1.md', 'd2.md'] },
      ],
    };
    const g: GraphData = {
      nodes: [],
      edges: [
        { source: 'b1.md', target: 'd1.md' }, // c1.2→c1.3
        { source: 'a1.md', target: 'd2.md' }, // c1.1→c1.3
        { source: 'a3.md', target: 'b2.md' }, // c1.1→c1.2
        { source: 'd2.md', target: 'a2.md' }, // c1.3→c1.1（同 pair 累计）
        { source: 'ghost.md', target: 'b1.md' }, // 端点不在任何 child：丢弃
      ],
      deadLinks: [],
    };
    const s1 = childSceneOf(cluster, g)!;
    const s2 = childSceneOf(cluster, g)!;
    assert.deepEqual(s1, s2, '同输入两次逐字段相等');
    assert.deepEqual(
      s1.links.map((l) => `${l.source}-${l.target}:${l.weight}`),
      ['c1.1-c1.2:1', 'c1.1-c1.3:2', 'c1.2-c1.3:1'],
      '按 (source,target) 字典序',
    );
  });

  it('⑰e 两层嵌套（child 自带 children）→ L1 场景透传孙层', () => {
    const cluster = twoChildCluster();
    cluster.children![0]!.children = [{ id: 'c1.1.1', label: '孙域', size: 2, memberIds: ['topic-a/a1.md', 'topic-a/a2.md'] }];
    const s = childSceneOf(cluster, graphFixture())!;
    assert.deepEqual(s.clusters[0]!.children?.map((c) => c.id), ['c1.1.1'], '孙层原样透传');
    assert.equal(s.clusters[0]!.size, 5);
  });
});

describe('memberSubgraphOf', () => {
  it('⑱ nodes/edges 裁到 memberIds 内（死链节点保留、输出顺序=graph 原顺序、memberIds 顺序无关）', () => {
    const cluster: TrunkCluster = {
      id: 'c1',
      label: '主题甲',
      size: 3,
      // 刻意乱序 + 含死链幻影 key：顺序无关、不过滤
      memberIds: ['__dead__x.md', 'topic-a/a2.md', 'topic-a/a1.md'],
    };
    const sub = memberSubgraphOf(cluster, graphFixture());
    assert.deepEqual(
      sub.nodes.map((n) => n.key),
      ['topic-a/a1.md', 'topic-a/a2.md', '__dead__x.md'],
      '输出顺序 = graph 原顺序（非 memberIds 顺序）',
    );
    assert.equal(sub.nodes.find((n) => n.key === '__dead__x.md')?.deadLink, true, '死链节点保留（不过滤）');
    assert.deepEqual(sub.edges, [{ source: 'topic-a/a1.md', target: 'topic-a/a2.md' }], '只留两端都在场的边');
  });

  it('⑱b 空 memberIds → 空数组（不抛错）', () => {
    const sub = memberSubgraphOf({ id: 'c9', label: '空簇', size: 0, memberIds: [] }, graphFixture());
    assert.deepEqual(sub, { nodes: [], edges: [] });
  });
});

describe('segmentRingAngles', () => {
  const GAP = Math.PI / 45; // 4°

  it('⑲ ≤6 段 + 段缝存在 + 总跨度=2π − 段数×gap（7 个 size 取前 6 段）', () => {
    const out = segmentRingAngles([100, 80, 60, 40, 20, 10, 5]);
    assert.equal(out.length, 6, '超过 maxSegments(6) 截断');
    for (const seg of out) assert.ok(seg.end - seg.start > 0, '每段弧长 > 0');
    for (let i = 1; i < out.length; i++) {
      assert.ok(Math.abs(out[i]!.start - out[i - 1]!.end - GAP) < 1e-9, `相邻段间隔 = gapRad（第 ${i} 缝）`);
    }
    assert.equal(out[0]!.start, -Math.PI / 2, '首段从 12 点钟（−π/2）起');
    const last = out[out.length - 1]!;
    assert.ok(Math.abs(last.end - (-Math.PI / 2 + 2 * Math.PI - GAP)) < 1e-9, '末段 end = −π/2 + 2π − gap（环绕缝收口）');
    // 弧长 ∝ size：段弧长和 = 2π − 段数×gap
    const arcSum = out.reduce((s, seg) => s + (seg.end - seg.start), 0);
    assert.ok(Math.abs(arcSum - (2 * Math.PI - 6 * GAP)) < 1e-9, '弧净占 2π − 6·gap');
    // 弧长比例：最大段是最小段的 10 倍（100 vs 10）
    const l0 = out[0]!.end - out[0]!.start;
    const l5 = out[5]!.end - out[5]!.start;
    assert.ok(Math.abs(l0 / l5 - 10) < 1e-9, '段长 ∝ size');
  });

  it('⑲b 单段占满（2π − gap）；opts 覆盖 maxSegments/gapRad', () => {
    const one = segmentRingAngles([42]);
    assert.deepEqual(one.length, 1);
    assert.equal(one[0]!.start, -Math.PI / 2);
    assert.ok(Math.abs(one[0]!.end - (-Math.PI / 2 + 2 * Math.PI - GAP)) < 1e-9, '单段弧长 = 2π − gap');

    const two = segmentRingAngles([1, 1, 1], { maxSegments: 2, gapRad: 0.1 });
    assert.equal(two.length, 2, 'opts.maxSegments 生效');
    assert.ok(Math.abs(two[1]!.start - two[0]!.end - 0.1) < 1e-9, 'opts.gapRad 生效');
  });

  it('⑲c sizes 空 → []；确定性（同输入两次逐字段相等；乱序输入按 size 降序归一）', () => {
    assert.deepEqual(segmentRingAngles([]), []);
    const sizes = [40, 100, 20, 80, 60, 10];
    const a = segmentRingAngles(sizes);
    const b = segmentRingAngles(sizes);
    assert.deepEqual(a, b);
    assert.deepEqual(a, segmentRingAngles([100, 80, 60, 40, 20, 10]), '与手排降序输入结果一致');
  });
});

describe('revalidateNavStack', () => {
  const nextRoot: TrunkScene = {
    hubs: [],
    clusters: [
      {
        id: 'c1',
        label: '主题甲',
        size: 4,
        memberIds: ['a.md', 'b.md', 'c.md', 'd.md'],
        children: [
          {
            id: 'c1.1',
            label: '子域甲',
            size: 3,
            memberIds: ['a.md', 'b.md', 'c.md'],
            children: [{ id: 'c1.1.1', label: '孙域', size: 2, memberIds: ['a.md', 'b.md'] }],
          },
        ],
      },
    ],
    links: [],
    crumbCount: 0,
    quality: 'ok',
  };

  it('⑳ 目标消失 → 截断到消失层之前', () => {
    const stack: TrunkNavEntry[] = [
      { kind: 'root' },
      { kind: 'cluster', clusterId: 'c1', memberIds: ['a.md', 'b.md', 'c.md', 'd.md'] },
      { kind: 'members', clusterId: 'c9', memberIds: ['x.md'] }, // c9 在新场景不存在
    ];
    assert.deepEqual(revalidateNavStack(stack, nextRoot), [
      { kind: 'root' },
      { kind: 'cluster', clusterId: 'c1', memberIds: ['a.md', 'b.md', 'c.md', 'd.md'] },
    ]);
  });

  it('⑳b 重合度 <0.8 → 截断（旧 [a,b,c,d,e] 新 [a,b] → 0.4）', () => {
    const stack: TrunkNavEntry[] = [
      { kind: 'root' },
      { kind: 'cluster', clusterId: 'c1', memberIds: ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'] },
    ];
    // nextRoot.c1.memberIds = [a,b,c,d] → 交集 4 / 旧 5 = 0.8，先构造更低重合度的场景
    const shrunk: TrunkScene = {
      ...nextRoot,
      clusters: [{ ...nextRoot.clusters[0]!, memberIds: ['a.md', 'b.md'], size: 2, children: undefined }],
    };
    const out = revalidateNavStack(stack, shrunk);
    assert.deepEqual(out, [{ kind: 'root' }], '交集 2 / 旧 5 = 0.4 < 0.8 → 只剩 root');
  });

  it('⑳c ≥0.8 保留（0.8 边界）+ root 恒在 + 无深度上限（三层栈全保留）', () => {
    const stack: TrunkNavEntry[] = [
      { kind: 'root' },
      // 旧 5 成员 vs 新 4 成员（a,b,c,d）→ 交集 4/5 = 0.8，恰好压线保留
      { kind: 'cluster', clusterId: 'c1', memberIds: ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'] },
      { kind: 'cluster', clusterId: 'c1.1', memberIds: ['a.md', 'b.md', 'c.md'] }, // 深查找命中孙层之上的子代
      { kind: 'members', clusterId: 'c1.1.1', memberIds: ['a.md', 'b.md'] }, // 深查找穿透两层 children
    ];
    const out = revalidateNavStack(stack, nextRoot);
    assert.deepEqual(out, stack, '三层导航条目全保留（无深度上限），root 恒在首位');
    assert.equal(out[0]!.kind, 'root');
  });
});

describe('画布簇标签截断（簇命名「类别 · 代表篇」防挤占）', () => {
  it('trunkLabelCols：CJK 算 2 列其余 1 列', () => {
    assert.equal(trunkLabelCols('电化学'), 6);
    assert.equal(trunkLabelCols('ABC'), 3);
    assert.equal(trunkLabelCols('力学 · a4'), 9, '力2+学2+空1+·1+空1+a1+41 = 9');
  });

  it('truncateTrunkLabel：超限截断加省略号，短名原样返回（同一字符串对象语义）', () => {
    const full = '人物 · creative-builder-vs-deep-expert';
    assert.equal(truncateTrunkLabel('电化学'), '电化学');
    const cut = truncateTrunkLabel(full);
    assert.ok(trunkLabelCols(cut) <= TRUNK_LABEL_MAX_COLS, `截断后须 ≤ ${TRUNK_LABEL_MAX_COLS} 列，实得 ${cut}`);
    assert.ok(cut.endsWith('…'), '截断以省略号收尾');
    assert.ok(full.startsWith(cut.slice(0, -1)), '截断保留前缀');
    // 边界：恰好 32 列不截
    const exact = '一'.repeat(16);
    assert.equal(trunkLabelCols(exact), 32);
    assert.equal(truncateTrunkLabel(exact), exact);
    const over = '一'.repeat(17);
    assert.ok(trunkLabelCols(truncateTrunkLabel(over)) <= TRUNK_LABEL_MAX_COLS, '截断体+省略号 ≤ 上限（CJK 尾部留余量）');
  });
});
