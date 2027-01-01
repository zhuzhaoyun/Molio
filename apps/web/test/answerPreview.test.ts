import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitMessageParts } from '../src/utils/messageText.ts';
import type { ChatMessage } from '../src/hooks/useChatCore.ts';

const tool = { id: 'r1', name: 'Bash', input: {}, status: 'done' as const, result: '资料' };
const intro = { text: '先看资料。', done: 0 };
const lead = { text: '数量加倍，时间减半。', done: 1, standalone: true };
const card = { text: '\n\n```openui\nroot = Col([])\n```', done: 1, standalone: true };
const message: ChatMessage = {
  role: 'assistant', id: 'a', timestamp: 0, streaming: true,
  tools: [tool], content: intro.text + lead.text, segments: [intro, lead],
};

test('a complete post-read answer is immediately readable and reclassified if more tools arrive', () => {
  assert.deepEqual(splitMessageParts(message), { answer: lead.text, process: intro.text, processSegs: [intro] });
  const next = { ...tool, id: 'r2' };
  for (const status of ['running', 'done'] as const) {
    assert.equal(splitMessageParts({ ...message, tools: [tool, { ...next, status }] }).answer, '');
  }
  const done = { ...message, streaming: false, content: message.content + card.text, segments: [intro, lead, card] };
  assert.equal(splitMessageParts(done).answer, lead.text + card.text);
  assert.equal(splitMessageParts(done).process, intro.text);
});

test('never promote an unmarked delta, a tool preamble, an incomplete card or failed retrieval', () => {
  const run = (change: Partial<ChatMessage>) => splitMessageParts({ ...message, ...change }).answer;
  assert.equal(run({ tools: [], segments: [{ ...lead, done: 0 }], content: lead.text }), '');
  assert.equal(run({ tools: [{ ...tool, isError: true, status: 'error' }] }), '');
  assert.equal(run({ segments: [intro, { text: lead.text, done: 1 }] }), '');
  for (const text of ['```rule-sandbox\n{', '```quiz\n{}', card.text, '  ', 'x'.repeat(513)]) {
    assert.equal(run({ segments: [intro, { ...lead, text }], content: intro.text + text }), '');
  }
  assert.equal(splitMessageParts(message, 'replacement').answer, '');
});
