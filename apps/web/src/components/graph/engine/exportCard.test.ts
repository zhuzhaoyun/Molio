import { describe, it } from 'node:test';
import assert from 'node:assert';
import { LIGHT_THEME, DARK_THEME } from '../types.ts';
import {
  CARD_ASPECT_RATIO,
  cardInkFor,
  collectLegend,
  computeCardLayout,
  drawCard,
  pickCoreTopics,
  truncateTopic,
  type CardInk,
  type CardLayout,
} from './exportCard.ts';

/**
 * 「图谱卡片」的纯计算部分：核心主题、图例、墨色、版式几何、绘制调用。
 *
 * 出图的目标不是「更像截图」，而是「截图给不了的」：标题卡（库名/统计）、
 * 核心主题（引擎知道哪几个节点度数最高，截图不知道）、图例（颜色含义）、
 * 版式（生成端排版，不是事后裁）。
 *
 * 这里只测可算的部分；Pixi 取帧与 canvas 合成都是一次性调用，靠 E2E 兜底。
 */

const NODES = [
  { key: 'a', label: '共同犯罪' },
  { key: 'b', label: '主犯' },
  { key: 'c', label: '从犯' },
  { key: 'd', label: '正当防卫' },
  { key: 'x', label: '死链', dead: true },
];

const EDGES = [
  { source: 'a', target: 'b' },
  { source: 'a', target: 'c' },
  { source: 'b', target: 'c' },
  { source: 'd', target: 'a' },
  { source: 'a', target: 'missing' },
  { source: 'x', target: 'a' },
];

// ── pickCoreTopics ──

describe('pickCoreTopics', () => {
  it('ranks by degree over both edge directions', () => {
    // a: a-b, a-c, d-a = 3；b: a-b, b-c = 2；c: a-c, b-c = 2；d: 1
    const topics = pickCoreTopics(NODES, EDGES, 2);
    assert.strictEqual(topics[0], '共同犯罪');
    assert.ok(['主犯', '从犯'].includes(topics[1]), topics[1]);
  });

  it('ignores edges pointing at nodes that are not in the graph', () => {
    const topics = pickCoreTopics(NODES, EDGES, 4);
    assert.ok(!topics.includes('missing'));
  });

  it('never promotes dead-link placeholders to core topics', () => {
    // 死链节点在这张图里是个 hub（度数 2，并列最高）：不过滤就必然进榜
    const nodes = [
      { key: 'x', label: '死链', dead: true },
      { key: 'a', label: 'A' },
      { key: 'b', label: 'B' },
    ];
    const edges = [
      { source: 'x', target: 'a' },
      { source: 'x', target: 'b' },
      { source: 'a', target: 'b' },
    ];
    assert.ok(!pickCoreTopics(nodes, edges, 3).includes('死链'));
  });

  it('returns nothing when the graph has no links — there is no "core"', () => {
    assert.deepStrictEqual(pickCoreTopics(NODES, [], 3), []);
  });

  it('caps at max and never repeats a label', () => {
    const topics = pickCoreTopics(NODES, EDGES, 3);
    assert.strictEqual(new Set(topics).size, topics.length);
    assert.ok(topics.length <= 3);
  });

  it('truncates long labels so the card header cannot blow up', () => {
    const long = [
      { key: 'z', label: '这是一个非常非常长的节点标题用来测试截断' },
      { key: 'y', label: 'Y' },
      { key: 'w', label: 'W' },
    ];
    const topics = pickCoreTopics(long, [{ source: 'z', target: 'y' }, { source: 'z', target: 'w' }], 1);
    assert.strictEqual(topics[0], truncateTopic('这是一个非常非常长的节点标题用来测试截断'));
    assert.ok(topics[0].length <= 13);
  });
});

// ── collectLegend ──

describe('collectLegend', () => {
  const pages = ['concept', 'document', 'source', 'comparison', 'overview', 'session'].map(nodeType => ({ nodeType }));

  it('只列在屏类型，按筛选面板的固定顺序去重，并沿用三种笔记颜色', () => {
    assert.deepStrictEqual(collectLegend(pages, 'type', LIGHT_THEME), [
      { label: '文档 / 源文件', color: '#8899AA' },
      { label: '概念 / 实体', color: '#8B5CF6' },
      { label: '对比 / 问答', color: '#D97706' },
    ]);
  });

  it('对自定义类型显示中性标记，死链不冒充笔记', () => {
    const legend = collectLegend([{ nodeType: 'personal' }, { nodeType: 'document', dead: true }], 'type', DARK_THEME);
    assert.deepEqual(legend.map(item => item.label), ['其他', '死链接']);
    assert.equal(legend[1].color, DARK_THEME.deadNode);
  });

  it('枝干优先解释外环，其后只列普通笔记的类型', () => {
    for (const theme of [LIGHT_THEME, DARK_THEME]) {
      assert.deepStrictEqual(collectLegend([{ nodeType: 'wiki' }], 'uniform', theme), [
        { kind: 'ring', label: '主题簇', color: theme.clusterRing },
        { label: '文档 / 源文件', color: '#8899AA' },
      ]);
    }
  });

  it('社区模式单独说明颜色含义和未分组的灰色，不混入类型图例', () => {
    const legend = collectLegend(pages, 'community', LIGHT_THEME);
    assert.equal(legend[0].kind, 'hint');
    assert.match(legend[0].label, /社区/);
    assert.deepStrictEqual(legend[1], { label: '未分组或不足 3 篇', color: LIGHT_THEME.node });
    assert.equal(legend.length, 2);
  });
});

// ── cardInkFor ──

describe('cardInkFor', () => {
  it('uses dark ink on a light card', () => {
    const ink = cardInkFor('#FAFAFA');
    assert.ok(luminance(ink.title) < 0.3, ink.title);
  });

  it('uses light ink on a dark card', () => {
    const ink = cardInkFor('#0F1117');
    assert.ok(luminance(ink.title) > 0.6, ink.title);
  });

  it('gives muted text less contrast than the title', () => {
    const light = cardInkFor('#FFFFFF');
    assert.ok(luminance(light.muted) > luminance(light.title));
  });
});

// ── computeCardLayout ──

describe('computeCardLayout', () => {
  const natural = computeCardLayout({ graphW: 1200, graphH: 800, aspect: 'natural', hasTopics: true });

  it('keeps the graph at 1:1 in the natural layout (no resampling)', () => {
    assert.ok(natural);
    assert.strictEqual(natural.graphRect.w, 1200);
    assert.strictEqual(natural.graphRect.h, 800);
  });

  it('reserves a header above and a footer below the graph', () => {
    assert.ok(natural);
    assert.ok(natural.titleY < natural.graphRect.y);
    assert.ok(natural.ruleY > natural.graphRect.y + natural.graphRect.h);
    assert.ok(natural.height > natural.graphRect.y + natural.graphRect.h);
  });

  for (const aspect of ['square', 'portrait', 'wide'] as const) {
    it(`honours the ${aspect} aspect ratio`, () => {
      const l = computeCardLayout({ graphW: 1200, graphH: 800, aspect, hasTopics: true });
      assert.ok(l);
      // 圆整误差最多 1px
      assert.ok(Math.abs(l.width / l.height - CARD_ASPECT_RATIO[aspect]) < 0.002, `${l.width}x${l.height}`);
    });
  }

  it('never crops: the drawn graph stays inside its box and keeps its aspect', () => {
    for (const aspect of ['natural', 'square', 'portrait', 'wide'] as const) {
      const l = computeCardLayout({ graphW: 1200, graphH: 2400, aspect, hasTopics: true });
      assert.ok(l);
      assert.ok(l.graphRect.x >= l.graphBox.x - 1, aspect);
      assert.ok(l.graphRect.y >= l.graphBox.y - 1, aspect);
      assert.ok(l.graphRect.x + l.graphRect.w <= l.graphBox.x + l.graphBox.w + 1, aspect);
      assert.ok(l.graphRect.y + l.graphRect.h <= l.graphBox.y + l.graphBox.h + 1, aspect);
      assert.ok(Math.abs(l.graphRect.w / l.graphRect.h - 1200 / 2400) < 0.01, aspect);
    }
  });

  it('never upscales the bitmap', () => {
    const l = computeCardLayout({ graphW: 1200, graphH: 800, aspect: 'wide', hasTopics: false });
    assert.ok(l);
    assert.ok(l.graphRect.w <= 1200);
  });

  it('reclaims the topics line when there are no topics', () => {
    const withTopics = computeCardLayout({ graphW: 1200, graphH: 800, aspect: 'natural', hasTopics: true });
    const without = computeCardLayout({ graphW: 1200, graphH: 800, aspect: 'natural', hasTopics: false });
    assert.ok(withTopics && without);
    assert.ok(without.height < withTopics.height);
  });

  it('refuses to lay out an empty bitmap', () => {
    assert.strictEqual(computeCardLayout({ graphW: 0, graphH: 0, aspect: 'natural', hasTopics: false }), null);
  });

  it('drops the whole header when the info block is off (graph starts at the padding)', () => {
    assert.ok(natural);
    const l = computeCardLayout({
      graphW: 1200,
      graphH: 800,
      aspect: 'natural',
      hasTopics: true,
      includeInfo: false,
    });
    assert.ok(l);
    assert.strictEqual(l.graphBox.y, l.pad);
    assert.strictEqual(l.titleY, 0);
    assert.strictEqual(l.metaY, 0);
    assert.strictEqual(l.topicsY, 0);
    // 图本身不受影响：不裁切、也不放大
    assert.strictEqual(l.graphRect.w, 1200);
    assert.strictEqual(l.graphRect.h, 800);
    assert.ok(l.height < natural.height, `${l.height} vs ${natural.height}`);
  });

  it('still reserves footer room for the watermark when info is off', () => {
    const l = computeCardLayout({ graphW: 1200, graphH: 800, aspect: 'natural', includeInfo: false });
    assert.ok(l);
    assert.ok(l.height > l.graphRect.y + l.graphRect.h);
  });

  it('keeps the fixed aspect with the info block off', () => {
    for (const aspect of ['square', 'portrait', 'wide'] as const) {
      const l = computeCardLayout({ graphW: 1200, graphH: 800, aspect, includeInfo: false });
      assert.ok(l);
      assert.ok(Math.abs(l.width / l.height - CARD_ASPECT_RATIO[aspect]) < 0.002, `${l.width}x${l.height}`);
    }
  });
});

// ── 页脚不溢出（真实案例 2026-10-24：大图导出后图例/署名被卡底裁掉近半）──
//
// 根因：footerH 没把「图底 → 分隔线」的空隙算进预留，而图例基线按
// ruleY + 0.55×footerH + 0.36×legendFont 定位。legendFont 被 clamp 到上限 30
// （导出位图长边 ≥ ~2000 就命中——resolveExportScale 的目标长边恰是 2000），
// pad 继续随宽度按 4.5% 长，基线整个沉到卡底之下。
// 尺寸取导出位图的真实区间：目标长边 2000、上限 4096，外加免倍率的小图。

describe('computeCardLayout 页脚不溢出', () => {
  const cases = [
    { graphW: 800, graphH: 600 },
    { graphW: 1200, graphH: 800 },
    { graphW: 2000, graphH: 1300 },
    { graphW: 2048, graphH: 2048 },
    { graphW: 2880, graphH: 1800 },
    { graphW: 3500, graphH: 2400 },
    { graphW: 4096, graphH: 4096 },
  ];

  for (const { graphW, graphH } of cases) {
    it(`图例与署名的字身留在卡内（${graphW}x${graphH}）`, () => {
      for (const aspect of ['natural', 'square', 'portrait', 'wide'] as const) {
        const layout = computeCardLayout({ graphW, graphH, aspect, hasTopics: true });
        assert.ok(layout, `${graphW}x${graphH} ${aspect}`);
        // drawCard 的基线 = legendY + 0.36×legendFont；CJK 字身还要再往下探 ~0.25em
        const baseline = layout.legendY + Math.round(layout.legendFont * 0.36);
        const bottom = baseline + layout.legendFont * 0.25;
        assert.ok(
          bottom <= layout.height,
          `${graphW}x${graphH} ${aspect}: 字底 ${bottom.toFixed(1)} 超出卡底 ${layout.height}` +
            `（legendY=${layout.legendY} f=${layout.legendFont} pad=${layout.pad}）`,
        );
        // 圆点同样不许出界
        assert.ok(
          layout.legendY + layout.legendDot / 2 <= layout.height,
          `${graphW}x${graphH} ${aspect}: 图例圆点出界`,
        );
      }
    });
  }
});

// ── drawCard ──

class FakeCtx {
  font = '';
  fillStyle = '';
  strokeStyle = '';
  textAlign = '';
  textBaseline = '';
  fills: Array<{ color: string; x: number; y: number; w: number; h: number }> = [];
  images: Array<{ x: number; y: number; w: number; h: number }> = [];
  texts: Array<{ text: string; x: number; y: number; color: string; align: string }> = [];
  strokes = 0;
  saved = 0;
  restored = 0;

  save(): void { this.saved += 1; }
  restore(): void { this.restored += 1; }
  measureText(text: string): { width: number } { return { width: text.length * 8 }; }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.fills.push({ color: this.fillStyle, x, y, w, h });
  }
  drawImage(_img: unknown, x: number, y: number, w: number, h: number): void {
    this.images.push({ x, y, w, h });
  }
  beginPath(): void {}
  arc(): void {}
  fill(): void {}
  moveTo(): void {}
  lineTo(): void {}
  stroke(): void { this.strokes += 1; }
  fillText(text: string, x: number, y: number): void {
    this.texts.push({ text, x, y, color: this.fillStyle, align: this.textAlign });
  }
}

const INK: CardInk = { title: '#111', muted: '#666', rule: '#eee' };

describe('drawCard', () => {
  const layout = computeCardLayout({ graphW: 1200, graphH: 800, aspect: 'natural', hasTopics: true }) as CardLayout;
  const options = {
    title: '法考刑法',
    meta: '300 个节点 · 900 条连线',
    topics: '核心：共同犯罪 · 主犯 · 从犯',
    legend: [{ label: '文档 / 源文件', color: '#8899AA' }],
    watermark: 'Molio',
    ink: INK,
    bg: '#FAFAFA',
  };

  it('paints the card background before anything else', () => {
    const ctx = new FakeCtx();
    drawCard(ctx as unknown as CanvasRenderingContext2D, {} as CanvasImageSource, layout, options);
    assert.deepStrictEqual(ctx.fills[0], { color: '#FAFAFA', x: 0, y: 0, w: layout.width, h: layout.height });
  });

  it('draws the graph exactly into the computed rect', () => {
    const ctx = new FakeCtx();
    drawCard(ctx as unknown as CanvasRenderingContext2D, {} as CanvasImageSource, layout, options);
    assert.deepStrictEqual(ctx.images[0], {
      x: layout.graphRect.x,
      y: layout.graphRect.y,
      w: layout.graphRect.w,
      h: layout.graphRect.h,
    });
  });

  it('writes title, meta, topics, legend and watermark', () => {
    const ctx = new FakeCtx();
    drawCard(ctx as unknown as CanvasRenderingContext2D, {} as CanvasImageSource, layout, options);
    const texts = ctx.texts.map((t) => t.text);
    for (const expected of ['法考刑法', '300 个节点 · 900 条连线', '核心：共同犯罪 · 主犯 · 从犯', '文档 / 源文件', 'Molio']) {
      assert.ok(texts.includes(expected), `missing "${expected}" in ${JSON.stringify(texts)}`);
    }
  });

  it('right-aligns the watermark in the footer', () => {
    const ctx = new FakeCtx();
    drawCard(ctx as unknown as CanvasRenderingContext2D, {} as CanvasImageSource, layout, options);
    const wm = ctx.texts.find((t) => t.text === 'Molio');
    assert.ok(wm);
    assert.strictEqual(wm.align, 'right');
    assert.strictEqual(wm.x, layout.width - layout.pad);
    assert.ok(wm.y > layout.graphRect.y + layout.graphRect.h);
  });

  it('draws a ring on trunk cards and a written color key in community mode', () => {
    const draw = (mode: Parameters<typeof collectLegend>[1]) => {
      const ctx = new FakeCtx();
      const legend = collectLegend([{ nodeType: 'document' }], mode, LIGHT_THEME);
      drawCard(ctx as unknown as CanvasRenderingContext2D, {} as CanvasImageSource, layout, { ...options, legend });
      return ctx;
    };
    const trunk = draw('uniform');
    assert.equal(trunk.strokes, draw('type').strokes + 1);
    assert.ok(trunk.texts.some(t => t.text === '主题簇'));
    const multi = draw('cluster');
    assert.equal(multi.strokes, trunk.strokes);
    assert.ok(multi.texts.some(t => t.text.includes('同层') && t.text.includes('重复')));
    assert.ok(multi.texts.some(t => t.text.includes('源文件')));
    const community = draw('community');
    assert.ok(community.texts.some(t => t.text.includes('社区')));
    assert.ok(!community.texts.some(t => t.text.includes('源文件')));
  });

  it('skips the topics line when there is nothing to say', () => {
    const ctx = new FakeCtx();
    drawCard(ctx as unknown as CanvasRenderingContext2D, {} as CanvasImageSource, layout, { ...options, topics: '' });
    assert.ok(!ctx.texts.some((t) => t.text.startsWith('核心')));
  });

  it('keeps only the graph and the watermark when the info block is off', () => {
    const bare = computeCardLayout({
      graphW: 1200,
      graphH: 800,
      aspect: 'natural',
      includeInfo: false,
    }) as CardLayout;
    const ctx = new FakeCtx();
    drawCard(ctx as unknown as CanvasRenderingContext2D, {} as CanvasImageSource, bare, {
      ...options,
      includeInfo: false,
    });
    // 标题 / 统计 / 核心主题 / 图例全部不画；署名必须在（它不属于「信息」）
    assert.deepStrictEqual(ctx.texts.map((t) => t.text), ['Molio']);
    // 页脚分隔线也只属于信息区
    assert.strictEqual(ctx.strokes, 0);
    assert.strictEqual(ctx.images.length, 1);
  });

  it('restores the context it saved', () => {
    const ctx = new FakeCtx();
    drawCard(ctx as unknown as CanvasRenderingContext2D, {} as CanvasImageSource, layout, options);
    assert.strictEqual(ctx.saved, 1);
    assert.strictEqual(ctx.restored, 1);
  });
});

function luminance(color: string): number {
  const hex = color.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
