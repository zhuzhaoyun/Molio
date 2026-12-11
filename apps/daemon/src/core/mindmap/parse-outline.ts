import type { MindMapDocument, MindMapNode } from './types.js';

interface HeadingFrame {
  level: number;
  node: MindMapNode;
}

interface ListFrame {
  depth: number;
  node: MindMapNode;
}

/**
 * Inverse of render-md.ts for the export path: fold a Markdown document's
 * headings (`#{1,6}`) and nested list items (`- ` / `* `) back into a
 * MindMapDocument tree. Everything else — paragraphs, blockquotes, code —
 * carries no outline structure and is ignored, as is anything inside fenced
 * code blocks or YAML frontmatter.
 *
 * Root assembly: the first heading becomes the sheet root and any further
 * top-level headings fold under it; a document with no headings at all gets a
 * single root titled `opts.fallbackTitle` (the caller passes the file name).
 */
export function parseMarkdownOutline(md: string, opts: { fallbackTitle: string }): MindMapDocument {
  // Strip a leading BOM so "﻿# 标题" still parses as a heading (decoders
  // usually remove it; this guards direct callers).
  const lines = md.replace(/^﻿/, '').replace(/\r\n/g, '\n').split('\n');

  const roots: MindMapNode[] = [];
  const headingStack: HeadingFrame[] = [];
  const listStack: ListFrame[] = [];
  let sawHeading = false;
  let inFence = false;
  let i = 0;

  // Skip YAML frontmatter so `title:` metadata never parses as a horizontal rule hunt.
  if (lines[0]?.trim() === '---') {
    for (i = 1; i < lines.length; i++) {
      if (lines[i]?.trim() === '---') {
        i++;
        break;
      }
    }
  }

  const attachToListParent = (node: MindMapNode, depth: number): void => {
    while (listStack.length > 0 && (listStack[listStack.length - 1] as ListFrame).depth >= depth) {
      listStack.pop();
    }
    if (listStack.length > 0) {
      ((listStack[listStack.length - 1] as ListFrame).node.children).push(node);
    } else if (headingStack.length > 0) {
      ((headingStack[headingStack.length - 1] as HeadingFrame).node.children).push(node);
    } else {
      roots.push(node);
    }
    listStack.push({ depth, node });
  };

  for (; i < lines.length; i++) {
    const line = lines[i] as string;

    if (/^(```|~~~)/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const heading = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
    if (heading) {
      const level = (heading[1] as string).length;
      const node: MindMapNode = { title: heading[2] as string, children: [] };
      while (headingStack.length > 0 && (headingStack[headingStack.length - 1] as HeadingFrame).level >= level) {
        headingStack.pop();
      }
      if (headingStack.length > 0) {
        ((headingStack[headingStack.length - 1] as HeadingFrame).node.children).push(node);
      } else {
        roots.push(node);
      }
      headingStack.push({ level, node });
      listStack.length = 0;
      sawHeading = true;
      continue;
    }

    const item = /^(\s*)(?:[-*+]|\d{1,9}[.)])\s+(.*?)\s*$/.exec(line);
    if (item) {
      const indent = (item[1] as string).length;
      // 2-space steps, odd indents tolerated: 0-1 → depth 0, 2-3 → 1, …
      const depth = Math.floor((indent + 1) / 2);
      const node: MindMapNode = { title: item[2] as string, children: [] };
      attachToListParent(node, depth);
    }
  }

  let root: MindMapNode;
  if (sawHeading && roots.length > 0) {
    root = roots[0] as MindMapNode;
    for (const extra of roots.slice(1)) root.children.push(extra);
  } else {
    root = { title: opts.fallbackTitle, children: roots };
  }

  return { format: 'xmind-json', sheets: [{ title: '', root }] };
}
