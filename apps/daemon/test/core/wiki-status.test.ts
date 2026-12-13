import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync, existsSync } from 'node:fs';
import { annotateTreeStatus, invalidateLogCache } from '../../src/core/wiki-status.js';
import { scanTree } from '../../src/core/knowledge.js';
import type { TreeNode } from '@molio/contracts';

/**
 * wiki-status derives ingest state from wiki/log.md (the Agent-maintained
 * truth), so legacy vaults work without migration. Tests cover the log parser
 * + three-state annotation, with mtimes controlled via utimesSync.
 */

function setMtime(file: string, dateStr: string): void {
  const s = Math.floor(new Date(dateStr).getTime() / 1000);
  utimesSync(file, s, s);
}

function findFile(nodes: TreeNode[], relPath: string): TreeNode | null {
  for (const n of nodes) {
    if (n.path === relPath) return n;
    if (n.children) {
      const f = findFile(n.children, relPath);
      if (f) return f;
    }
  }
  return null;
}

function statusOf(nodes: TreeNode[], relPath: string): string | undefined {
  return findFile(nodes, relPath)?.ingestStatus;
}

function writeLog(vault: string, body: string): void {
  mkdirSync(join(vault, 'wiki'), { recursive: true });
  writeFileSync(join(vault, 'wiki', 'log.md'), body, 'utf-8');
}

describe('wiki-status (log.md-derived ingest state)', () => {
  let vault: string;

  beforeEach(() => {
    vault = mkdtempSync(join(tmpdir(), 'molio-wiki-status-'));
  });

  afterEach(() => {
    invalidateLogCache(vault);
    rmSync(vault, { recursive: true, force: true });
  });

  it('leaves the tree untouched when there is no wiki/log.md', async () => {
    writeFileSync(join(vault, 'a.md'), 'A');
    const nodes = scanTree(vault);
    await annotateTreeStatus(vault, nodes);
    assert.equal(statusOf(nodes, 'a.md'), undefined);
  });

  it('批量名称匹配支持重叠、包含和同名文件，增删后不沿用旧结果', async () => {
    const text = '资料'.repeat(60000) + ' 前缀 Alpha Beta 扩展 𠀀ABCDEF';
    writeLog(vault, text);
    const nodes: TreeNode[] = Array.from({ length: 350 }, (_, i) => ({
      type: 'file', name: '测试材料编号' + i + '.md', path: 'raw/' + i + '.md',
    }));
    for (const name of ['alpha beta', '前缀AlphaBeta', 'AlphaBeta扩展', '𠀀abcdef', 'alpha beta']) {
      nodes.push({ type: 'file', name: name + '.md', path: 'raw/' + nodes.length + '.md' });
    }
    await annotateTreeStatus(vault, nodes);
    assert.ok(nodes.slice(0, 350).every(n => n.ingestStatus === 'pending'));
    assert.ok(nodes.slice(350).every(n => n.ingestStatus === 'tracked-clean'));
    nodes[0]!.name = '前缀AlphaBeta扩展.md';
    nodes[350]!.name = 'unmentioned.md';
    await annotateTreeStatus(vault, nodes);
    assert.equal(nodes[0]!.ingestStatus, 'tracked-clean');
    assert.equal(nodes[350]!.ingestStatus, 'pending');
    invalidateLogCache(vault);
    writeLog(vault, 'empty');
    await annotateTreeStatus(vault, nodes);
    assert.equal(nodes[0]!.ingestStatus, 'pending');
  });

  it('marks a file ingested (clean) when mtime <= ingest date', async () => {
    const f = join(vault, 'a.md');
    writeFileSync(f, 'A');
    setMtime(f, '2026-06-20T10:00:00');
    writeLog(vault, '## 2026-06-25 12:00 | ingest | a.md\n- created 1 page\n');

    const nodes = scanTree(vault);
    await annotateTreeStatus(vault, nodes);
    assert.equal(statusOf(nodes, 'a.md'), 'tracked-clean');
  });

  it('marks a file stale (modified) when mtime > ingest date', async () => {
    const f = join(vault, 'b.md');
    writeFileSync(f, 'B');
    setMtime(f, '2026-06-30T10:00:00'); // after the ingest date
    writeLog(vault, '## 2026-06-25 12:00 | ingest | b.md\n');

    const nodes = scanTree(vault);
    await annotateTreeStatus(vault, nodes);
    assert.equal(statusOf(nodes, 'b.md'), 'tracked-modified');
  });

  it('marks a file pending when it is not in the log', async () => {
    writeFileSync(join(vault, 'c.md'), 'C');
    writeLog(vault, '## 2026-06-25 12:00 | ingest | other.md\n');

    const nodes = scanTree(vault);
    await annotateTreeStatus(vault, nodes);
    assert.equal(statusOf(nodes, 'c.md'), 'pending');
  });

  it('uses the latest ingest date when multiple entries exist for a file', async () => {
    const f = join(vault, 'a.md');
    writeFileSync(f, 'A');
    setMtime(f, '2026-06-28T10:00:00'); // after first ingest, before second
    writeLog(vault, [
      '## 2026-06-27 10:00 | ingest | a.md',
      '## 2026-06-29 10:00 | ingest | a.md',
      '',
    ].join('\n'));

    const nodes = scanTree(vault);
    await annotateTreeStatus(vault, nodes);
    // latest ingest 06-29 >= mtime 06-28 → clean
    assert.equal(statusOf(nodes, 'a.md'), 'tracked-clean');
  });

  it('parses date-only entries (no time)', async () => {
    const f = join(vault, 'a.md');
    writeFileSync(f, 'A');
    setMtime(f, '2026-06-20T10:00:00');
    writeLog(vault, '## 2026-06-25 | ingest | a.md\n');

    const nodes = scanTree(vault);
    await annotateTreeStatus(vault, nodes);
    assert.equal(statusOf(nodes, 'a.md'), 'tracked-clean');
  });

  it('a build entry covers sources unmodified since build (clean)', async () => {
    const d = join(vault, 'd.md');
    writeFileSync(d, 'D');
    setMtime(d, '2026-06-20T10:00:00'); // unmodified since build
    // build late in the day so file birthtime (now, today) <= build time
    writeLog(vault, '## 2026-06-25 23:59 | build | initial build\n');

    const nodes = scanTree(vault);
    await annotateTreeStatus(vault, nodes);
    assert.equal(statusOf(nodes, 'd.md'), 'tracked-clean');
  });

  it('a build entry leaves sources modified after build (no later ingest) pending', async () => {
    // mtime-only build coverage: a file modified after build with no later
    // ingest shows `pending` (re-ingest needed), not `stale` — the trade-off
    // for avoiding a per-file birthtime stat. Both mean "re-ingest".
    const e = join(vault, 'e.md');
    writeFileSync(e, 'E');
    setMtime(e, '2026-06-30T10:00:00'); // modified after build
    writeLog(vault, '## 2026-06-25 23:59 | build | initial build\n');

    const nodes = scanTree(vault);
    await annotateTreeStatus(vault, nodes);
    assert.equal(statusOf(nodes, 'e.md'), 'pending');
  });

  it('a file modified after build but re-ingested later shows clean', async () => {
    const e = join(vault, 'e.md');
    writeFileSync(e, 'E');
    setMtime(e, '2026-06-28T10:00:00'); // modified after build, before re-ingest
    writeLog(vault, [
      '## 2026-06-25 23:59 | build | initial build',
      '## 2026-06-29 10:00 | ingest | e.md',
      '',
    ].join('\n'));

    const nodes = scanTree(vault);
    await annotateTreeStatus(vault, nodes);
    // latest ingest 06-29 >= mtime 06-28 → clean (ingest path is exact)
    assert.equal(statusOf(nodes, 'e.md'), 'tracked-clean');
  });

  it('directory rollup reflects the worst descendant', async () => {
    mkdirSync(join(vault, 'sub'), { recursive: true });
    const clean = join(vault, 'sub', 'clean.md');
    const pend = join(vault, 'sub', 'pend.md');
    writeFileSync(clean, 'C');
    writeFileSync(pend, 'P');
    setMtime(clean, '2026-06-20T10:00:00');
    writeLog(vault, '## 2026-06-25 12:00 | ingest | clean.md\n');

    const nodes = scanTree(vault);
    await annotateTreeStatus(vault, nodes);
    const dir = findFile(nodes, 'sub');
    assert.equal(dir?.ingestStatus, 'pending'); // pend.md is pending → rollup pending
  });

  it('caches the parse and re-reads when log.md mtime changes', async () => {
    const f = join(vault, 'a.md');
    writeFileSync(f, 'A');
    setMtime(f, '2026-06-20T10:00:00');
    writeLog(vault, '## 2026-06-25 12:00 | ingest | a.md\n');

    const nodes1 = scanTree(vault);
    await annotateTreeStatus(vault, nodes1);
    assert.equal(statusOf(nodes1, 'a.md'), 'tracked-clean');

    // Rewrite log WITHOUT the ingest entry; bump mtime so cache invalidates.
    writeFileSync(join(vault, 'wiki', 'log.md'), '# 构建日志\n');
    setMtime(join(vault, 'wiki', 'log.md'), '2026-06-26T10:00:00');

    const nodes2 = scanTree(vault);
    await annotateTreeStatus(vault, nodes2);
    assert.equal(statusOf(nodes2, 'a.md'), 'pending');
  });

  describe('wiki/sources frontmatter `sources:` signal', () => {
    function writeSourcePage(vault: string, page: string, sources: string[], mtime?: string): void {
      mkdirSync(join(vault, 'wiki', 'sources'), { recursive: true });
      const items = sources.map((s) => `  - "${s}"`).join('\n');
      const body = `---\ntype: source\ntitle: "${page}"\nsources:\n${items}\n---\n# ${page}\n`;
      const p = join(vault, 'wiki', 'sources', page);
      writeFileSync(p, body);
      if (mtime) setMtime(p, mtime);
    }

    it('marks a file ingested when a sources page lists it by path', async () => {
      mkdirSync(join(vault, 'Clippings'), { recursive: true });
      const f = join(vault, 'Clippings', 'foo.md');
      writeFileSync(f, 'F');
      setMtime(f, '2026-06-20T10:00:00');
      writeSourcePage(vault, 'foo.md', ['Clippings/foo.md'], '2026-06-25T10:00:00');

      const nodes = scanTree(vault);
      await annotateTreeStatus(vault, nodes);
      assert.equal(statusOf(nodes, 'Clippings/foo.md'), 'tracked-clean');
    });

    it('marks a file ingested when listed by bare basename', async () => {
      writeFileSync(join(vault, 'bar.pdf'), 'B');
      setMtime(join(vault, 'bar.pdf'), '2026-06-20T10:00:00');
      writeSourcePage(vault, 'bar.md', ['bar.pdf'], '2026-06-25T10:00:00');

      const nodes = scanTree(vault);
      await annotateTreeStatus(vault, nodes);
      assert.equal(statusOf(nodes, 'bar.pdf'), 'tracked-clean');
    });

    it('marks a file ingested via a wiki-link source (no .md)', async () => {
      mkdirSync(join(vault, 'raw', 'wechat', '2026-06-18'), { recursive: true });
      const f = join(vault, 'raw', 'wechat', '2026-06-18', 'note.md');
      writeFileSync(f, 'N');
      setMtime(f, '2026-06-20T10:00:00');
      writeSourcePage(vault, 'note.md', ['[[raw/wechat/2026-06-18/note]]'], '2026-06-25T10:00:00');

      const nodes = scanTree(vault);
      await annotateTreeStatus(vault, nodes);
      assert.equal(statusOf(nodes, 'raw/wechat/2026-06-18/note.md'), 'tracked-clean');
    });

    it('flags a source stale when modified after its sources-page mtime', async () => {
      mkdirSync(join(vault, 'Clippings'), { recursive: true });
      const f = join(vault, 'Clippings', 'foo.md');
      writeFileSync(f, 'F');
      setMtime(f, '2026-06-30T10:00:00'); // modified after the page
      writeSourcePage(vault, 'foo.md', ['Clippings/foo.md'], '2026-06-25T10:00:00');

      const nodes = scanTree(vault);
      await annotateTreeStatus(vault, nodes);
      assert.equal(statusOf(nodes, 'Clippings/foo.md'), 'tracked-modified');
    });

    it('works without log.md (sources pages only)', async () => {
      mkdirSync(join(vault, 'Clippings'), { recursive: true });
      const f = join(vault, 'Clippings', 'foo.md');
      writeFileSync(f, 'F');
      setMtime(f, '2026-06-20T10:00:00');
      writeSourcePage(vault, 'foo.md', ['Clippings/foo.md'], '2026-06-25T10:00:00');
      // No wiki/log.md at all.
      assert.ok(!existsSync(join(vault, 'wiki', 'log.md')));

      const nodes = scanTree(vault);
      await annotateTreeStatus(vault, nodes);
      assert.equal(statusOf(nodes, 'Clippings/foo.md'), 'tracked-clean');
    });
  });

  describe('lazy wiki-blob fast paths (vault-switch perf)', () => {
    it('skips reading wiki/*.md completely when vault only has files under wiki/', async () => {
      mkdirSync(join(vault, 'wiki', 'entities'), { recursive: true });
      writeLog(vault, '## 2026-06-25 12:00 | build | initial build\n');
      writeFileSync(join(vault, 'wiki', 'entities', 'hero.md'), '# Hero\n');

      const fsMod = await import('node:fs');
      let wikiReads = 0;
      const origRead = fsMod.default.readFileSync;
      fsMod.default.readFileSync = ((p: Parameters<typeof origRead>[0], ...rest: unknown[]) => {
        if (String(p).includes('entities') || String(p).endsWith('log.md')) wikiReads++;
        return (origRead as (...args: unknown[]) => unknown)(p, ...rest);
      }) as typeof origRead;
      try {
        const nodes = scanTree(vault);
        await annotateTreeStatus(vault, nodes);
        assert.equal(wikiReads, 0, 'pure-wiki vaults should perform zero wiki file reads');
      } finally {
        fsMod.default.readFileSync = origRead;
      }
    });

    it('skips reading wiki/entities/*.md when all non-wiki sources match strict signals, and falls back lazily when unmatched', async () => {
      mkdirSync(join(vault, 'wiki', 'entities'), { recursive: true });
      const entityPath = join(vault, 'wiki', 'entities', 'concept.md');
      writeFileSync(entityPath, '# Concept\nMentions unmatched-long-source-name inside body.\n');
      const strictSrc = join(vault, 'strict.md');
      writeFileSync(strictSrc, 'strict');
      setMtime(strictSrc, '2026-06-20T10:00:00');
      writeLog(vault, '## 2026-06-25 12:00 | ingest | strict.md\n');

      const fsMod = await import('node:fs');
      let entityReads = 0;
      const origRead = fsMod.default.readFileSync;
      fsMod.default.readFileSync = ((p: Parameters<typeof origRead>[0], ...rest: unknown[]) => {
        if (String(p) === entityPath) entityReads++;
        return (origRead as (...args: unknown[]) => unknown)(p, ...rest);
      }) as typeof origRead;
      try {
        const nodes1 = scanTree(vault);
        await annotateTreeStatus(vault, nodes1);
        assert.equal(statusOf(nodes1, 'strict.md'), 'tracked-clean');
        assert.equal(entityReads, 0, 'strict match should not walk wiki/entities');

        // Now add an unmatched source whose >=8-char stem is mentioned in entityPath
        const fallbackSrc = join(vault, 'unmatched-long-source-name.md');
        writeFileSync(fallbackSrc, 'fallback');
        setMtime(fallbackSrc, '2026-06-20T10:00:00');
        const nodes2 = scanTree(vault);
        await annotateTreeStatus(vault, nodes2);
        assert.equal(entityReads, 1, 'unmatched source should lazily load wikiBlob once');
        assert.equal(statusOf(nodes2, 'unmatched-long-source-name.md'), 'tracked-clean');
      } finally {
        fsMod.default.readFileSync = origRead;
      }
    });
  });
});
