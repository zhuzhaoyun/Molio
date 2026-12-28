import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseMarkdownOutline } from '../../../src/core/mindmap/parse-outline.js';
import type { MindMapNode } from '../../../src/core/mindmap/types.js';

function n(title: string, children: MindMapNode[] = []): MindMapNode {
  return { title, children };
}

describe('core/mindmap parseMarkdownOutline', () => {
  it('builds a tree from headings and nested lists', () => {
    const md = [
      '# 中国近代史',
      '',
      '## 列强侵略',
      '',
      '### 南京条约',
      '- 割让香港岛',
      '- 赔款',
      '',
      '## 洋务运动',
    ].join('\n');

    const doc = parseMarkdownOutline(md, { fallbackTitle: 'fallback' });
    assert.equal(doc.format, 'xmind-json');
    assert.equal(doc.sheets.length, 1);
    assert.deepEqual(doc.sheets[0]?.root, n('中国近代史', [
      n('列强侵略', [n('南京条约', [n('割让香港岛'), n('赔款')])]),
      n('洋务运动'),
    ]));
  });

  it('folds heading level jumps and multiple h1s', () => {
    const md = [
      '# 根一',
      '',
      '### 深跳',
      '',
      '#### 更深',
      '',
      '# 根二',
      '',
      '## 根二的子',
    ].join('\n');

    const doc = parseMarkdownOutline(md, { fallbackTitle: 'fallback' });
    assert.deepEqual(doc.sheets[0]?.root, n('根一', [
      n('深跳', [n('更深')]),
      n('根二', [n('根二的子')]),
    ]));
  });

  it('uses fallback title as root for documents with no headings', () => {
    const md = ['- 一', '- 二', '  - 二点一'].join('\n');

    const doc = parseMarkdownOutline(md, { fallbackTitle: '卡口规范' });
    assert.deepEqual(doc.sheets[0]?.root, n('卡口规范', [
      n('一'),
      n('二', [n('二点一')]),
    ]));
  });

  it('normalizes CRLF line endings before parsing', () => {
    const md = [
      '# 中国近代史',
      '',
      '## 列强侵略',
      '',
      '### 南京条约',
      '- 割让香港岛',
    ].join('\r\n');

    const doc = parseMarkdownOutline(md, { fallbackTitle: 'fallback' });
    assert.deepEqual(doc.sheets[0]?.root, n('中国近代史', [
      n('列强侵略', [n('南京条约', [n('割让香港岛')])]),
    ]));
  });

  it('ignores paragraphs, blockquotes, and frontmatter', () => {
    const md = [
      '---',
      'title: 元数据标题',
      '---',
      '',
      '# 根',
      '',
      '这是段落文字。',
      '',
      '> 引用的内容',
      '> 多行引用',
      '',
      '## 子标题',
    ].join('\n');

    const doc = parseMarkdownOutline(md, { fallbackTitle: 'fallback' });
    assert.deepEqual(doc.sheets[0]?.root, n('根', [n('子标题')]));
  });

  it('does not parse headings or lists inside fenced code blocks', () => {
    const md = [
      '# 根',
      '',
      '```text',
      '# 不是标题',
      '- 不是列表',
      '```',
      '',
      '## 真·子标题',
    ].join('\n');

    const doc = parseMarkdownOutline(md, { fallbackTitle: 'fallback' });
    assert.deepEqual(doc.sheets[0]?.root, n('根', [n('真·子标题')]));
  });

  it('folds ordered lists and + bullets like dash bullets', () => {
    const md = [
      '# 步骤',
      '',
      '1. 先砍柴',
      '2. 后烧水',
      '   + 用山泉水',
      '+ 杂项',
    ].join('\n');

    const doc = parseMarkdownOutline(md, { fallbackTitle: 'fallback' });
    assert.deepEqual(doc.sheets[0]?.root, n('步骤', [
      n('先砍柴'),
      n('后烧水', [n('用山泉水')]),
      n('杂项'),
    ]));
  });

  it('strips a leading BOM before parsing headings', () => {
    const doc = parseMarkdownOutline('﻿# 带 BOM 的标题', { fallbackTitle: 'fallback' });
    assert.deepEqual(doc.sheets[0]?.root, n('带 BOM 的标题'));
  });
});
