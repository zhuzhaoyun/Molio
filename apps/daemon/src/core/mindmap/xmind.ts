import zlib from 'node:zlib';
import { strFromU8 } from 'fflate';
import { MindMapParseError, type MindMapDocument, type MindMapNode, type MindMapSheet } from './types.js';

export const MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024;

const TARGET_ENTRIES = new Set(['manifest.json', 'content.json', 'content.xml']);

/**
 * Walk the ZIP central directory and inflate only the target entries, with a
 * hard cap on actual decompressed output. The cap keys on what zlib actually
 * produced (maxOutputLength), NOT the central-directory's declared
 * originalSize — a crafted archive can lie about sizes to slip a bomb past a
 * declaration-based check. Bounded inflate also keeps worst-case CPU ~ms
 * instead of blocking the daemon's single-threaded event loop.
 */
function readXmindEntries(buf: Buffer): Record<string, string> {
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new MindMapParseError('XMIND_INVALID', 'Corrupt or unsupported .xmind ZIP archive');
  }

  const cdEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const out: Record<string, string> = {};

  for (let i = 0; i < cdEntries; i++) {
    if (cdOffset + 46 > buf.length || buf.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new MindMapParseError('XMIND_INVALID', 'Invalid ZIP central directory header');
    }
    const method = buf.readUInt16LE(cdOffset + 10);
    const compSize = buf.readUInt32LE(cdOffset + 20);
    const nameLen = buf.readUInt16LE(cdOffset + 28);
    const extraLen = buf.readUInt16LE(cdOffset + 30);
    const commentLen = buf.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = buf.readUInt32LE(cdOffset + 42);
    const name = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf-8');
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (!TARGET_ENTRIES.has(name)) continue;

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new MindMapParseError('XMIND_INVALID', `Invalid local file header for ${name}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);

    let data: Buffer;
    if (method === 0) {
      if (raw.length > MAX_DECOMPRESSED_BYTES) {
        throw new MindMapParseError('XMIND_TOO_LARGE', `Decompressed ${name} exceeds limit`);
      }
      data = raw;
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
      } catch {
        throw new MindMapParseError('XMIND_TOO_LARGE', `Decompressed ${name} exceeds ${MAX_DECOMPRESSED_BYTES} bytes`);
      }
    } else {
      throw new MindMapParseError('XMIND_INVALID', `Unsupported ZIP compression method ${method} for ${name}`);
    }
    out[name] = strFromU8(data);
  }
  return out;
}

interface XmindJsonTopic {
  title?: unknown;
  notes?: { plain?: { content?: unknown } };
  labels?: unknown;
  children?: {
    attached?: unknown;
    detached?: unknown;
    callout?: unknown;
    summary?: unknown;
  };
}

interface XmindJsonSheet {
  title?: unknown;
  rootTopic?: XmindJsonTopic;
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function parseJsonTopic(raw: unknown): MindMapNode {
  const topic = (raw && typeof raw === 'object' ? raw : {}) as XmindJsonTopic;
  const title = asString(topic.title) || '(无标题)';
  const notes = asString(topic.notes?.plain?.content) || undefined;
  const labels = Array.isArray(topic.labels)
    ? topic.labels.map(asString).filter(Boolean)
    : undefined;
  const attachedRaw = Array.isArray(topic.children?.attached) ? topic.children.attached : [];
  const calloutRaw = Array.isArray(topic.children?.callout) ? topic.children.callout : [];
  const summaryRaw = Array.isArray(topic.children?.summary) ? topic.children.summary : [];

  const callouts = calloutRaw
    .map((c) => asString((c as XmindJsonTopic)?.title))
    .filter(Boolean);
  const summaries = summaryRaw
    .map((s) => asString((s as XmindJsonTopic)?.title))
    .filter(Boolean);

  return {
    title,
    ...(notes ? { notes } : {}),
    ...(labels && labels.length > 0 ? { labels } : {}),
    ...(callouts.length > 0 ? { callouts } : {}),
    ...(summaries.length > 0 ? { summaries } : {}),
    children: attachedRaw.map(parseJsonTopic),
  };
}

function parseContentJson(text: string): MindMapDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new MindMapParseError('XMIND_INVALID', 'Invalid content.json in .xmind archive');
  }
  const sheetList = Array.isArray(parsed) ? parsed : [parsed];
  const sheets: MindMapSheet[] = [];
  for (const raw of sheetList) {
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as XmindJsonSheet;
    if (!s.rootTopic) continue;
    const root = parseJsonTopic(s.rootTopic);
    const detachedRaw = Array.isArray(s.rootTopic.children?.detached)
      ? s.rootTopic.children.detached
      : [];
    const detached = detachedRaw.map(parseJsonTopic);
    sheets.push({
      title: asString(s.title) || root.title,
      root,
      ...(detached.length > 0 ? { detached } : {}),
    });
  }
  if (sheets.length === 0) {
    throw new MindMapParseError('XMIND_INVALID', 'No valid sheets found in content.json');
  }
  return { format: 'xmind-json', sheets };
}

// ── Lightweight XML parser for XMind 8 content.xml ──

interface XmlElement {
  tag: string;
  attrs: Record<string, string>;
  text: string;
  children: XmlElement[];
}

function decodeXmlEntities(input: string): string {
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

function parseXmlAttrs(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrStr)) !== null) {
    const key = m[1];
    if (key) attrs[key] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function parseXml(xml: string): XmlElement {
  const root: XmlElement = { tag: '#root', attrs: {}, text: '', children: [] };
  const stack: XmlElement[] = [root];
  const tokenRe = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(xml)) !== null) {
    const full = m[0];
    const top = stack[stack.length - 1] ?? root;
    if (full.startsWith('<!--') || full.startsWith('<?')) continue;
    if (full.startsWith('<![CDATA[')) {
      top.text += full.slice(9, -3);
    } else if (m[1]) {
      const closeTag = m[1].includes(':') ? m[1].split(':').pop()! : m[1];
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i]?.tag === closeTag) {
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const rawTag = m[2];
      const tag = rawTag.includes(':') ? rawTag.split(':').pop()! : rawTag;
      const el: XmlElement = {
        tag,
        attrs: m[3] ? parseXmlAttrs(m[3]) : {},
        text: '',
        children: [],
      };
      top.children.push(el);
      if (!m[4]) stack.push(el);
    } else if (m[5]) {
      top.text += decodeXmlEntities(m[5]);
    }
  }
  return root;
}

function firstChild(el: XmlElement, tag: string): XmlElement | undefined {
  return el.children.find((c) => c.tag === tag);
}

function parseXmlTopic(el: XmlElement): MindMapNode {
  const titleEl = firstChild(el, 'title');
  const title = titleEl?.text.trim() || '(无标题)';

  const notesEl = firstChild(el, 'notes');
  const plainEl = notesEl ? firstChild(notesEl, 'plain') : undefined;
  const notes = plainEl?.text.trim() || undefined;

  const labelsEl = firstChild(el, 'labels');
  const labels = labelsEl
    ? labelsEl.children.filter((c) => c.tag === 'label').map((c) => c.text.trim()).filter(Boolean)
    : [];

  const children: MindMapNode[] = [];
  const callouts: string[] = [];
  const summaries: string[] = [];

  const childrenEl = firstChild(el, 'children');
  if (childrenEl) {
    for (const topicsEl of childrenEl.children) {
      if (topicsEl.tag !== 'topics') continue;
      const type = topicsEl.attrs.type ?? 'attached';
      for (const topicEl of topicsEl.children) {
        if (topicEl.tag !== 'topic') continue;
        if (type === 'attached') {
          children.push(parseXmlTopic(topicEl));
        } else if (type === 'callout') {
          const t = firstChild(topicEl, 'title')?.text.trim();
          if (t) callouts.push(t);
        } else if (type === 'summary') {
          const t = firstChild(topicEl, 'title')?.text.trim();
          if (t) summaries.push(t);
        }
      }
    }
  }

  return {
    title,
    ...(notes ? { notes } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(callouts.length > 0 ? { callouts } : {}),
    ...(summaries.length > 0 ? { summaries } : {}),
    children,
  };
}

function parseContentXml(xml: string): MindMapDocument {
  const root = parseXml(xml);
  const xmap = firstChild(root, 'xmap-content') ?? root;
  const sheetEls = xmap.children.filter((c) => c.tag === 'sheet');
  const sheets: MindMapSheet[] = [];

  for (const sheetEl of sheetEls) {
    const rootTopicEl = firstChild(sheetEl, 'topic');
    if (!rootTopicEl) continue;
    const rootNode = parseXmlTopic(rootTopicEl);
    const sheetTitle = firstChild(sheetEl, 'title')?.text.trim() || rootNode.title;

    const detached: MindMapNode[] = [];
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

    sheets.push({
      title: sheetTitle,
      root: rootNode,
      ...(detached.length > 0 ? { detached } : {}),
    });
  }

  if (sheets.length === 0) {
    throw new MindMapParseError('XMIND_INVALID', 'No valid sheets found in content.xml');
  }
  return { format: 'xmind-xml', sheets };
}

function hasEncryptionMarker(manifestText: string): boolean {
  try {
    const parsed = JSON.parse(manifestText) as Record<string, unknown>;
    const entries = parsed['file-entries'];
    if (entries && typeof entries === 'object') {
      for (const val of Object.values(entries as Record<string, unknown>)) {
        if (val && typeof val === 'object') {
          const rec = val as Record<string, unknown>;
          if ('encryption-data' in rec || 'encryptionData' in rec) return true;
        }
      }
    }
  } catch {
    // ignore malformed manifest
  }
  return false;
}

export function parseXmindBuffer(buf: Uint8Array): MindMapDocument {
  const entries = readXmindEntries(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength));

  if (entries['manifest.json'] && hasEncryptionMarker(entries['manifest.json'])) {
    throw new MindMapParseError('XMIND_ENCRYPTED', 'Encrypted .xmind files are not supported');
  }

  const contentJson = entries['content.json'];
  if (contentJson) {
    return parseContentJson(contentJson);
  }

  const contentXml = entries['content.xml'];
  if (contentXml) {
    return parseContentXml(contentXml);
  }

  throw new MindMapParseError('XMIND_INVALID', 'Missing content.json and content.xml in .xmind archive');
}
