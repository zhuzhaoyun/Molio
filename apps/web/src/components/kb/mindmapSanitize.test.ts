import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeMindmapTree } from './mindmapSanitize.ts';

describe('mindmapSanitize', () => {
  it('strips script tags and event handlers from node content', () => {
    const root = {
      content: '标题 <svg onload="alert(2)"/><script>alert(1)</script>',
      children: [{ content: '<iframe srcdoc="alert(4)"></iframe>子', children: [] }],
    };
    sanitizeMindmapTree(root);
    assert.ok(!root.content!.includes('onload'), 'onload attr must go');
    assert.ok(!root.content!.includes('<script'), 'script tag must go');
    assert.ok(!root.children?.[0]?.content!.includes('iframe'), 'iframe must go');
    assert.ok(root.children?.[0]?.content!.includes('子'));
  });

  it('neutralizes javascript: hrefs while keeping plain links', () => {
    const root = {
      content: '<a href="javascript:alert(3)">点我</a><a href="#sec">锚</a>',
      children: [],
    };
    sanitizeMindmapTree(root);
    assert.ok(!root.content.includes('javascript:'));
    assert.ok(root.content.includes('锚'));
  });

  it('keeps benign formatting and passes through plain text', () => {
    const root = {
      content: '<strong>重点</strong> 与 <code>代码</code>',
      children: [{ content: '纯文本', children: [{ content: '深层' }] }],
    };
    sanitizeMindmapTree(root);
    assert.ok(root.content.includes('<strong>重点</strong>'));
    assert.equal(root.children?.[0]?.children?.[0]?.content, '深层');
  });
});
