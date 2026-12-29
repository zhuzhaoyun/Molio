import { randomUUID } from 'node:crypto';
import { zipSync, strToU8 } from 'fflate';
import type { MindMapDocument, MindMapNode } from './types.js';

/**
 * Serialize a MindMapDocument into a standard XMind Zen/2020+ `.xmind` zip.
 *
 * Format mirrors the official xmind-generator's byte layout (spike-verified
 * 2026-12-11; see docs/2026-12-08-mindmap-xmind-integration-design.md §6.2):
 * four entries — content.json (sheet/rootTopic/children.attached, UUID ids,
 * `children` omitted on childless topics), metadata.json, manifest.json, and
 * an empty `resources/` directory entry. Scope is the export path: documents
 * built by parseMarkdownOutline (single sheet, no detached/topics metadata),
 * so detached nodes are intentionally not carried.
 *
 * Writer only — nothing here ever writes into a vault; the source `.xmind`
 * immutability constraint (MindMapProtectedError) is untouched.
 */
function topicJson(node: MindMapNode): Record<string, unknown> {
  const t: Record<string, unknown> = {
    id: randomUUID(),
    class: 'topic',
    title: node.title,
  };
  if (node.children.length > 0) {
    t.children = { attached: node.children.map(topicJson) };
  }
  return t;
}

export function buildXmindBuffer(doc: MindMapDocument): Uint8Array {
  const sheets = doc.sheets.map((sheet) => ({
    id: randomUUID(),
    class: 'sheet',
    title: sheet.title,
    rootTopic: topicJson(sheet.root),
  }));

  return zipSync({
    'content.json': strToU8(JSON.stringify(sheets)),
    'metadata.json': strToU8(
      JSON.stringify({ creator: { name: 'Molio' }, dataStructureVersion: '2' }),
    ),
    'manifest.json': strToU8(JSON.stringify({ 'file-entries': {} })),
    'resources/': new Uint8Array(0),
  });
}
