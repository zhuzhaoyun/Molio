// apps/web/src/utils/messageText.ts
// 把助手消息文本拆成「过程叙事」与「最终答案」两部分。
// 判定依据：消息里最终有多少个工具（finalTools）；某段文本到达时若已完成
// 全部工具（done >= finalTools），它就是最后一个工具之后产出的最终答案，
// 否则是执行过程中的自言自语（进工作块的过程流）。
import { isAnswerPreviewText, splitContent, type Segment } from '@molio/contracts';
import type { ChatMessage } from '../hooks/useChatCore';

/** 一段实时文本增量 + 到达时已完成的工具数（work-block 叙事交错的插入锚点）。 */
export interface MessageSegment {
  /** Complete message boundary from the runtime, not an end-of-turn signal. */
  standalone?: true;
  text: string;
  done: number;
}

/** A partial message can preview a lead only after the last completed read. */
export function createAnswerPreview(message: ChatMessage, text: string): MessageSegment | undefined {
  const { tools = [], segments = [] } = message;
  if (!message.streaming || !isAnswerPreviewText(text) || tools.some(t => t.status === 'running') ||
      !tools.some(t => t.status === 'done' && !t.isError) || segments.some(s => s.done === tools.length)) return;
  return { text, done: tools.length };
}

/** Recover live narration anchors without persisting every text delta. */
function historySegments({ content, tools }: ChatMessage): MessageSegment[] | undefined {
  if (!tools?.length) return;
  const ends: number[] = [];
  for (const { textOffset } of tools) {
    // An incomplete/legacy record cannot reliably separate narration.
    if (textOffset == null || !Number.isInteger(textOffset) || textOffset < 0 || textOffset > content.length) return;
    ends.push(textOffset);
  }
  ends.sort((a, b) => a - b); // parallel tool results can finish out of order
  const segments: MessageSegment[] = [];
  let start = 0;
  for (const [done, end] of ends.entries()) {
    if (end > start) segments.push({ text: content.slice(start, end), done });
    start = end;
  }
  if (!content.slice(start).trim()) return; // never hide the only answer
  segments.push({ text: content.slice(start), done: tools.length });
  return segments;
}

export function splitMessageText(
  message: ChatMessage,
  rawText: string = message.content,
): { process: string; answer: string } {
  return splitMessageParts(message, rawText);
}

/** 同 splitMessageText，但额外保留叙事的分段（含 done 锚点）供工作块交错渲染。 */
export function splitMessageParts(
  message: ChatMessage,
  rawText: string = message.content,
): { processSegs: MessageSegment[]; process: string; answer: string } {
  // A whole paragraph after the last successful read can be displayed while
  // the card is being generated. Re-evaluate on every tool: if another starts,
  // the old paragraph goes back to its original place in the work log.
  if (message.streaming) {
    const { segments = [], tools = [] } = message;
    if (rawText === message.content && message.answerPreview?.done === tools.length) {
      return { processSegs: segments, process: rawText, answer: message.answerPreview.text };
    }
    const lead = rawText === message.content && tools.length > 0 && segments.at(-1)?.standalone
      ? segments.find(s => s.done === tools.length) : undefined;
    if (lead?.standalone && isAnswerPreviewText(lead.text) &&
        tools.some(t => t.status === 'done' && !t.isError)) {
      const processSegs = segments.filter(s => s !== lead);
      return { processSegs, process: processSegs.map(s => s.text).join(''), answer: lead.text };
    }
    return { processSegs: segments, process: rawText, answer: '' };
  }

  const finalTools = message.tools?.length ?? 0;
  const segs = message.segments ?? (rawText === message.content ? historySegments(message) : undefined);
  // 旧消息无锚点时保留全文。
  if (!segs || segs.length === 0) return { processSegs: [], process: '', answer: rawText };

  const processSegs = segs.filter((s) => finalTools > 0 && s.done < finalTools);
  const answerSegs = segs.filter((s) => !(finalTools > 0 && s.done < finalTools));
  return {
    processSegs,
    process: processSegs.map((s) => s.text).join(''),
    answer: answerSegs.map((s) => s.text).join(''),
  };
}

/**
 * 把叙事段按锚点分桶，供工作块把叙事穿插进工具行之间（Codex 式交错）。
 * seg.done = 该段到达时已完成的工具数（message.tools 全序）→ 语义上它发生在
 * 「第 done-1 个工具之后、fullIdx >= done 的第一个条目之前」。anchors 必须
 * 按渲染顺序升序传入（每个条目首工具的 fullIdx）；返回 buckets[i] = 插在第
 * i 个条目之前的叙事（相邻同位段已拼接），trailing = 超出全部锚点的末尾叙事。
 */
export function bucketSegmentsByDone(
  segs: MessageSegment[],
  anchors: number[],
): { buckets: string[]; trailing: string } {
  const buckets: string[] = anchors.map(() => '');
  let trailing = '';
  for (const s of segs) {
    const idx = anchors.findIndex((a) => a >= s.done);
    if (idx === -1) trailing += s.text;
    else buckets[idx] += s.text;
  }
  return { buckets, trailing };
}

// Match occurrences before display removes panels and rearranges complete
// graphs. Use confirmed text only, preserving tool boundaries and distinct
// contexts for identical JSON. A transient answerPreview is never evidence.
export function sandboxProse(message: ChatMessage, displayed: Segment[]) {
  const cards = displayed.filter(s => s.type === 'sandbox' && s.complete);
  if (!cards.length) return;
  const spans = message.segments ?? historySegments(message) ?? [];
  if (!spans.length && message.tools?.length) return;
  const sections: string[] = [];
  for (const [i, span] of spans.entries()) {
    if (span.done !== spans[i - 1]?.done) sections.push('');
    sections[sections.length - 1] += span.text;
  }
  if (!sections.length) sections.push(message.content);
  const result = new Map<Segment, string>();
  let next = 0;
  for (const section of sections) {
    const parts = splitContent(section);
    for (const [i, part] of parts.entries()) {
      if (part.type !== 'sandbox' || !part.complete || (message.streaming && !part.raw.includes('"views"'))) continue;
      const card = cards[next++];
      if (card?.type !== 'sandbox' || card.raw !== part.raw) return;
      const before = parts[i - 1];
      if (before?.type === 'text') result.set(card, before.content);
    }
  }
  return next === cards.length ? result : undefined;
}
