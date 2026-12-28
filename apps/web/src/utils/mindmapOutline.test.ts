import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  countMindmapOutlineNodes,
  measureMindmapOutline,
  hasMindmapStructure,
  isOutlineNote,
} from './mindmapOutline.ts';

const OUTLINE_NOTE = [
  '# 中国近代史',
  '',
  '## 列强侵略',
  '',
  '### 南京条约',
  '- 割让香港岛',
  '- 五口通商',
  '  - 广州',
  '  - 厦门',
  '',
  '## 洋务运动',
  '',
  '### 自强',
  '- 安庆内军械所',
  '- 江南制造总局',
  '',
].join('\n');

const paragraph = (n: number) => `这是一段写给读者看的正文，讲清楚来龙去脉，和导图没有关系。`.repeat(n);

describe('mindmapOutline — .md documents (isOutlineNote)', () => {
  it('an outline-style note qualifies', () => {
    assert.equal(isOutlineNote(OUTLINE_NOTE), true);
  });

  it('an article with section headings over paragraphs does not, however many headings', () => {
    const md = [
      '# 标题', '', '## 第一节', '', paragraph(3), '', '## 第二节', '', paragraph(3),
      '', '## 第三节', '', paragraph(3), '',
    ].join('\n');
    assert.ok(countMindmapOutlineNodes(md) >= 3, 'fixture has enough nodes on its own');
    assert.equal(isOutlineNote(md), false);
  });

  it('coverage is the share of text a mind map can actually carry', () => {
    const md = `# ${'甲'.repeat(9)}\n- ${'甲'.repeat(30)}\n- ${'甲'.repeat(30)}\n\n${'乙'.repeat(31)}`;
    assert.equal(measureMindmapOutline(md).nodes, 3);
    assert.equal(measureMindmapOutline(md).coverage, 0.69);
  });

  it('threshold is 70% of the text in the outline, inclusive', () => {
    const at = `# ${'甲'.repeat(10)}\n- ${'甲'.repeat(30)}\n- ${'甲'.repeat(30)}\n\n${'乙'.repeat(30)}`;
    const below = `# ${'甲'.repeat(10)}\n- ${'甲'.repeat(30)}\n- ${'甲'.repeat(30)}\n\n${'乙'.repeat(31)}`;
    assert.equal(isOutlineNote(at), true);
    assert.equal(isOutlineNote(below), false);
  });

  it('needs at least three nodes even when everything is outline', () => {
    assert.equal(isOutlineNote('# 只有一个标题\n\n## 一个小节\n'), false);
    assert.equal(isOutlineNote('# 随笔\n\n' + paragraph(2) + '\n'), false);
  });

  it('code blocks are neutral — they are not outline, but not prose either', () => {
    const md = `${OUTLINE_NOTE}\n\`\`\`js\n${'const x = 1;'.repeat(40)}\n\`\`\`\n`;
    assert.equal(isOutlineNote(md), true);
  });

  it('tables count as prose (a mind map drops them)', () => {
    const rows = Array.from({ length: 20 }, (_, i) => `| 维度 ${i} | 语义召回路径的说明文字 | 结构化定位路径的说明文字 |`).join('\n');
    assert.equal(isOutlineNote(`# 对比\n\n| 维度 | 甲 | 乙 |\n|---|---|---|\n${rows}\n`), false);
  });

  it('list continuation lines belong to the outline', () => {
    const md = `# 根\n\n- ${'甲'.repeat(20)}\n  ${'甲'.repeat(20)}\n- ${'甲'.repeat(20)}\n\n${'乙'.repeat(10)}`;
    assert.ok(measureMindmapOutline(md).coverage > 0.8);
    assert.equal(isOutlineNote(md), true);
  });

  it('HTML comments are invisible, so they are not prose (sandbox snapshot lines)', () => {
    // A sandbox note opens with its snapshot in an HTML comment that can run
    // to thousands of characters; it must not drown the note's real outline.
    const snapshot = `<!-- molio-sandbox:${'Q'.repeat(400)} -->`;
    const md = `${snapshot}\n# ${'甲'.repeat(10)}\n- ${'甲'.repeat(30)}\n- ${'甲'.repeat(30)}\n`;
    assert.equal(isOutlineNote(md), true);
    const multi = `<!--\n${'乙'.repeat(400)}\n-->\n# 根\n\n- ${'甲'.repeat(30)}\n- ${'甲'.repeat(30)}`;
    assert.equal(isOutlineNote(multi), true);
  });

  it('handles CRLF, BOM and empty input', () => {
    assert.equal(isOutlineNote('﻿# 根\r\n\r\n- 一\r\n- 二\r\n'), true);
    assert.equal(isOutlineNote(''), false);
  });
});

describe('mindmapOutline — .xmind-derived markdown (hasMindmapStructure)', () => {
  it('qualifies whenever the parse produced a tree, whatever the notes share', () => {
    // render-md.ts shape: depth ≥ 4 becomes list items, notes become blockquotes.
    const md = [
      '# 根', '', '## 甲', '',
      `> ${'备注内容。'.repeat(30)}`, '',
      '- 子', '', '## 乙', '',
      `> 标注：${'很长的标注文字。'.repeat(30)}`, '',
    ].join('\n');
    assert.ok(measureMindmapOutline(md).coverage < 0.7, 'fixture is note-heavy on purpose');
    assert.equal(hasMindmapStructure(md), true);
  });

  it('an unparsed / encrypted file (warning only) does not', () => {
    assert.equal(hasMindmapStructure('> [!warning]\n> 无法解析该 XMind 文件（文件已加密）。\n'), false);
    assert.equal(hasMindmapStructure(''), false);
  });
});
