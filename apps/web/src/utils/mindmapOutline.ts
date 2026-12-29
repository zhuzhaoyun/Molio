/**
 * Which documents get a 导图 entry?
 *
 * Two gates, because the two sources are not the same question:
 *
 * - `.xmind` files already ARE mind maps: `hasMindmapStructure` only asks
 *   whether the parser produced a tree (≥ 2 nodes). Notes come out of the
 *   parser as blockquotes, so a note-heavy map would fail any "mostly
 *   outline" test — and must not.
 * - `.md` documents are ordinary notes, and a mind map only shows headings
 *   and list items: paragraphs, tables and quotes are dropped. For an
 *   article that leaves a skeleton of section titles (the 目录 button already
 *   does that job). `isOutlineNote` therefore asks how much of the text the
 *   map can actually carry, and only qualifies outline-style notes.
 *
 * Deliberately mirrors the daemon's parse-outline rules
 * (apps/daemon/src/core/mindmap/parse-outline.ts) but stays a cheap line
 * scan so nothing heavy lands in the main bundle.
 */
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const LIST_RE = /^(\s*)(?:[-*+]|\d{1,9}[.)])\s+(.*)$/;
const FENCE_RE = /^(```|~~~)/;
const CONTINUATION_RE = /^\s{2,}\S/;

/** A `.md` note qualifies when a mind map would carry at least this share of its text. */
export const MIN_OUTLINE_COVERAGE = 0.7;
/** Root + two branches is the smallest thing worth calling a map. */
const MIN_OUTLINE_NODES = 3;
const MIN_STRUCTURE_NODES = 2;

export interface MindmapOutlineStats {
  /** Number of headings + list items. */
  nodes: number;
  /** Outline text ÷ (outline text + prose text); 0 when the document has neither. */
  coverage: number;
}

export function measureMindmapOutline(md: string): MindmapOutlineStats {
  const lines = md.replace(/^﻿/, '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  if (lines[0]?.trim() === '---') {
    for (i = 1; i < lines.length; i++) {
      if (lines[i]?.trim() === '---') {
        i++;
        break;
      }
    }
  }

  let nodes = 0;
  let outlineChars = 0;
  let proseChars = 0;
  let inFence = false;
  let inList = false;
  let inComment = false;
  for (; i < lines.length; i++) {
    const line = lines[i] as string;
    if (FENCE_RE.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    // Code is neither outline nor prose: it is dropped by the map, but it
    // must not make an outline note look like an article.
    if (inFence) continue;

    const text = line.trim();
    if (!text) continue;

    // HTML comments are invisible on screen, so they are neither outline nor
    // prose. A sandbox note opens with its whole snapshot in one.
    if (inComment) {
      if (text.includes('-->')) inComment = false;
      continue;
    }
    if (text.startsWith('<!--')) {
      if (!text.includes('-->')) inComment = true;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      nodes++;
      outlineChars += (heading[2] as string).trim().length;
      inList = false;
      continue;
    }

    const item = LIST_RE.exec(line);
    if (item) {
      nodes++;
      outlineChars += (item[2] as string).trim().length;
      inList = true;
      continue;
    }

    // An indented non-list line right under a list item continues that item.
    if (inList && CONTINUATION_RE.test(line)) {
      outlineChars += text.length;
      continue;
    }
    inList = false;
    proseChars += text.length;
  }

  const total = outlineChars + proseChars;
  return { nodes, coverage: total > 0 ? outlineChars / total : 0 };
}

export function countMindmapOutlineNodes(md: string): number {
  return measureMindmapOutline(md).nodes;
}

/** `.xmind`-derived markdown: the parse produced a tree. */
export function hasMindmapStructure(md: string): boolean {
  return countMindmapOutlineNodes(md) >= MIN_STRUCTURE_NODES;
}

/** `.md` document: an outline-style note, where a mind map carries most of the text. */
export function isOutlineNote(md: string): boolean {
  const { nodes, coverage } = measureMindmapOutline(md);
  return nodes >= MIN_OUTLINE_NODES && coverage >= MIN_OUTLINE_COVERAGE;
}
