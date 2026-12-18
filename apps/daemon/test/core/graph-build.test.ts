import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { buildGraph, filterCachedLocalGraph, filterLocalGraph } from '../../src/core/graph-build.js';

it('局部图保留原图顺序、邻居间的边和共享死链，缓存按图快照隔离', () => {
  const dir = makeVault(['a/x.md', '[[z]] [[y]] [[lost]]'], ['a/y.md', '[[z]] [[lost]]'],
    ['b/z.md', '[[lost]]'], ['b/isolated.md', '']);
  for (let i = 0; i < 24; i++) writeFileSync(join(dir, i + '.md'), '');
  const graph = buildGraph(dir);
  const scope = { type: 'dir', path: 'a' } as const;
  assert.deepEqual(filterLocalGraph(graph, scope).nodes.map(n => n.key), ['a/x.md', 'a/y.md', '__dead__lost']);
  for (const path of ['a/x.md', 'a/y.md', 'b/z.md', 'not-found.md', 'b/isolated.md']) {
    const file = { type: 'file', path, depth: 1 } as const;
    assert.deepEqual(filterCachedLocalGraph(graph, file), filterLocalGraph(graph, file));
    const empty = { ...graph, edges: [], nodes: [], deadLinks: [] };
    assert.deepEqual(filterCachedLocalGraph(empty, file).nodes, []);
  }
});

it('混合行内代码、围栏和普通链接，重叠区间不会吞掉后面的正文', () => {
  const body = '`[[hidden]]` [[yes]]\n```md\n`[[hidden2]]`\n[[hidden3]]\n```\n[[after]]';
  const graph = buildGraph(makeVault(['source.md', body.repeat(80)]));
  assert.deepEqual(graph.deadLinks.map(d => d.targetName), ['yes', 'after']);
});

/**
 * core/graph-build.ts 的实现不变量（与 test/routes/graph.test.ts 的解析行为测试互补）。
 *
 * 这里的判据是「读了几次盘」——行为测试看不出这个：旧实现每个 md 读两遍（一遍
 * 只为 frontmatter 判类型，一遍解析 wikilink），图长得一模一样，但大库（6.5k md /
 * 110MB）白付一倍 IO。合并后必须每个文件恰好读一次，且类型/链接都还对。
 */

const dirs: string[] = [];

function makeVault(...files: Array<[rel: string, content: string]>): string {
  const d = mkdtempSync(join(tmpdir(), 'molio-graph-build-'));
  dirs.push(d);
  for (const [rel, content] of files) {
    const abs = join(d, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, { encoding: 'utf-8' });
  }
  return d;
}

after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('buildGraph 读盘次数', () => {
  it('每个 md 只读一次（类型与链接共用同一次读取）', () => {
    const vault = makeVault(
      ['a.md', '---\ntype: concept\n---\n\n# A\n\n[[b]]\n'],
      ['b.md', '# B\n\n[[ghost]]\n'],
      ['dir/c.md', '# C\n\n[[a]]\n'],
    );

    const reads = new Map<string, number>();
    const g = buildGraph(vault, {
      readFile: (absPath) => {
        reads.set(absPath, (reads.get(absPath) ?? 0) + 1);
        return readFileSync(absPath, 'utf-8');
      },
    });

    assert.deepEqual(
      [...reads.entries()].filter(([, n]) => n > 1),
      [],
      '任何 md 被读超过一次都说明双读又回来了',
    );
    assert.equal(reads.size, 3, '三个 md 各读一次');

    // 单次读取仍要同时喂饱两条用途：frontmatter 类型 + 链接解析
    assert.equal(g.nodes.find((n) => n.key === 'a.md')?.nodeType, 'concept');
    assert.equal(g.nodes.find((n) => n.key === 'b.md')?.nodeType, 'document');
    assert.equal(g.nodes.find((n) => n.key === 'dir/c.md')?.nodeType, 'document');
    // 边按「无序对」比较：内部用 min→max 做去重键，方向不代表语义
    assert.deepEqual(
      g.edges.map((e) => [e.source, e.target].sort().join('|')).sort(),
      ['__dead__ghost|b.md', 'a.md|b.md', 'a.md|dir/c.md'].sort(),
    );
    assert.deepEqual(g.deadLinks.map((d) => d.targetName), ['ghost']);
  });

  it('模糊匹配：[[AI Safety]] 命中 ai-safety.md（预建归一化索引与线性扫描等价）', () => {
    const vault = makeVault(
      ['ai-safety.md', '# A\n'],
      ['note.md', '# N\n\n[[AI Safety]]\n[[概念/知识库]]\n'],
      ['概念/知识库.md', '# K\n'],
    );

    const g = buildGraph(vault);
    // Case 3：[[AI Safety]] 归一化成 aisafety，命中 ai-safety.md
    assert.ok(g.edges.some((e) => [e.source, e.target].sort().join('|') === 'ai-safety.md|note.md'));
    // 带目录前缀的链接按 basename 命中（Case 2，先于模糊匹配）
    assert.ok(g.edges.some((e) => [e.source, e.target].sort().join('|') === 'note.md|概念/知识库.md'));
    assert.deepEqual(g.deadLinks, [], '两条链接都该解析成功，不该退化成死链');
  });

  it('读失败的文件仍留在图里，类型按路径推断（读盘合并后不丢这条韧性）', () => {
    const vault = makeVault(
      ['wiki/concepts/locked.md', '# L\n\n[[a]]\n'],
      ['a.md', '# A\n\n[[locked]]\n'],
    );

    const g = buildGraph(vault, {
      readFile: (absPath) => {
        if (absPath.endsWith('locked.md')) throw new Error('EBUSY');
        return readFileSync(absPath, 'utf-8');
      },
    });

    const locked = g.nodes.find((n) => n.key === 'wiki/concepts/locked.md');
    assert.ok(locked, '不可读文件仍是节点');
    assert.equal(locked.nodeType, 'concept', '类型回落到按路径推断');
    // 读不了 → 它的出边没有；但别的文件指向它的边照常存在
    assert.ok(g.edges.some((e) => e.source === 'a.md' && e.target === 'wiki/concepts/locked.md'));
  });
});

describe('buildGraph 解析 frontmatter tags（簇命名前置）', () => {
  it('块列表 / 行内列表 / 单值三种写法都收，去引号与 # 前缀', () => {
    const vault = makeVault(
      ['block.md', '---\ntype: concept\ntags:\n  - 物质结构\n  - "晶体"\n  - \'#化学\'\n---\n\n# B\n'],
      ['inline.md', '---\ntags: [电化学, 有机化合物]\n---\n\n# I\n'],
      ['scalar.md', '---\ntags: 环境保护\n---\n\n# S\n'],
    );
    const g = buildGraph(vault);
    assert.deepEqual(g.nodes.find((n) => n.key === 'block.md')?.tags, ['物质结构', '晶体', '化学']);
    assert.deepEqual(g.nodes.find((n) => n.key === 'inline.md')?.tags, ['电化学', '有机化合物']);
    assert.deepEqual(g.nodes.find((n) => n.key === 'scalar.md')?.tags, ['环境保护']);
  });

  it('兼容无缩进列表、行尾注释和引号内的逗号，忽略注释行和后续字段', () => {
    const g = buildGraph(makeVault(
      ['block.md', '---\ntags:\n- 力学\n# 注释\n- "物理" # 领域\nrelated:\n- 其他\n---\n'],
      ['flow.md', '---\ntags: [力学, 物理] # 领域\n---\n'],
      ['quoted.md', '---\ntags: ["A,B", C, "C# 进阶"]\n---\n'],
      ['scalar.md', '---\ntags: "A,B" # 单值\n---\n'],
      ['hash.md', '---\ntags: [#力学, #运动]\n---\n'],
      ['csv.md', '---\ntags: "A,B", "C"\n---\n'],
      ['legacy.md', '---\ntags: #力学, #运动\n---\n'],
      ['link.md', '---\ntags: [[物质结构|结构]]\n---\n'],
      ['broken.md', '---\ntags: [未闭合\n---\n[[block]]'],
    ));
    const tags = (key: string) => g.nodes.find(n => n.key === key)?.tags;
    assert.deepEqual(tags('block.md'), ['力学', '物理']);
    assert.deepEqual(tags('flow.md'), ['力学', '物理']);
    assert.deepEqual(tags('quoted.md'), ['A,B', 'C', 'C# 进阶']);
    assert.deepEqual(tags('scalar.md'), ['A,B']);
    assert.deepEqual(tags('hash.md'), ['力学', '运动']);
    assert.deepEqual(tags('csv.md'), ['A,B', 'C']);
    assert.deepEqual(tags('legacy.md'), ['力学', '运动']);
    assert.deepEqual(tags('link.md'), ['物质结构']);
    assert.equal(tags('broken.md'), undefined);
    assert.ok(g.edges.some(e => e.source === 'broken.md' || e.target === 'broken.md'));
  });

  it('CRLF 文件解析出与 LF 版完全相同的 tags（Windows 产出的 wiki 就是 CRLF）', () => {
    const body = ['---', 'type: concept', 'tags:', '  - 物质结构', '  - 晶体', '---', '', '# C', ''].join('\n');
    const crlf = body.replace(/\n/g, '\r\n');
    const g = buildGraph(makeVault(['lf.md', body], ['crlf.md', crlf]));
    assert.deepEqual(g.nodes.find((n) => n.key === 'lf.md')?.tags, ['物质结构', '晶体']);
    assert.deepEqual(g.nodes.find((n) => n.key === 'crlf.md')?.tags, ['物质结构', '晶体'], 'CRLF 下逐行解析不得失配');
  });

  it('[[wiki 链接]] 形式的标签取显示名，超过 32 个截到 32', () => {
    const many = Array.from({ length: 40 }, (_, i) => `  - 标签${i}`).join('\n');
    const g = buildGraph(makeVault(
      ['linked.md', '---\ntags:\n  - "[[物质结构]]"\n  - "[[有机化合物|有机]]"\n---\n\n# L\n'],
      ['many.md', `---\ntags:\n${many}\n---\n\n# M\n`],
    ));
    assert.deepEqual(g.nodes.find((n) => n.key === 'linked.md')?.tags, ['物质结构', '有机化合物'], '带 | 的链接取目标页规范名（| 前段）');
    const tags = g.nodes.find((n) => n.key === 'many.md')?.tags ?? [];
    assert.equal(tags.length, 32, '超量截断到 32');
    assert.deepEqual(tags[0], '标签0');
    assert.deepEqual(tags[31], '标签31');
  });

  it('无 frontmatter / tags 缺省 / 文件不可读 → 节点不带 tags 字段；无链接页面也解析 tags', () => {
    const vault = makeVault(
      ['plain.md', '# P\n\n无 frontmatter\n'],
      ['empty.md', '---\ntype: concept\n---\n\n# E\n'],
      ['nolinks.md', '---\ntags:\n  - 孤页标签\n---\n\n# N\n'],
      ['wiki/concepts/locked.md', '---\ntags:\n  - 锁页标签\n---\n\n# L\n'],
    );
    const g = buildGraph(vault, {
      readFile: (absPath) => {
        if (absPath.endsWith('locked.md')) throw new Error('EBUSY');
        return readFileSync(absPath, 'utf-8');
      },
    });
    assert.equal('tags' in (g.nodes.find((n) => n.key === 'plain.md') ?? {}), false, '无 frontmatter → 无字段');
    assert.equal('tags' in (g.nodes.find((n) => n.key === 'empty.md') ?? {}), false, 'frontmatter 无 tags → 无字段');
    // 关键顺序约束：tags 解析须在「不含 [[ 提前退出」之前，无链接页面不丢标签
    assert.deepEqual(g.nodes.find((n) => n.key === 'nolinks.md')?.tags, ['孤页标签']);
    assert.equal('tags' in (g.nodes.find((n) => n.key === 'wiki/concepts/locked.md') ?? {}), false, '读失败 → 无字段');
  });
});
