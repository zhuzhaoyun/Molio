import fs from 'node:fs';
import path from 'node:path';
import { MindMapParseError, type MindMapDocument } from './types.js';
import { parseXmindBuffer } from './xmind.js';
import { renderMindMapToMarkdown } from './render-md.js';

export { MindMapParseError, MindMapProtectedError } from './types.js';
export type { MindMapDocument, MindMapNode, MindMapSheet, MindMapErrorCode } from './types.js';
export { renderMindMapToMarkdown } from './render-md.js';

/** Mind map extensions — phase 1 supports .xmind; .mm/.opml adapters plug in here later. */
export const MINDMAP_EXTS = ['.xmind'] as const;

export function isMindMapFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return (MINDMAP_EXTS as readonly string[]).includes(ext);
}

export function parseMindMapBuffer(ext: string, buf: Uint8Array): MindMapDocument {
  const norm = ext.toLowerCase();
  if (norm === '.xmind') {
    return parseXmindBuffer(buf);
  }
  throw new MindMapParseError('UNSUPPORTED_FORMAT', `Unsupported mind map format: ${ext}`);
}

export function parseMindMapFile(filePath: string): MindMapDocument {
  const ext = path.extname(filePath).toLowerCase();
  const buf = fs.readFileSync(filePath);
  return parseMindMapBuffer(ext, buf);
}

export function extractMindMapMarkdown(filePath: string): string {
  return renderMindMapToMarkdown(parseMindMapFile(filePath));
}
