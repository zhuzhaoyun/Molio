import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { zipSync, strToU8 } from 'fflate';
import {
  MINDMAP_EXTS,
  isMindMapFile,
  parseMindMapBuffer,
  renderMindMapToMarkdown,
  MindMapParseError,
} from '../../../src/core/mindmap/index.js';

function makeXmindJson(sheets: unknown[], manifest?: unknown): Uint8Array {
  const files: Record<string, Uint8Array> = {
    'content.json': strToU8(JSON.stringify(sheets)),
  };
  if (manifest !== undefined) {
    files['manifest.json'] = strToU8(JSON.stringify(manifest));
  }
  return zipSync(files);
}

function makeXmindXml(xml: string): Uint8Array {
  return zipSync({ 'content.xml': strToU8(xml) });
}

describe('core/mindmap/xmind', () => {
  it('recognizes .xmind extension', () => {
    assert.deepEqual([...MINDMAP_EXTS], ['.xmind']);
    assert.equal(isMindMapFile('课程/高数.xmind'), true);
    assert.equal(isMindMapFile('课程/高数.XMIND'), true);
    assert.equal(isMindMapFile('课程/高数.md'), false);
  });

  it('parses XMind Zen content.json with multi-sheet, nested topics, notes, labels, callouts, summaries, and detached topics', () => {
    const buf = makeXmindJson([
      {
        id: 's1',
        title: '微积分总览',
        rootTopic: {
          id: 'r1',
          title: '微积分',
          notes: { plain: { content: '核心脉络\n第二行备注' } },
          labels: ['必修', '大一'],
          children: {
            attached: [
              {
                id: 't1',
                title: '极限',
                children: {
                  attached: [
                    {
                      id: 't1-1',
                      title: '数列极限',
                      children: {
                        attached: [
                          { id: 't1-1-1', title: '单调有界准则' },
                          {
                            id: 't1-1-2',
                            title: '夹逼准则',
                            children: {
                              attached: [{ id: 't1-1-2-1', title: '典型例题' }],
                            },
                          },
                        ],
                      },
                    },
                  ],
                  callout: [{ id: 'c1', title: '易错点：审清趋近方向' }],
                  summary: [{ id: 'sum1', title: '极限是微积分基石' }],
                },
              },
            ],
            detached: [{ id: 'd1', title: '自由补充：参考教材' }],
          },
        },
      },
      {
        id: 's2',
        title: '线性代数',
        rootTopic: { id: 'r2', title: '矩阵' },
      },
    ]);

    const doc = parseMindMapBuffer('.xmind', buf);
    assert.equal(doc.format, 'xmind-json');
    assert.equal(doc.sheets.length, 2);

    const md1 = renderMindMapToMarkdown(doc);
    const md2 = renderMindMapToMarkdown(doc);
    assert.equal(md1, md2, 'rendering must be deterministic');
    assert.match(md1, /# 微积分总览/);
    assert.match(md1, /## 微积分 `必修` `大一`/);
    assert.match(md1, /> 核心脉络/);
    assert.match(md1, /> 第二行备注/);
    assert.match(md1, /### 极限/);
    assert.match(md1, /- 数列极限/);
    assert.match(md1, /  - 单调有界准则/);
    assert.match(md1, /    - 典型例题/);
    assert.match(md1, /易错点：审清趋近方向/);
    assert.match(md1, /极限是微积分基石/);
    assert.match(md1, /自由补充：参考教材/);
    assert.match(md1, /# 线性代数/);
  });

  it('parses XMind 8 content.xml including XML entities and CDATA', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<xmap-content>
  <sheet id="s1">
    <title>XMind 8 画布</title>
    <topic id="r1">
      <title>A &amp; B &lt;总纲&gt;</title>
      <notes><plain><![CDATA[第一行 <tag> & 备注]]></plain></notes>
      <labels><label>历史</label></labels>
      <children>
        <topics type="attached">
          <topic id="t1"><title>子节点 1</title></topic>
        </topics>
      </children>
    </topic>
  </sheet>
</xmap-content>`;
    const doc = parseMindMapBuffer('.xmind', makeXmindXml(xml));
    assert.equal(doc.format, 'xmind-xml');
    assert.equal(doc.sheets.length, 1);
    const sheet = doc.sheets[0]!;
    assert.equal(sheet.root.title, 'A & B <总纲>');
    assert.equal(sheet.root.notes, '第一行 <tag> & 备注');
    assert.deepEqual(sheet.root.labels, ['历史']);
    assert.equal(sheet.root.children[0]?.title, '子节点 1');

    const md = renderMindMapToMarkdown(doc);
    assert.match(md, /# A & B <总纲> `历史`/);
    assert.match(md, /> 第一行 <tag> & 备注/);
    assert.match(md, /## 子节点 1/);
  });

  it('throws XMIND_ENCRYPTED when manifest.json marks encryptionData', () => {
    const buf = makeXmindJson(
      [{ id: 's1', title: 'S', rootTopic: { id: 'r1', title: 'R' } }],
      { 'file-entries': { 'content.json': { 'encryption-data': { algorithm: 'AES' } } } },
    );
    assert.throws(
      () => parseMindMapBuffer('.xmind', buf),
      (err: unknown) => err instanceof MindMapParseError && err.code === 'XMIND_ENCRYPTED',
    );
  });

  it('throws XMIND_INVALID on corrupt zip or missing content.json and content.xml', () => {
    assert.throws(
      () => parseMindMapBuffer('.xmind', strToU8('not-a-zip')),
      (err: unknown) => err instanceof MindMapParseError && err.code === 'XMIND_INVALID',
    );
    const emptyZip = zipSync({ 'readme.txt': strToU8('hello') });
    assert.throws(
      () => parseMindMapBuffer('.xmind', emptyZip),
      (err: unknown) => err instanceof MindMapParseError && err.code === 'XMIND_INVALID',
    );
  });

  it('throws XMIND_TOO_LARGE when decompressed content exceeds 4MB', () => {
    const hugeTitle = 'x'.repeat(4 * 1024 * 1024 + 1024);
    const buf = makeXmindJson([{ id: 's1', title: 'Huge', rootTopic: { id: 'r1', title: hugeTitle } }]);
    assert.throws(
      () => parseMindMapBuffer('.xmind', buf),
      (err: unknown) => err instanceof MindMapParseError && err.code === 'XMIND_TOO_LARGE',
    );
  });

  it('aborts when the ZIP header lies about the decompressed size (zip bomb)', () => {
    // Hand-craft a ZIP whose central directory claims originalSize=100 but
    // whose deflate stream inflates to >4MB — the guard must key on the
    // actual inflate output, not the declared size.
    const huge = Buffer.alloc(5 * 1024 * 1024, 0x78); // 'x' * 5MB
    const deflated = zlib.deflateRawSync(huge);
    const name = 'content.json';
    const nameBuf = Buffer.from(name, 'utf-8');

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8); // method: deflate
    local.writeUInt32LE(deflated.length, 18); // compSize
    local.writeUInt32LE(100, 22); // LIE: uncompSize
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10); // method
    central.writeUInt32LE(deflated.length, 20); // compSize
    central.writeUInt32LE(100, 24); // LIE: uncompSize
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(0, 42); // local header offset
    nameBuf.copy(central, 46);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8); // entries on this disk
    eocd.writeUInt16LE(1, 10); // total entries
    eocd.writeUInt32LE(central.length, 12); // central dir size
    eocd.writeUInt32LE(local.length + deflated.length, 16); // central dir offset

    const zip = Buffer.concat([local, deflated, central, eocd]);
    const start = process.hrtime.bigint();
    assert.throws(
      () => parseMindMapBuffer('.xmind', new Uint8Array(zip)),
      (err: unknown) => err instanceof MindMapParseError && err.code === 'XMIND_TOO_LARGE',
    );
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(elapsedMs < 1000, `zip-bomb inflate must abort fast, took ${elapsedMs.toFixed(0)}ms`);
  });
});
