import type { MindMapDocument, MindMapNode, MindMapSheet } from './types.js';

function formatTitle(node: MindMapNode): string {
  const tags = node.labels && node.labels.length > 0
    ? ' ' + node.labels.map((l) => `\`${l}\``).join(' ')
    : '';
  return `${node.title}${tags}`;
}

function pushNotes(lines: string[], notes: string | undefined, indent: string): void {
  if (!notes) return;
  for (const line of notes.replace(/\r\n/g, '\n').split('\n')) {
    lines.push(`${indent}> ${line}`);
  }
}

function renderNode(lines: string[], node: MindMapNode, depth: number): void {
  const headingText = formatTitle(node);

  if (depth <= 3) {
    const hashes = '#'.repeat(depth);
    if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
    lines.push(`${hashes} ${headingText}`);
    if (node.notes) {
      lines.push('');
      pushNotes(lines, node.notes, '');
    }
    for (const c of node.callouts ?? []) {
      lines.push('');
      lines.push(`> 标注：${c}`);
    }
    for (const s of node.summaries ?? []) {
      lines.push('');
      lines.push(`> 概要：${s}`);
    }
    for (const child of node.children) {
      renderNode(lines, child, depth + 1);
    }
    return;
  }

  const indent = '  '.repeat(depth - 4);
  lines.push(`${indent}- ${headingText}`);
  pushNotes(lines, node.notes, `${indent}  `);
  for (const c of node.callouts ?? []) {
    lines.push(`${indent}  > 标注：${c}`);
  }
  for (const s of node.summaries ?? []) {
    lines.push(`${indent}  > 概要：${s}`);
  }
  for (const child of node.children) {
    renderNode(lines, child, depth + 1);
  }
}

function renderSheet(lines: string[], sheet: MindMapSheet, multiSheet: boolean): void {
  if (multiSheet) {
    if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
    lines.push(`# ${sheet.title}`);
    renderNode(lines, sheet.root, 2);
  } else {
    renderNode(lines, sheet.root, 1);
  }

  if (sheet.detached && sheet.detached.length > 0) {
    if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
    lines.push('## 自由主题');
    for (const d of sheet.detached) {
      renderNode(lines, d, 4);
    }
  }
}

export function renderMindMapToMarkdown(doc: MindMapDocument): string {
  const lines: string[] = [];
  const multiSheet = doc.sheets.length > 1;
  for (const sheet of doc.sheets) {
    renderSheet(lines, sheet, multiSheet);
  }
  return lines.join('\n').trim() + '\n';
}
