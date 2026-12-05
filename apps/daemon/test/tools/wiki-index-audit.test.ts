import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));

function resolveScript(name: string): string {
  const candidates = [
    path.join(here, '..', '..', '..', 'src', 'tools', 'skills', 'wiki-build', 'scripts', name),
    path.join(here, '..', '..', 'src', 'tools', 'skills', 'wiki-build', 'scripts', name),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  throw new Error(`script not found: ${name}`);
}

const INDEX_AUDIT = resolveScript('index-audit.mjs');

function runIndexAudit(args: string[]) {
  return spawnSync(process.execPath, [INDEX_AUDIT, ...args], { encoding: 'utf8' });
}

describe('wiki-build index-audit.mjs (cross-platform tiered INDEX gate)', () => {
  let vault: string;

  beforeEach(() => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-index-audit-'));
  });

  afterEach(() => {
    fs.rmSync(vault, { recursive: true, force: true });
  });

  const writeRel = (rel: string, content: string) => {
    const abs = path.join(vault, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  };

  it('check: passes (exit 0) on a consistent tiered wiki', () => {
    writeRel(
      'wiki/INDEX.md',
      [
        '# Wiki 索引',
        '',
        '## 目录',
        '- [[entities/INDEX|实体]]（2 页）— 李白、杜甫',
        '- [[concepts/INDEX|概念]]（1 页）— 浪漫主义',
        '',
      ].join('\n'),
    );
    writeRel('wiki/entities/INDEX.md', '# 实体索引\n\n- [[李白]] — 诗仙\n- [[杜甫]] — 诗圣\n');
    writeRel('wiki/entities/李白.md', '---\ntitle: 李白\n---\n诗仙李白。\n');
    writeRel('wiki/entities/杜甫.md', '---\ntitle: 杜甫\n---\n诗圣杜甫。\n');
    writeRel('wiki/concepts/INDEX.md', '# 概念索引\n\n- [[浪漫主义]] — 诗风\n');
    writeRel('wiki/concepts/浪漫主义.md', '---\ntitle: 浪漫主义\n---\n唐诗风格。\n');

    const r = runIndexAudit(['check', '--vault', vault]);
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stdout} ${r.stderr}`);
    assert.match(r.stdout, /对账通过/);
  });

  it('check & recount: detects unindexed file, ghost entry, and count drift, then fixes count via recount', () => {
    writeRel(
      'wiki/INDEX.md',
      ['# Wiki 索引', '', '## 目录', '- [[entities/INDEX|实体]]（99 页）— 偏差计数', ''].join('\n'),
    );
    writeRel('wiki/entities/INDEX.md', '# 实体索引\n\n- [[李白]] — 诗仙\n- [[幽灵页]] — 不存在\n');
    writeRel('wiki/entities/李白.md', '诗仙。\n');
    writeRel('wiki/entities/王维.md', '诗佛。\n'); // 未列入目录 INDEX

    const jsonPath = path.join(vault, 'report.json');
    const bad = runIndexAudit(['check', '--vault', vault, '--json', jsonPath]);
    assert.equal(bad.status, 1);
    const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as {
      ok: boolean;
      dirs: Array<{
        dir: string;
        countDrift: boolean;
        unindexedFiles: string[];
        missingFiles: string[];
      }>;
    };
    assert.equal(report.ok, false);
    const ent = report.dirs.find((d) => d.dir === 'entities')!;
    assert.equal(ent.countDrift, true);
    assert.deepEqual(ent.unindexedFiles, ['wiki/entities/王维.md']);
    assert.deepEqual(ent.missingFiles, ['幽灵页']);

    // 修复目录 INDEX 后跑 recount，自动把根 INDEX 99 页修正为 2 页
    writeRel('wiki/entities/INDEX.md', '# 实体索引\n\n- [[李白]] — 诗仙\n- [[王维]] — 诗佛\n');
    const rec = runIndexAudit(['recount', '--vault', vault]);
    assert.equal(rec.status, 0);
    const updatedRoot = fs.readFileSync(path.join(vault, 'wiki/INDEX.md'), 'utf8');
    assert.match(updatedRoot, /（2 页）/);

    const clean = runIndexAudit(['check', '--vault', vault]);
    assert.equal(clean.status, 0);
  });

  it('migrate: idempotently upgrades legacy single-index wiki into tiered layout', () => {
    writeRel(
      'wiki/INDEX.md',
      [
        '# Wiki 索引',
        '',
        '- [[总览]] — 全库入口总览',
        '- [[李白]] — 唐代浪漫主义诗人',
        '- [[律诗]] — 近体诗格律体裁',
        '',
      ].join('\n'),
    );
    writeRel('wiki/总览.md', '全库概述正文。\n');
    writeRel('wiki/entities/李白.md', '李白正文。\n');
    writeRel('wiki/concepts/律诗.md', '律诗正文。\n');

    // 迁移前 check 识别出 legacySingleIndex 并返回 1
    const beforeCheck = runIndexAudit(['check', '--vault', vault]);
    assert.equal(beforeCheck.status, 1);
    assert.match(beforeCheck.stdout, /旧单索引布局/);

    // 执行迁移
    const mig = runIndexAudit(['migrate', '--vault', vault]);
    assert.equal(mig.status, 0);
    assert.ok(fs.existsSync(path.join(vault, 'wiki/entities/INDEX.md')));
    assert.ok(fs.existsSync(path.join(vault, 'wiki/concepts/INDEX.md')));
    assert.match(
      fs.readFileSync(path.join(vault, 'wiki/entities/INDEX.md'), 'utf8'),
      /\[\[李白\]\] — 唐代浪漫主义诗人/,
    );
    const newRoot = fs.readFileSync(path.join(vault, 'wiki/INDEX.md'), 'utf8');
    assert.match(newRoot, /## 概述[\s\S]*\[\[总览\]\]/);
    assert.match(newRoot, /\[\[entities\/INDEX\|实体\]\]（1 页）/);
    assert.match(newRoot, /\[\[concepts\/INDEX\|概念\]\]（1 页）/);

    // 迁移后 check 零偏差通过，且二次运行 migrate 幂等跳过
    assert.equal(runIndexAudit(['check', '--vault', vault]).status, 0);
    const mig2 = runIndexAudit(['migrate', '--vault', vault]);
    assert.equal(mig2.status, 0);
    assert.match(mig2.stdout, /已是分层索引布局/);
  });
});
