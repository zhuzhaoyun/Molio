#!/usr/bin/env node
// index-audit.mjs — 跨平台分层 INDEX.md 对账、页数重算与旧单索引自动升级脚本。
//
// 替代 SKILL.md 中原本只能在 Bash 跑的 `find wiki/ ...` 与手工数页数：
//   node index-audit.mjs check   [--vault <dir>] [--json <out.json>]
//   node index-audit.mjs recount [--vault <dir>]
//   node index-audit.mjs migrate [--vault <dir>]
//
// 退出码：
//   0 = 通过 / 同步完成
//   1 = check 发现索引偏差（漏列页面、幽灵条目、页数不符或旧单索引布局）
//   2 = 参数错误或 wiki/ 目录不存在

import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['meta', 'images']);
const DIR_LABELS = {
  sources: '源文件摘要',
  entities: '实体',
  concepts: '概念',
  comparisons: '对比分析',
  questions: '归档问答',
  sessions: '会话归档',
};

const LINK_TARGET_RE = /\[\[([^[\]|#\r\n]+)(?:#[^[\]|\r\n]*)?(?:\|[^[\]\r\n]+)?\]\]/g;

function usage() {
  process.stderr.write(
    [
      'Usage:',
      '  node index-audit.mjs check   [--vault <dir>] [--json <out.json>]',
      '  node index-audit.mjs recount [--vault <dir>]',
      '  node index-audit.mjs migrate [--vault <dir>]',
    ].join('\n') + '\n',
  );
}

function parseCli(argv) {
  const opts = { cmd: null, vault: '.', json: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--vault') opts.vault = argv[++i];
    else if (a === '--json') opts.json = argv[++i];
    else if (a === '--help' || a === '-h') {
      usage();
      process.exit(0);
    } else if (!opts.cmd) {
      opts.cmd = a;
    } else {
      usage();
      process.exit(2);
    }
  }
  return opts;
}

function normalizeKey(s) {
  return s.trim().replace(/[\s_-]+/g, '').toLowerCase();
}

/** 扫描 wiki/<dirName> 下的全部内容页面（排除目录级大写 INDEX.md）。 */
function listContentPagesInDir(absDir) {
  const pages = [];
  function walk(cur, relPrefix) {
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        walk(path.join(cur, e.name), rel);
      } else if (e.isFile() && e.name.endsWith('.md')) {
        if (!relPrefix && e.name === 'INDEX.md') continue;
        // 子目录入口 <topic>/index.md 的规范链接名是 <topic> 或 <topic>/index
        const noExt = rel.replace(/\.md$/i, '');
        const canonical = noExt.endsWith('/index') ? noExt.slice(0, -'/index'.length) : noExt;
        const leaf = path.posix.basename(canonical);
        pages.push({
          rel,
          canonical,
          leaf,
          absPath: path.join(cur, e.name),
        });
      }
    }
  }
  walk(absDir, '');
  return pages;
}

/** 扫描 wiki/ 下的一级内容目录（跳过 meta / images / 隐藏目录）。 */
function listContentDirs(wikiDir) {
  let entries;
  try {
    entries = fs.readdirSync(wikiDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name))
    .map((e) => e.name)
    .sort();
}

function extractSummary(filePath) {
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
    for (const raw of body.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith('>')) continue;
      const m = line.match(/^(.*?[。！？!?])/);
      let summary = (m ? m[1] : line).replace(/\[\[|\]\]/g, '');
      if (summary.length > 60) summary = summary.slice(0, 60) + '…';
      return summary;
    }
  } catch {
    // ignore
  }
  return '（待补摘要）';
}

function parseLinkTargets(markdown) {
  const targets = [];
  for (const m of markdown.matchAll(LINK_TARGET_RE)) {
    const t = m[1].trim().replace(/\\/g, '/').replace(/\.md$/i, '');
    if (t) targets.push(t);
  }
  return targets;
}

function isLegacySingleIndex(rootIndexText, wikiDir, contentDirs) {
  if (/\[\[[^[\]]+\/INDEX(?:\|[^[\]]*)?\]\]/.test(rootIndexText)) return false;
  const anyDirIndex = contentDirs.some((d) => fs.existsSync(path.join(wikiDir, d, 'INDEX.md')));
  if (anyDirIndex) return false;
  const totalPages = contentDirs.reduce(
    (sum, d) => sum + listContentPagesInDir(path.join(wikiDir, d)).length,
    0,
  );
  return totalPages > 0;
}

function auditWiki(vault) {
  const wikiDir = path.join(vault, 'wiki');
  const rootIndexPath = path.join(wikiDir, 'INDEX.md');
  if (!fs.existsSync(wikiDir) || !fs.existsSync(rootIndexPath)) {
    return { exists: false };
  }

  const rootText = fs.readFileSync(rootIndexPath, 'utf8');
  const contentDirs = listContentDirs(wikiDir);
  const legacySingleIndex = isLegacySingleIndex(rootText, wikiDir, contentDirs);

  // 解析根 INDEX 中声明的目录行：[[<dir>/INDEX...]]（N 页）
  const rootDirCounts = new Map();
  const rootDirLineRe = /\[\[([^[\]|/]+)\/INDEX(?:\|[^[\]]*)?\]\][^\r\n]*?[（(]\s*(\d+)\s*页\s*[)）]/g;
  for (const m of rootText.matchAll(rootDirLineRe)) {
    rootDirCounts.set(m[1].trim(), Number(m[2]));
  }
  const rootMentionedDirs = new Set();
  for (const m of rootText.matchAll(/\[\[([^[\]|/]+)\/INDEX(?:\|[^[\]]*)?\]\]/g)) {
    rootMentionedDirs.add(m[1].trim());
  }

  const dirReports = [];
  let hasIssues = legacySingleIndex;

  for (const dirName of contentDirs) {
    const absDir = path.join(wikiDir, dirName);
    const pages = listContentPagesInDir(absDir);
    const dirIndexPath = path.join(absDir, 'INDEX.md');
    const hasDirIndex = fs.existsSync(dirIndexPath);

    if (pages.length === 0 && !hasDirIndex) continue;

    const unindexedFiles = [];
    const missingFiles = [];

    if (!legacySingleIndex) {
      if (!hasDirIndex && pages.length > 0) {
        hasIssues = true;
        for (const p of pages) unindexedFiles.push(`wiki/${dirName}/${p.rel}`);
      } else if (hasDirIndex) {
        const idxText = fs.readFileSync(dirIndexPath, 'utf8');
        const targets = parseLinkTargets(idxText);

        // 建双向匹配键
        const pageByKey = new Map();
        for (const p of pages) {
          pageByKey.set(normalizeKey(p.leaf), p);
          pageByKey.set(normalizeKey(p.canonical), p);
          pageByKey.set(normalizeKey(`${dirName}/${p.canonical}`), p);
        }

        const matchedRels = new Set();
        for (const t of targets) {
          if (t.endsWith('/INDEX') || t === 'INDEX') continue;
          const hit = pageByKey.get(normalizeKey(t)) || pageByKey.get(normalizeKey(path.posix.basename(t)));
          if (hit) matchedRels.add(hit.rel);
          else missingFiles.push(t);
        }

        for (const p of pages) {
          if (!matchedRels.has(p.rel)) unindexedFiles.push(`wiki/${dirName}/${p.rel}`);
        }
      }
    }

    const declaredCount = rootDirCounts.has(dirName) ? rootDirCounts.get(dirName) : null;
    const missingInRoot = !legacySingleIndex && pages.length > 0 && !rootMentionedDirs.has(dirName);
    const countDrift =
      !legacySingleIndex && declaredCount !== null && declaredCount !== pages.length;

    if (unindexedFiles.length > 0 || missingFiles.length > 0 || missingInRoot || countDrift) {
      hasIssues = true;
    }

    dirReports.push({
      dir: dirName,
      actualCount: pages.length,
      declaredCount,
      hasDirIndex,
      missingInRoot,
      countDrift,
      unindexedFiles,
      missingFiles,
    });
  }

  return {
    exists: true,
    legacySingleIndex,
    ok: !hasIssues,
    dirs: dirReports,
  };
}

function recountRootIndex(vault) {
  const wikiDir = path.join(vault, 'wiki');
  const rootIndexPath = path.join(wikiDir, 'INDEX.md');
  if (!fs.existsSync(rootIndexPath)) {
    process.stderr.write(`未找到根索引: ${rootIndexPath}\n`);
    process.exit(2);
  }

  const contentDirs = listContentDirs(wikiDir);
  const counts = new Map();
  for (const d of contentDirs) {
    counts.set(d, listContentPagesInDir(path.join(wikiDir, d)).length);
  }

  let text = fs.readFileSync(rootIndexPath, 'utf8');
  const seenDirs = new Set();

  // 原地替换已有目录行的（N 页）
  text = text.replace(
    /(\[\[([^[\]|/]+)\/INDEX(?:\|[^[\]]*)?\]\][^\r\n]*?[（(])\s*\d+\s*页(\s*[)）])/g,
    (full, pre, dirName, post) => {
      const d = dirName.trim();
      seenDirs.add(d);
      if (!counts.has(d)) return full;
      return `${pre}${counts.get(d)} 页${post}`;
    },
  );
  for (const m of text.matchAll(/\[\[([^[\]|/]+)\/INDEX(?:\|[^[\]]*)?\]\]/g)) {
    seenDirs.add(m[1].trim());
  }

  // 对有页面但尚未出现在根 INDEX 的目录，追加到末尾
  const missingLines = [];
  for (const [d, n] of counts.entries()) {
    if (n > 0 && !seenDirs.has(d)) {
      const label = DIR_LABELS[d] || d;
      missingLines.push(`- [[${d}/INDEX|${label}]]（${n} 页）`);
    }
  }
  if (missingLines.length > 0) {
    if (!/##\s+目录/.test(text)) {
      text = `${text.trimEnd()}\n\n## 目录\n${missingLines.join('\n')}\n`;
    } else {
      text = `${text.trimEnd()}\n${missingLines.join('\n')}\n`;
    }
  }

  fs.writeFileSync(rootIndexPath, text, 'utf8');
  const summary = [...counts.entries()]
    .filter(([, n]) => n > 0)
    .map(([d, n]) => `${d}=${n}`)
    .join(', ');
  process.stdout.write(`已同步根 wiki/INDEX.md 页数（${summary || '0 页'}）\n`);
}

function migrateLegacyIndex(vault) {
  const wikiDir = path.join(vault, 'wiki');
  const rootIndexPath = path.join(wikiDir, 'INDEX.md');
  if (!fs.existsSync(rootIndexPath)) {
    process.stderr.write(`未找到根索引: ${rootIndexPath}\n`);
    process.exit(2);
  }

  const rootText = fs.readFileSync(rootIndexPath, 'utf8');
  const contentDirs = listContentDirs(wikiDir);
  if (!isLegacySingleIndex(rootText, wikiDir, contentDirs)) {
    process.stdout.write('已是分层索引布局，无需迁移。\n');
    return;
  }

  // 从旧根 INDEX 提取已有条目摘要：- [[页面名]] — 摘要
  const oldSummaries = new Map();
  const bulletRe = /^-\s*\[\[([^[\]|#]+)(?:\|[^[\]]+)?\]\]\s*(?:[—–\-:：]\s*(.+))?$/gm;
  for (const m of rootText.matchAll(bulletRe)) {
    const key = normalizeKey(path.posix.basename(m[1].trim().replace(/\.md$/i, '')));
    if (m[2]?.trim()) oldSummaries.set(key, m[2].trim());
  }

  // 保留根级概述页（位于 wiki/*.md，非 INDEX/log/hot）
  const rootOverviews = fs
    .readdirSync(wikiDir, { withFileTypes: true })
    .filter(
      (e) =>
        e.isFile() &&
        e.name.endsWith('.md') &&
        !['INDEX.md', 'log.md', 'hot.md'].includes(e.name),
    )
    .map((e) => {
      const base = e.name.replace(/\.md$/i, '');
      const sum =
        oldSummaries.get(normalizeKey(base)) || extractSummary(path.join(wikiDir, e.name));
      return `- [[${base}]] — ${sum}`;
    });

  const dirSummaryLines = [];
  let totalPages = 0;

  for (const dirName of contentDirs) {
    const absDir = path.join(wikiDir, dirName);
    const pages = listContentPagesInDir(absDir);
    if (pages.length === 0) continue;
    totalPages += pages.length;

    const label = DIR_LABELS[dirName] || dirName;
    const entries = pages
      .sort((a, b) => a.leaf.localeCompare(b.leaf, 'zh'))
      .map((p) => {
        const sum =
          oldSummaries.get(normalizeKey(p.leaf)) ||
          oldSummaries.get(normalizeKey(p.canonical)) ||
          extractSummary(p.absPath);
        return `- [[${p.leaf}]] — ${sum}`;
      });

    fs.writeFileSync(
      path.join(absDir, 'INDEX.md'),
      `# ${label}索引\n\n${entries.join('\n')}\n`,
      'utf8',
    );

    const samples = pages
      .slice(0, 3)
      .map((p) => p.leaf)
      .join('、');
    dirSummaryLines.push(`- [[${dirName}/INDEX|${label}]]（${pages.length} 页）— 代表条目：${samples}`);
  }

  const newRoot = [
    '# Wiki 索引',
    '',
    `> 分层索引（共 ${totalPages + rootOverviews.length} 页）`,
    '',
    ...(rootOverviews.length > 0 ? ['## 概述', ...rootOverviews, ''] : []),
    '## 目录',
    ...dirSummaryLines,
    '',
  ].join('\n');

  fs.writeFileSync(rootIndexPath, newRoot, 'utf8');
  process.stdout.write(`已完成分层索引迁移：生成 ${dirSummaryLines.length} 个目录 INDEX.md，共 ${totalPages} 页。\n`);
}

function main() {
  const opts = parseCli(process.argv.slice(2));
  const vault = path.resolve(opts.vault || '.');

  if (opts.cmd === 'recount') {
    recountRootIndex(vault);
    return;
  }
  if (opts.cmd === 'migrate') {
    migrateLegacyIndex(vault);
    return;
  }
  if (opts.cmd === 'check') {
    const report = auditWiki(vault);
    if (!report.exists) {
      process.stderr.write(`未找到 wiki/INDEX.md（vault: ${vault}）\n`);
      process.exit(2);
    }
    if (opts.json) {
      fs.writeFileSync(path.resolve(opts.json), JSON.stringify(report, null, 2), 'utf8');
    }
    if (report.legacySingleIndex) {
      process.stdout.write('检测到旧单索引布局（根 INDEX 逐页罗列、无目录 INDEX.md），可运行 migrate 自动升级。\n');
    }
    for (const d of report.dirs) {
      if (d.missingInRoot) {
        process.stdout.write(`[${d.dir}] 未列入根 wiki/INDEX.md（实际 ${d.actualCount} 页）\n`);
      }
      if (d.countDrift) {
        process.stdout.write(`[${d.dir}] 根 INDEX 页数偏差：声明 ${d.declaredCount} 页，实际 ${d.actualCount} 页\n`);
      }
      for (const f of d.unindexedFiles) {
        process.stdout.write(`[${d.dir}] 未列入目录 INDEX.md: ${f}\n`);
      }
      for (const m of d.missingFiles) {
        process.stdout.write(`[${d.dir}] 目录 INDEX.md 指向不存在的页面: [[${m}]]\n`);
      }
    }
    if (report.ok) {
      process.stdout.write('分层 INDEX.md 对账通过（0 偏差）。\n');
      process.exit(0);
    }
    process.exit(1);
  }

  usage();
  process.exit(2);
}

main();
