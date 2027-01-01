import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatMessage } from '../src/hooks/useChatCore';

const { splitMessageParts } = await import('../src/utils/messageText.ts');

function saved(...offsets: (number | undefined)[]): ChatMessage {
  return {
    id: 'a', role: 'assistant', timestamp: 1000, content: '查📖核对结论',
    tools: offsets.map((textOffset, i) => ({
      id: String(i), name: 'Read', input: {}, status: 'done', textOffset,
    })),
  };
}

test('history matches live output when parallel tools finish together or out of order', () => {
  const savedMessage = saved(5, 3, 3);
  const live = { ...savedMessage, segments: [
    { text: '查📖', done: 0 }, { text: '核对', done: 2 }, { text: '结论', done: 3 },
  ] };
  const result = splitMessageParts(savedMessage);
  assert.deepEqual(result, splitMessageParts(live));
  assert.equal(result.answer, '结论');
  assert.equal(result.process, '查📖核对');
});

test('never discards the only answer or guesses the boundary of a legacy or incomplete record', () => {
  for (const reply of [saved(undefined), saved(3, undefined), saved(-1), saved(0.5), saved(9), saved(7)]) {
    assert.equal(splitMessageParts(reply).answer, reply.content);
  }
  assert.equal(splitMessageParts(saved(3), '另一段原文').answer, '另一段原文');
});
