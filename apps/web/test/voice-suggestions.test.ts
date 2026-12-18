import { test } from 'node:test';
import assert from 'node:assert/strict';
import { voiceSuggestions } from '../src/components/voiceSuggestions.ts';

test('suggest contextual Mandarin corrections without changing operands or negation', () => {
  const text = '不要删除原文之修改标题。列出3个代办事项。';
  assert.deepEqual(voiceSuggestions(text).map(s => s.to), ['只修改', '待办事项']);
  for (const example of ['委托代办签证', '项目之修改历史', '不要改价格，预算是3000元。', '只修改原文。']) {
    assert.deepEqual(voiceSuggestions(example), []);
  }
});

test('product names need context and word boundaries, including repeated names', () => {
  const text = '用codeex比较毛里o、cloth code和chas GPT，再用codeex同步到obidian。';
  const terms = voiceSuggestions(text);
  assert.deepEqual(terms.map(s => s.to), ['Codex', 'Molio', 'Claude Code', 'ChatGPT', 'Codex', 'Obsidian']);
  for (const { from, index } of terms) assert.equal(text.slice(index, index + from.length), from);
  for (const example of [
    '用Codex检查代码，打开Molio。', '用codeexample或mycodeex检查代码', '写入codeex_2和codeex.ts',
    '查找https://codeex.com', '用 cloud code 开发', '毛里求斯', '代办事项收费', 'cloth code', '输入 `codeex` 检查',
  ]) assert.deepEqual(voiceSuggestions(example), [], example);
});
