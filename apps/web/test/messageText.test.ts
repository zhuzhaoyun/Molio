import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitContent } from '@molio/contracts';
import type { ChatMessage } from '../src/hooks/useChatCore';

const { sandboxProse, splitMessageParts } = await import('../src/utils/messageText.ts');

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

test('card checks use committed text and preserve the same tool boundaries in history and in the stream', () => {
  const lead = 'x=2，收益=10。';
  const rule = ['```rule-sandbox', '{"views":[]}', '```'].join('\n');
  const content = lead + rule;
  const card = splitContent(rule)[0];
  const getText = (msg: ChatMessage) => sandboxProse(msg, [card])?.get(card);
  assert.equal(getText({ ...saved(0), content }), lead);
  assert.equal(getText({ ...saved(lead.length), content }), undefined);
  assert.equal(getText({ ...saved(undefined), content }), undefined);
  assert.equal(getText({ ...saved(), content: rule, streaming: true, answerPreview: { text: lead, done: 0 } }), undefined);
  const streaming = { ...saved(0), content, streaming: true,
    segments: [{ text: lead, done: 1 }, { text: rule, done: 1 }] };
  assert.equal(getText(streaming), lead);
  assert.equal(getText({ ...streaming, segments: [{ text: lead, done: 0 }, { text: rule, done: 1 }] }), undefined);
  assert.equal(sandboxProse(streaming, [card, card]), undefined);
  assert.equal(getText({ ...streaming, content: '', segments: [{ text: lead + rule.slice(0, -3), done: 1 }] }), undefined);
});
