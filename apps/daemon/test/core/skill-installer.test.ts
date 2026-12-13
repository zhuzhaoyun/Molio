import { describe, it, before, beforeEach, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { resolveSkillsSourceDir } from '../../src/core/skill-installer.js';
import { installAll } from '../helpers/install-all.js';

describe('skill-installer migration', () => {
  let tmpVault: string;
  let skillsDir: string;

  before(() => {
    // Create a temporary vault directory
    tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-vault-test-'));
    skillsDir = path.join(tmpVault, '.claude', 'skills');
  });

  beforeEach(() => {
    // Clean skills directory before each test
    if (fs.existsSync(skillsDir)) {
      fs.rmSync(skillsDir, { recursive: true, force: true });
    }
    fs.mkdirSync(skillsDir, { recursive: true });
  });

  after(() => {
    // Cleanup
    if (tmpVault && fs.existsSync(tmpVault)) {
      fs.rmSync(tmpVault, { recursive: true, force: true });
    }
  });

  it('keeps Office skills provided by the user or host in both discovery roots', () => {
    for (const home of ['.claude', '.agents']) {
      for (const name of ['docx', 'pdf', 'pptx', 'xlsx']) {
        const dir = path.join(tmpVault, home, 'skills', name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'SKILL.md'), 'My Office skill');
      }
    }
    installAll(tmpVault);
    for (const home of ['.claude', '.agents']) {
      for (const name of ['docx', 'pdf', 'pptx', 'xlsx']) {
        assert.equal(fs.readFileSync(path.join(tmpVault, home, 'skills', name, 'SKILL.md'), 'utf8'), 'My Office skill');
      }
      for (const name of ['docling', 'molio-doc', 'molio-doctor']) {
        assert.ok(fs.existsSync(path.join(tmpVault, home, 'skills', name, 'SKILL.md')));
      }
    }
  });

  it('keeps the vault prompt short and leaves root AGENTS.md alone', () => {
    const agents = path.join(tmpVault, 'AGENTS.md');
    fs.writeFileSync(agents, 'Local project notes');
    installAll(tmpVault);
    assert.equal(fs.readFileSync(agents, 'utf8'), 'Local project notes');
    const md = fs.readFileSync(path.join(tmpVault, '.claude', 'CLAUDE.md'), 'utf8');
    assert.ok(md.length < 650, `unexpected prompt length: ${md.length}`);
    assert.match(md, /molio-doc\b/);
    assert.match(md, /molio-doctor/);
    assert.doesNotMatch(md, /docling|env-self-heal|web-fetch-preference|skip-permissions/);
  });

  it('retired remotion rule: never injected, and any legacy block is removed', () => {
    // remotion is no longer a bundled skill (video creation moved to the skill
    // hub's am-will/remotion), so its gateSlug is never in the effective set
    // and ensureMolioRules must REMOVE the block instead of injecting it. The
    // molioRules entry survives precisely so legacy vaults get cleaned up.
    const claudeDir = path.join(tmpVault, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const claudeMd = path.join(claudeDir, 'CLAUDE.md');
    // Simulate a vault that got the (wrapped) rule before the retirement,
    // with user content AFTER the block that must survive the removal.
    fs.writeFileSync(claudeMd, [
      '# My Vault Rules',
      '',
      '<!-- molio:remotion-preference -->',
      '## Video Creation — Always Use `remotion`',
      '',
      'When the user wants to make/create a video (介绍视频/宣传视频/产品视频/动画/motion graphic/intro/trailer/explainer),',
      '**use the `remotion` skill** — do NOT reach for `moviepy`, `manim`, or Python video libraries.',
      'This applies even when the source is wiki notes, articles, or scripts rather than code.',
      '<!-- /molio:remotion-preference -->',
      '',
      'User notes written after the block.',
    ].join('\n'), 'utf-8');

    installAll(tmpVault);

    const content = fs.readFileSync(claudeMd, 'utf-8');
    assert.ok(
      !content.includes('<!-- molio:remotion-preference -->'),
      'legacy remotion block must be removed by sentinel on reconcile',
    );
    assert.ok(
      !content.includes('Video Creation — Always Use'),
      'legacy remotion block body must not linger',
    );
    assert.ok(content.includes('molio-doc'), 'product help remains available');
    assert.ok(content.includes('My Vault Rules'), 'user content before the block must be preserved');
    assert.ok(
      content.includes('User notes written after the block.'),
      'user content after the removed block must be preserved',
    );
  });

  it('should inject wiki-query-preference rule into .claude/CLAUDE.md', () => {
    installAll(tmpVault);

    const content = fs.readFileSync(
      path.join(tmpVault, '.claude', 'CLAUDE.md'),
      'utf-8',
    );
    // Regression guard for the "知识库问答不读 wiki" bug: the old QUERY frame
    // rode --append-system-prompt-file, which the CLI silently dropped, so the
    // model answered vault questions from training memory. The retrieval
    // instruction now lives in this always-on CLAUDE.md rule (loaded natively),
    // which must reach the model and force retrieve-before-answer.
    assert.ok(
      content.includes('<!-- molio:wiki-query-preference -->'),
      'should carry the wiki-query sentinel',
    );
    assert.ok(
      content.includes('wiki-query'),
      'should route content questions to the wiki-query skill',
    );
    assert.ok(
      content.includes('wiki/INDEX.md'),
      'should instruct reading the wiki index before answering',
    );
    assert.ok(
      content.includes('而不是凭训练记忆'),
      'should forbid working from training memory for vault topics',
    );
    // Regression guard for a real failure: the rule used to be framed as
    // Q&A-only and listed "writing" among the exemptions, so an article about
    // the vault's own subject was written without consulting the wiki. The
    // trigger must be form-agnostic — the subject decides, not the task type.
    assert.ok(
      content.includes('无论形式'),
      'should require retrieval for any task form (not just Q&A)',
    );
    // Regression guard for the a-priori-gate failure: the model cannot know
    // from memory whether the vault covers a topic, so the cheap index read
    // must BE the relevance check, not something gated behind a guess.
    assert.ok(
      content.includes('本身就是判断方式'),
      'should make the index read the relevance check itself',
    );
    // Regression guard for the opposite failure mode: the rule must NOT
    // role-lock tasks unrelated to the vault (weather, chit-chat, pure
    // mechanics, …) into wiki retrieval.
    assert.ok(
      content.includes('明显无关'),
      'should exempt clearly-unrelated tasks from wiki retrieval',
    );
    // 库名片（2026-10-26 设计 §4A/P1）：规则开头点名库主题（vault 目录名）——
    // 没有它，模型只能靠翻库来回答「这问题跟这个库相关吗」。
    assert.ok(
      content.includes(`本库主题：${path.basename(tmpVault)}`),
      'topic card must carry this vault\'s directory name',
    );
    // 拿不准时的判定成本封顶：只读一次根 INDEX，不升级成全库 grep（§4A）。
    assert.ok(
      content.includes('不要为此全库 grep'),
      'ambiguity check should cap at one root-INDEX read',
    );
    // 答案形状（§4B/P2）：先答内容，不叙述检索过程，不给无关问题挂检索失败报告。
    assert.ok(
      content.includes('不要以「我检索了…」开场'),
      'should forbid retrieval-narration preambles',
    );
    assert.ok(
      content.includes('不要宣告「与库无关」「本库没有收录」'),
      'should forbid judgment-announcement preambles (2026-10-26 真机：追问轮以「这个问题与数学知识库明显无关，我直接回答」开场)',
    );
  });

  it('wiki-query rule is generated per vault — each vault gets its own topic card', () => {
    // molioRules 的 wiki-query block 按 vault 生成（库名片嵌 vault 目录名），
    // 两个不同目录名的库注入的规则块必须各自携带自己的库名，不得串库。
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-rule-topic-'));
    try {
      for (const name of ['高中数学', '法考刑法']) {
        const other = name === '高中数学' ? '法考刑法' : '高中数学';
        const vaultPath = path.join(outer, name);
        fs.mkdirSync(vaultPath, { recursive: true });
        installAll(vaultPath);
        const content = fs.readFileSync(
          path.join(vaultPath, '.claude', 'CLAUDE.md'),
          'utf-8',
        );
        assert.ok(
          content.includes(`本库主题：${name}`),
          `${name} 的库必须拿到自己的库名片`,
        );
        assert.ok(
          !content.includes(`本库主题：${other}`),
          '不得把别的库的库名片注进来',
        );
      }
    } finally {
      fs.rmSync(outer, { recursive: true, force: true });
    }
  });

  it('should not overwrite existing user content in .claude/CLAUDE.md', () => {
    // Pre-create .claude/CLAUDE.md with user content
    const claudeDir = path.join(tmpVault, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const userContent = '# My Vault Rules\n\nThis is my personal vault.\n';
    fs.writeFileSync(path.join(claudeDir, 'CLAUDE.md'), userContent);

    installAll(tmpVault);

    const content = fs.readFileSync(path.join(claudeDir, 'CLAUDE.md'), 'utf-8');
    // User content must be preserved
    assert.ok(content.includes('My Vault Rules'), 'User content should be preserved');
    assert.ok(content.includes('personal vault'), 'User content should be preserved');
    assert.ok(content.includes('molio-doc'), 'help rule should be appended');
  });

  it('should be idempotent — running twice does not duplicate the rule', () => {
    installAll(tmpVault);
    const afterFirst = fs.readFileSync(
      path.join(tmpVault, '.claude', 'CLAUDE.md'),
      'utf-8',
    );

    installAll(tmpVault);
    const afterSecond = fs.readFileSync(
      path.join(tmpVault, '.claude', 'CLAUDE.md'),
      'utf-8',
    );

    assert.strictEqual(afterFirst, afterSecond, 'Second run should not change CLAUDE.md');
  });

  it('removes retired wrapped rules and only the known prefix of an unwrapped legacy rule', () => {
    const md = path.join(tmpVault, '.claude', 'CLAUDE.md');
    fs.writeFileSync(md, [
      'Keep before.',
      '<!-- molio:env-self-heal -->', 'OLD VERBOSE VERSION', '<!-- /molio:env-self-heal -->',
      'Keep between.',
      '<!-- molio:web-fetch-preference -->', 'Prefer curl', '<!-- /molio:web-fetch-preference -->',
      '<!-- molio:docling-preference -->',
      '## Document & Video Processing — Always Use `docling`',
      '',
      '**Always use the `docling` skill** for documents (PDF, Office, images) and videos (MP4, MOV, etc.).',
      'If docling encounters errors, retry with different parameters before falling back to other tools.',
      'Keep after.',
    ].join('\r\n'));
    installAll(tmpVault);
    const updated = fs.readFileSync(md, 'utf8');
    assert.doesNotMatch(updated, /docling|OLD VERBOSE|Prefer curl|env-self-heal|web-fetch-preference/);
    assert.match(updated, /Keep before\.[\s\S]*Keep between\.[\s\S]*Keep after\./);
    installAll(tmpVault);
    assert.equal(fs.readFileSync(md, 'utf8'), updated);
  });

  it('should update a version-less dest when the source gains a version', () => {
    // Reproduces the wiki-large-source-file bug: a skill whose SKILL.md had no
    // `version:` field was shipped to existing vaults, then later gained both
    // new content AND a `version:` field. The old version-compare returned
    // false whenever either side lacked a version, so the new content never
    // reached existing vaults — only new ones. Content-hash mirroring
    // (dirsync.mirrorDirIfChanged) fixes this structurally: any content drift
    // breaks the hash match and rebuilds the dest.
    // Read the expected version/content from the bundled source itself (like
    // the docling test below) instead of hardcoding them: the wiki-* five
    // skills bump in lockstep, and a hardcoded `1.x` regex broke CI when the
    // set moved to 2.0.0.
    const sourceMd = fs.readFileSync(
      path.join(resolveSkillsSourceDir(), 'wiki-build', 'SKILL.md'),
      'utf-8',
    );
    const sourceVersion = sourceMd.match(/^version:\s*(.+)$/m)?.[1]?.trim() ?? '';
    assert.ok(sourceVersion, 'bundled wiki-build SKILL.md should declare a version');

    const wikiBuildDir = path.join(skillsDir, 'wiki-build');
    fs.mkdirSync(wikiBuildDir, { recursive: true });
    // Simulate an old version-less install (pre-1.1.0, no `version:` line).
    fs.writeFileSync(
      path.join(wikiBuildDir, 'SKILL.md'),
      ['# ---', 'name: wiki-build', 'description: old.', '---', '', '# old body'].join('\n'),
    );

    installAll(tmpVault);

    const installed = fs.readFileSync(path.join(wikiBuildDir, 'SKILL.md'), 'utf-8');
    // Must now carry the source's version line (proves the versioned source
    // was copied in). The expected version was read dynamically from the
    // bundled source above so this test survives skill version bumps — the
    // wiki-* five-piece moves versions together, and the old hardcoded `1.x`
    // regex broke when it hit 2.0.0.
    const escapedVersion = sourceVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(installed, new RegExp(`^version:\\s*${escapedVersion}$`, 'm'), 'version-less dest should be updated to versioned source');
    // And content-hash mirroring means the dest is a byte-for-byte copy of the
    // current source — not the stale version-less body.
    assert.strictEqual(
      installed,
      sourceMd,
      'dest should mirror the current source content exactly',
    );
  });

  it('should update skill when version differs, skip when same', () => {
    // First install
    installAll(tmpVault);
    const doclingMd = path.join(skillsDir, 'docling', 'SKILL.md');
    const currentContent = fs.readFileSync(doclingMd, 'utf-8');

    // Read the current version dynamically so this test doesn't break when
    // the skill's version is bumped.
    const versionMatch = currentContent.match(/^version:\s*(.+)$/m);
    const currentVersion = versionMatch?.[1]?.trim() ?? '';
    assert.ok(currentVersion, 'SKILL.md should declare a version');

    // Simulate an older version in the vault
    const oldContent = currentContent.replace(`version: ${currentVersion}`, 'version: 0.9.0');
    fs.writeFileSync(doclingMd, oldContent, 'utf-8');
    assert.ok(
      fs.readFileSync(doclingMd, 'utf-8').includes('version: 0.9.0'),
      'old version should be written',
    );

    // Second pass: version differs, should update
    installAll(tmpVault);
    assert.ok(
      fs.readFileSync(doclingMd, 'utf-8').includes(`version: ${currentVersion}`),
      'skill should be updated to current version',
    );

    // Third pass: version is same, should not rewrite (no error either)
    installAll(tmpVault);
    assert.ok(
      fs.readFileSync(doclingMd, 'utf-8').includes(`version: ${currentVersion}`),
      'skill should remain at current version',
    );
  });
});

// Merged from test/tools/skill-installer.test.ts — whole-dir install semantics
// of reconcileBundledSync (multi-file bundled skills + source-dir resolution).
describe('reconcileBundledSync (whole-dir install)', () => {
  it('installs wechat-article-extractor skill to vault .claude/skills/', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-skill-test-'));
    try {
      installAll(tmpDir);

      const skillDir = path.join(tmpDir, '.claude', 'skills', 'wechat-article-extractor');
      assert.ok(fs.existsSync(skillDir), 'skill directory should exist');

      const files = fs.readdirSync(skillDir);
      assert.ok(files.includes('SKILL.md'), 'should contain SKILL.md');
      assert.ok(files.includes('extract.js'), 'should contain extract.js');
      assert.ok(files.includes('package.json'), 'should contain package.json');

      const libDir = path.join(skillDir, 'lib');
      assert.ok(fs.existsSync(libDir), 'lib directory should exist');
      const libFiles = fs.readdirSync(libDir);
      assert.ok(libFiles.includes('errors.js'), 'should contain lib/errors.js');
      assert.ok(libFiles.includes('fetch.js'), 'should contain lib/fetch.js');
      assert.ok(libFiles.includes('parser.js'), 'should contain lib/parser.js');
      assert.ok(libFiles.includes('converter.js'), 'should contain lib/converter.js');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('is idempotent — second call does not overwrite', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-skill-test-'));
    try {
      installAll(tmpDir);
      const skillMd = path.join(tmpDir, '.claude', 'skills', 'wechat-article-extractor', 'SKILL.md');
      const stat1 = fs.statSync(skillMd);

      installAll(tmpDir);
      const stat2 = fs.statSync(skillMd);

      assert.equal(stat1.mtimeMs, stat2.mtimeMs, 'file should not be overwritten');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Regression: src/core/skills/ is ALSO a source module (the user skill library)
  // that compiles to dist/src/core/skills/. The resolver must not mistake that
  // module dir for the packaged built-in skills dir — it has to land on a dir
  // that actually contains the shipped skills (wechat-article-extractor/SKILL.md).
  it('resolves the real built-in skills dir, not a same-named module dir', () => {
    const dir = resolveSkillsSourceDir();
    assert.ok(
      fs.existsSync(path.join(dir, 'wechat-article-extractor', 'SKILL.md')),
      `resolved source dir should contain the built-in skills, got: ${dir}`,
    );
  });
});
