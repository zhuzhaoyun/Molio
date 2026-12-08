#!/usr/bin/env node
/**
 * Zero-dependency .xmind -> Markdown extractor for Molio wiki-ingest / agents.
 * Uses only Node built-in modules (node:fs, node:zlib) so it runs standalone
 * when mirrored into a user vault's .claude/skills/ directory.
 *
 * Usage: node xmind-to-md.mjs <path/to/file.xmind>
 */
import fs from 'node:fs';
import zlib from 'node:zlib';

const MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024;
const TARGET_ENTRIES = new Set(['manifest.json', 'content.json', 'content.xml']);

function readZipEntries(buf) {
  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Corrupt or unsupported .xmind ZIP archive');
  }

  const cdEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const out = {};

  for (let i = 0; i < cdEntries; i++) {
    if (cdOffset + 46 > buf.length || buf.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory header');
    }
    const method = buf.readUInt16LE(cdOffset + 10);
    const compSize = buf.readUInt32LE(cdOffset + 20);
    const uncompSize = buf.readUInt32LE(cdOffset + 24);
    const nameLen = buf.readUInt16LE(cdOffset + 28);
    const extraLen = buf.readUInt16LE(cdOffset + 30);
    const commentLen = buf.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = buf.readUInt32LE(cdOffset + 42);
    const name = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf-8');
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (!TARGET_ENTRIES.has(name)) continue;
    if (uncompSize > MAX_DECOMPRESSED_BYTES) {
      throw new Error(`Decompressed ${name} exceeds ${MAX_DECOMPRESSED_BYTES} bytes`);
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid local file header for ${name}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === 0) {
      data = raw;
    } else if (method === 8) {
      data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    out[name] = data.toString('utf-8');
  }
  return out;
}

function asString(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function parseJsonTopic(raw) {
  const topic = raw && typeof raw === 'object' ? raw : {};
  const title = asString(topic.title) || '(无标题)';
  const notes = asString(topic.notes?.plain?.content) || undefined;
  const labels = Array.isArray(topic.labels) ? topic.labels.map(asString).filter(Boolean) : [];
  const attached = Array.isArray(topic.children?.attached) ? topic.children.attached : [];
  const callouts = (Array.isArray(topic.children?.callout) ? topic.children.callout : [])
    .map((c) => asString(c?.title))
    .filter(Boolean);
  const summaries = (Array.isArray(topic.children?.summary) ? topic.children.summary : [])
    .map((s) => asString(s?.title))
    .filter(Boolean);
  return { title, notes, labels, callouts, summaries, children: attached.map(parseJsonTopic) };
}

function parseContentJson(text) {
  const parsed = JSON.parse(text);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const sheets = [];
  for (const s of list) {
    if (!s || typeof s !== 'object' || !s.rootTopic) continue;
    const root = parseJsonTopic(s.rootTopic);
    const detached = (Array.isArray(s.rootTopic.children?.detached) ? s.rootTopic.children.detached : [])
      .map(parseJsonTopic);
    sheets.push({ title: asString(s.title) || root.title, root, detached });
  }
  if (!sheets.length) throw new Error('No valid sheets in content.json');
  return sheets;
}

function decodeXmlEntities(input) {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

function parseXml(xml) {
  const root = { tag: '#root', attrs: {}, text: '', children: [] };
  const stack = [root];
  const tokenRe = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(xml)) !== null) {
    const full = m[0];
    const top = stack[stack.length - 1] ?? root;
    if (full.startsWith('<!--') || full.startsWith('<?')) continue;
    if (full.startsWith('<![CDATA[')) {
      top.text += full.slice(9, -3);
    } else if (m[1]) {
      const closeTag = m[1].includes(':') ? m[1].split(':').pop() : m[1];
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === closeTag) { stack.length = i; break; }
      }
    } else if (m[2]) {
      const tag = m[2].includes(':') ? m[2].split(':').pop() : m[2];
      const attrs = {};
      if (m[3]) {
        const attrRe = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        let am;
        while ((am = attrRe.exec(m[3])) !== null) {
          attrs[am[1]] = decodeXmlEntities(am[2] ?? am[3] ?? '');
        }
      }
      const el = { tag, attrs, text: '', children: [] };
      top.children.push(el);
      if (!m[4]) stack.push(el);
    } else if (m[5]) {
      top.text += decodeXmlEntities(m[5]);
    }
  }
  return root;
}

const firstChild = (el, tag) => el.children.find((c) => c.tag === tag);

function parseXmlTopic(el) {
  const title = firstChild(el, 'title')?.text.trim() || '(无标题)';
  const notes = firstChild(firstChild(el, 'notes') ?? { children: [] }, 'plain')?.text.trim() || undefined;
  const labelsEl = firstChild(el, 'labels');
  const labels = labelsEl ? labelsEl.children.filter((c) => c.tag === 'label').map((c) => c.text.trim()).filter(Boolean) : [];
  const children = [];
  const callouts = [];
  const summaries = [];
  const childrenEl = firstChild(el, 'children');
  if (childrenEl) {
    for (const topicsEl of childrenEl.children) {
      if (topicsEl.tag !== 'topics') continue;
      const type = topicsEl.attrs.type ?? 'attached';
      for (const topicEl of topicsEl.children) {
        if (topicEl.tag !== 'topic') continue;
        if (type === 'attached') children.push(parseXmlTopic(topicEl));
        else if (type === 'callout') {
          const t = firstChild(topicEl, 'title')?.text.trim();
          if (t) callouts.push(t);
        } else if (type === 'summary') {
          const t = firstChild(topicEl, 'title')?.text.trim();
          if (t) summaries.push(t);
        }
      }
    }
  }
  return { title, notes, labels, callouts, summaries, children };
}

function parseContentXml(xml) {
  const root = parseXml(xml);
  const xmap = firstChild(root, 'xmap-content') ?? root;
  const sheets = [];
  for (const sheetEl of xmap.children.filter((c) => c.tag === 'sheet')) {
    const rootTopicEl = firstChild(sheetEl, 'topic');
    if (!rootTopicEl) continue;
    const rootNode = parseXmlTopic(rootTopicEl);
    const title = firstChild(sheetEl, 'title')?.text.trim() || rootNode.title;
    const detached = [];
    const childrenEl = firstChild(rootTopicEl, 'children');
    if (childrenEl) {
      for (const topicsEl of childrenEl.children) {
        if (topicsEl.tag === 'topics' && topicsEl.attrs.type === 'detached') {
          for (const topicEl of topicsEl.children) {
            if (topicEl.tag === 'topic') detached.push(parseXmlTopic(topicEl));
          }
        }
      }
    }
    sheets.push({ title, root: rootNode, detached });
  }
  if (!sheets.length) throw new Error('No valid sheets in content.xml');
  return sheets;
}

function renderSheetsToMarkdown(sheets) {
  const lines = [];
  const multi = sheets.length > 1;
  const renderNode = (node, depth) => {
    const tags = node.labels?.length ? ' ' + node.labels.map((l) => `\`${l}\``).join(' ') : '';
    const heading = `${node.title}${tags}`;
    if (depth <= 3) {
      if (lines.length && lines[lines.length - 1] !== '') lines.push('');
      lines.push(`${'#'.repeat(depth)} ${heading}`);
      if (node.notes) {
        lines.push('');
        for (const l of node.notes.replace(/\r\n/g, '\n').split('\n')) lines.push(`> ${l}`);
      }
      for (const c of node.callouts ?? []) { lines.push(''); lines.push(`> 标注：${c}`); }
      for (const s of node.summaries ?? []) { lines.push(''); lines.push(`> 概要：${s}`); }
    } else {
      const indent = '  '.repeat(depth - 4);
      lines.push(`${indent}- ${heading}`);
      if (node.notes) {
        for (const l of node.notes.replace(/\r\n/g, '\n').split('\n')) lines.push(`${indent}  > ${l}`);
      }
      for (const c of node.callouts ?? []) lines.push(`${indent}  > 标注：${c}`);
      for (const s of node.summaries ?? []) lines.push(`${indent}  > 概要：${s}`);
    }
    for (const child of node.children ?? []) renderNode(child, depth + 1);
  };

  for (const sheet of sheets) {
    if (multi) {
      if (lines.length && lines[lines.length - 1] !== '') lines.push('');
      lines.push(`# ${sheet.title}`);
      renderNode(sheet.root, 2);
    } else {
      renderNode(sheet.root, 1);
    }
    if (sheet.detached?.length) {
      if (lines.length && lines[lines.length - 1] !== '') lines.push('');
      lines.push('## 自由主题');
      for (const d of sheet.detached) renderNode(d, 4);
    }
  }
  return lines.join('\n').trim() + '\n';
}

function main() {
  const filePath = process.argv[2];
  if (!filePath) {
    console.error('Usage: node xmind-to-md.mjs <path/to/file.xmind>');
    process.exit(1);
  }
  const buf = fs.readFileSync(filePath);
  const entries = readZipEntries(buf);
  if (entries['manifest.json']) {
    try {
      const manifest = JSON.parse(entries['manifest.json']);
      const fe = manifest['file-entries'];
      if (fe && typeof fe === 'object') {
        for (const v of Object.values(fe)) {
          if (v && typeof v === 'object' && ('encryption-data' in v || 'encryptionData' in v)) {
            console.error('Error: 该 .xmind 文件已加密，无法解析 (XMIND_ENCRYPTED)');
            process.exit(2);
          }
        }
      }
    } catch {
      // ignore malformed manifest
    }
  }
  let sheets;
  if (entries['content.json']) sheets = parseContentJson(entries['content.json']);
  else if (entries['content.xml']) sheets = parseContentXml(entries['content.xml']);
  else throw new Error('Missing content.json and content.xml in .xmind archive');

  process.stdout.write(renderSheetsToMarkdown(sheets));
}

try {
  main();
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
