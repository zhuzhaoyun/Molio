import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';
import { buildXmindBuffer } from '../../../src/core/mindmap/write-xmind.js';
import { parseMarkdownOutline } from '../../../src/core/mindmap/parse-outline.js';
import { parseMindMapBuffer, renderMindMapToMarkdown } from '../../../src/core/mindmap/index.js';
import type { MindMapDocument } from '../../../src/core/mindmap/types.js';

// Canonical form render-md.ts emits: blank line between headings, consecutive
// list items, single trailing newline. Round-trip fixtures are written in this
// form so equality can be exact.
const CANONICAL_MD = [
  '# 中国近代史',
  '',
  '## 列强侵略',
  '',
  '### 南京条约',
  '- 割让香港岛',
  '- 赔款',
  '',
  '## 洋务运动',
  '',
].join('\n');

describe('core/mindmap buildXmindBuffer', () => {
  it('round-trips markdown through write and parse back to the same markdown', () => {
    const doc = parseMarkdownOutline(CANONICAL_MD, { fallbackTitle: 'fallback' });
    const buffer = buildXmindBuffer(doc);
    const parsed = parseMindMapBuffer('.xmind', buffer);
    const round = renderMindMapToMarkdown(parsed);
    assert.equal(round, CANONICAL_MD);
  });

  it('produces the official Zen zip layout and content.json shape', () => {
    const doc = parseMarkdownOutline(CANONICAL_MD, { fallbackTitle: 'fallback' });
    const entries = unzipSync(buildXmindBuffer(doc));

    assert.deepEqual(Object.keys(entries).sort(), ['content.json', 'manifest.json', 'metadata.json', 'resources/']);
    assert.equal(entries['resources/']?.length, 0);

    const sheets = JSON.parse(new TextDecoder().decode(entries['content.json'] as Uint8Array)) as Array<{
      id: string; class: string; title: string;
      rootTopic: { id: string; class: string; title: string; children?: { attached: unknown[] } };
    }>;
    assert.equal(sheets.length, 1);
    const sheet = sheets[0] as typeof sheets[number];
    assert.equal(sheet.class, 'sheet');
    assert.equal(sheet.title, '');
    assert.ok(sheet.id.length > 0);
    assert.equal(sheet.rootTopic.class, 'topic');
    assert.equal(sheet.rootTopic.title, '中国近代史');
    assert.equal(sheet.rootTopic.children?.attached.length, 2);

    const meta = JSON.parse(new TextDecoder().decode(entries['metadata.json'] as Uint8Array)) as {
      creator: { name: string }; dataStructureVersion: string;
    };
    assert.equal(meta.dataStructureVersion, '2');
    assert.ok(meta.creator.name.length > 0);

    const manifest = JSON.parse(new TextDecoder().decode(entries['manifest.json'] as Uint8Array)) as {
      'file-entries': Record<string, unknown>;
    };
    assert.deepEqual(manifest['file-entries'], {});
  });

  it('keeps markdown and JSON special characters intact through the round trip', () => {
    const md = [
      '# 根 `标签`',
      '',
      '## "引号" 与 [链接](url)',
      '',
      '### <b>×&</b>',
      '',
    ].join('\n');
    const round = renderMindMapToMarkdown(
      parseMindMapBuffer('.xmind', buildXmindBuffer(parseMarkdownOutline(md, { fallbackTitle: 'f' }))),
    );
    assert.equal(round, md);
  });

  it('builds a valid minimal document from a single childless root', () => {
    const doc: MindMapDocument = {
      format: 'xmind-json',
      sheets: [{ title: '', root: { title: '单根', children: [] } }],
    };
    const parsed = parseMindMapBuffer('.xmind', buildXmindBuffer(doc));
    assert.equal(parsed.sheets[0]?.root.title, '单根');
    assert.deepEqual(parsed.sheets[0]?.root.children, []);
  });
});
