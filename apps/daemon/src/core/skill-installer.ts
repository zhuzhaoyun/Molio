/**
 * Install built-in Molio skills into a vault's .claude/skills/ directory.
 * Called during vault creation / import so that runtime CLIs (Claude Code, etc.)
 * automatically discover the skills on startup.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { ThrottledWarn } from './throttled-warn.js';
import { hashDir, isAlreadySynced, mirrorDirIfChanged } from './skills/dirsync.js';
import { materializeComposedSource } from './skills/compose.js';
import { getMirrorHash, guardedMirror, setMirrorHash } from './skills/mirror-state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The "skills source not found" warnings can fire once per skill for every
// vault on each sync when the packaged skills dir is missing/broken — bounded
// per run but multiplied by (skills × vaults). Throttle per source path so a
// broken install surfaces once, not once-per-skill-per-vault (see
// throttled-warn.ts). Genuine per-skill install failures stay on console.error.
const skillWarn = new ThrottledWarn();

/** Reset the skills throttle — test hook so cases start from a clean slate. */
export function resetSkillWarnState(): void {
  skillWarn.reset();
}

/** Desktop bundles. The DSH plugin ships only HARNESS_SKILLS. */
export const BUILTIN_SKILLS = [
  'molio-doc',
  'molio-doctor',
  'wechat-article-extractor',
  'docling',
  'wiki-build',
  'wiki-ingest',
  'wiki-lint',
  'wiki-save',
  'wiki-query',
  'quiz-generate',
  'quiz-repractice',
  'tutor',
  'rule-sandbox',
];

/**
 * Bundled skills that Molio no longer ships but that may still exist in
 * vaults synced by older versions. They are listed here (in addition to being
 * deleted from the `skills` table on startup — see builtin.ts) so
 * reconcileVault can include them in the MANAGED set passed to
 * reconcileBundledSync: step 2 then removes the stale `<vault>/.claude/skills/<slug>/`
 * copy — but only with the usual byte-for-byte ownership proof, which is why
 * the shipped source directory (`tools/skills/<slug>/`) is deliberately KEPT
 * in the app resources even though nothing installs from it anymore.
 */
export const RETIRED_BUNDLED_SKILLS = [
  // Video creation moved to the skill hub's `am-will/remotion` (installed as a
  // normal library skill on demand). The bundled Molio-customized variant (CN
  // browser preflight, trigger-word rule) is no longer maintained in-app, and
  // its npm-dependency preload was removed along with it — first use installs
  // deps on the spot (the hub skill's own preflight covers that).
  'remotion',
];

/**
 * True if `dir` actually holds the shipped built-in skills (rather than being
 * some unrelated directory that happens to be named "skills"). We probe for a
 * known built-in skill's SKILL.md as the marker.
 *
 * This guard matters because `src/core/skills/` is ALSO a source-code module
 * (the user skill library) that compiles to `dist/src/core/skills/`. A bare
 * existence check on a "skills" directory would mistake that module dir for the
 * packaged built-in skills dir and silently install nothing.
 */
function isBuiltinSkillsDir(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'wechat-article-extractor', 'SKILL.md'));
}

/**
 * Resolve the source directory for built-in skills.
 * In dev (tsx): __dirname = src/core/ → ../tools/skills/ exists
 * In prod (tsc): __dirname = dist/src/core/ → need to go to project root then src/tools/skills/
 * In packaged Electron: daemon.mjs runs from resources/daemon/, skills at resources/daemon/skills/
 */
export function resolveSkillsSourceDir(): string {
  // Dev mode: __dirname is src/core/, skills are at src/tools/skills/
  const devCandidate = path.join(__dirname, '..', 'tools', 'skills');
  if (isBuiltinSkillsDir(devCandidate)) return devCandidate;

  // Packaged Electron: daemon.mjs is at resources/daemon/daemon.mjs
  // but __dirname resolves to resources/daemon/ (the script's directory).
  // Skills are copied to resources/daemon/skills/ by prepare-resources.mjs.
  const packagedCandidate = path.join(__dirname, 'skills');
  if (isBuiltinSkillsDir(packagedCandidate)) return packagedCandidate;

  // Prod mode (tsc): __dirname is dist/src/core/, skills source is at ../../src/tools/skills/
  // (go up from dist/src/core → dist/src → dist → project root → src/tools/skills)
  const prodCandidate = path.join(__dirname, '..', '..', '..', 'src', 'tools', 'skills');
  if (isBuiltinSkillsDir(prodCandidate)) return prodCandidate;

  return devCandidate;
}

// The original text is used ONLY to recognize pre-BEGIN/END installations.
// A legacy marker alone cannot tell us where the user's own instructions start.
const DOCLING_RULE_SENTINEL = '<!-- molio:docling-preference -->';

const DOCLING_RULE_BLOCK = [
  DOCLING_RULE_SENTINEL,
  '## Document & Video Processing — Always Use `docling`',
  '',
  '**Always use the `docling` skill** for documents (PDF, Office, images) and videos (MP4, MOV, etc.).',
  'If docling encounters errors, retry with different parameters before falling back to other tools.',
].join('\n');

const ENV_SELF_HEAL_SENTINEL = '<!-- molio:env-self-heal -->';

const ENV_SELF_HEAL_BLOCK = [
  ENV_SELF_HEAL_SENTINEL,
  '## Environment Self-healing',
  '',
  'When a CLI tool or runtime required by a skill is missing (`node`, `python`, `pip`, `docling`,',
  '`pandoc`, etc.), **install it automatically before asking the user to do anything manually**.',
  'Molio runs with `--dangerously-skip-permissions`, so install commands are allowed.',
  '',
  'Never tell the user "X is not available, please do it manually" without first attempting to',
  'install it. Bailing out to a manual workaround is the last resort, not the first response.',
  'Only if installation genuinely fails, tell the user what you tried and suggest a fallback.',
  '',
  '**Always use domestic mirrors** when installing packages (pip, npm, conda, go, cargo, etc.).',
  'Most users are in China — default international sources are slow or unreachable.',
  '',
  '## Long-running Task Feedback',
  '',
  'If any task (installation, download, processing, conversion, etc.) is expected to take more',
  'than 5 minutes, proactively inform the user that the task is still in progress so they do',
  'not think the system is stuck or unresponsive.',
].join('\n');

const WEB_FETCH_SENTINEL = '<!-- molio:web-fetch-preference -->';

const WEB_FETCH_BLOCK = [
  WEB_FETCH_SENTINEL,
  '## Web Fetching — Prefer curl',
  '',
  'WebFetch runs on overseas servers and often fails on Chinese sites.',
  'Prefer `curl` for web content extraction. Only fall back to WebFetch for international sites.',
].join('\n');

const REMOTION_RULE_SENTINEL = '<!-- molio:remotion-preference -->';

const REMOTION_RULE_BLOCK = [
  REMOTION_RULE_SENTINEL,
  '## Video Creation — Always Use `remotion`',
  '',
  'When the user wants to make/create a video (介绍视频/宣传视频/产品视频/动画/motion graphic/intro/trailer/explainer),',
  '**use the `remotion` skill** — do NOT reach for `moviepy`, `manim`, or Python video libraries.',
  'This applies even when the source is wiki notes, articles, or scripts rather than code.',
].join('\n');

const WIKI_QUERY_RULE_SENTINEL = '<!-- molio:wiki-query-preference -->';

const SANDBOX_SUGGEST_SENTINEL = '<!-- molio:sandbox-suggest -->';

const LEGACY_SANDBOX_BLOCK = [
  SANDBOX_SUGGEST_SENTINEL,
  '## 演示建议（可选招呼，不是任务）',
  '',
  '当一条回答的**核心结论取决于某个明确的数值/条件边界**（警戒线、期限、资格线、安全区间），',
  '且这些依据来自本库材料，而用户**没有**要求演示时：在回答的最后一行追加',
  '`<!-- sandbox-suggest: <这个边界的一句话标题> -->`。前端会把它转成「做成可拖动演示」按钮，',
  '用户点了才真正生成。',
  '',
  '约束（都要满足才加）：',
  '',
  '- 每条回答最多 1 个标记；不确定该不该加就不加',
  '- 边界必须能在库内材料里找到依据，禁止凭训练记忆',
  '- 用户已要求演示/出题，或本条回答并没有真正用到这条边界时，不加',
  '- 只追加标记行，正文不要因此改变；标记必须独占一行',
].join('\n');

const legacyWikiQueryBlock = (vaultName: string): string => [
  WIKI_QUERY_RULE_SENTINEL,
  '## 知识库优先',
  '',
  `本库主题：${vaultName}。本库有一套整理好的 wiki —— Molio 的价值在于基于它工作，而不是凭训练记忆。`,
  '',
  '**任何与本库主题相关、或拿不准是否相关的任务——无论形式（问答、写作、分析、咨询或其他任何形式）——先调用',
  '`wiki-query` skill。** 凭记忆无法知道本库是否覆盖某主题；读 `wiki/hot.md` + 根 `wiki/INDEX.md`',
  '本身就是判断方式，成本不过几十行。拿不准时只读这一次根 `INDEX.md` 就足以判断，不要为此全库 grep。',
  '具体如何往下做（深入目录索引、基于库内材料产出、引用标注），skill 里有完整流程。',
  '',
  `仅当任务与「${vaultName}」主题明显无关时跳过：天气、一般闲聊、纯机械活（代码语法、排版），以及工作区近期`,
  '活动/状态（"总结今天的工作"、"最近改了什么"——用 git log / 文件 mtime）。',
  '',
  '无论检索与否，回答直接给内容本身：不要以「我检索了…」开场，也不要宣告「与库无关」「本库没有收录」——',
  '检索过程不必叙述，出处交给 [[wikilink]] 与来源标注。',
].join('\n');

interface MolioRule {
  sentinel: string;
  legacy?: string;
  skill?: string;
  body?: string;
}

/** Only short, vault-specific routing needs to be in the always-loaded prompt. */
function molioRules(vaultName: string): MolioRule[] {
  return [
    { sentinel: DOCLING_RULE_SENTINEL, legacy: DOCLING_RULE_BLOCK },
    { sentinel: ENV_SELF_HEAL_SENTINEL, legacy: ENV_SELF_HEAL_BLOCK },
    { sentinel: WEB_FETCH_SENTINEL, legacy: WEB_FETCH_BLOCK },
    { sentinel: REMOTION_RULE_SENTINEL, legacy: REMOTION_RULE_BLOCK },
    {
      sentinel: '<!-- molio:product-help -->',
      skill: 'molio-doc',
      body: 'Molio 使用、配置和功能入口问题先用 `molio-doc`。应用故障用 `molio-doctor`。询问用法时只讲步骤，不执行操作。',
    },
    {
      sentinel: WIKI_QUERY_RULE_SENTINEL,
      legacy: legacyWikiQueryBlock(vaultName),
      skill: 'wiki-query',
      body: [
        `本库主题：${vaultName}。相关任务无论形式（含写作、分析），先用 \`wiki-query\`，依据库内材料而不是凭训练记忆作答。`,
        '明显无关时跳过。拿不准时，读一次 `wiki/INDEX.md` 本身就是判断方式，不要为此全库 grep。',
        '直接回答，用 [[双链]] 标注来源。不要以「我检索了…」开场，也不要宣告「与库无关」「本库没有收录」。',
      ].join('\n'),
    },
    {
      sentinel: SANDBOX_SUGGEST_SENTINEL,
      legacy: LEGACY_SANDBOX_BLOCK,
      skill: 'rule-sandbox',
      body: '用户要调参演示、多参数试算、对比同一规则下的多组输入、交互验证勾股定理或拖动几何图形（三角形、圆）时使用 `rule-sandbox`。仅当结论取决于库内有据的明确阈值、多参数计算关系、直线或二次函数的参数变化、三角形的底和高或圆的半径，且用户未要求演示时，可在末行单独加一次 `<!-- sandbox-suggest: 一句话标题 -->`。出题或不确定时省略。',
    },
  ];
}

/**
 * Replace only marked lines. For historical unpaired markers, consume only
 * a verified prefix, preserving arbitrary trailing text (including CRLF).
 */
export function ensureMolioRules(claudeDir: string, active = new Set(BUILTIN_SKILLS)): void {
  const claudeMd = path.join(claudeDir, 'CLAUDE.md');
  const rules = molioRules(path.basename(path.dirname(claudeDir)));
  try {
    const original = fs.existsSync(claudeMd) ? fs.readFileSync(claudeMd, 'utf8') : '';
    const eol = original.includes('\r\n') ? '\r\n' : '\n';
    let content = original;
    for (const { sentinel, legacy, skill, body } of rules) {
      const end = sentinel.replace('<!-- ', '<!-- /');
      const block = body && [sentinel, body].join('\n');
      const replacement = block && skill && active.has(skill) ? [block, end, ''].join('\n').replaceAll('\n', eol) : '';
      const begin = new RegExp('^' + sentinel + '(?:\\r?\\n|$)', 'm').exec(content);
      if (!begin) {
        if (replacement) content += (content && !content.endsWith('\n') ? eol : '') + replacement;
        continue;
      }
      const from = begin.index;
      const tail = content.slice(from + begin[0].length);
      const next = /^<!-- \/?molio:[a-z0-9-]+ -->(?:\r?\n|$)/m.exec(tail);
      let size = begin[0].length;
      if (next?.[0].startsWith(end)) {
        size += next.index + next[0].length;
      } else {
        const rest = content.slice(from);
        for (const known of [legacy, block]) {
          if (!known) continue;
          const prefix = known.replaceAll('\n', eol);
          if (rest.startsWith(prefix) && (rest.length === prefix.length || rest.startsWith(eol, prefix.length))) {
            size = prefix.length + eol.length;
            break;
          }
        }
      }
      content = content.slice(0, from) + replacement + content.slice(from + size);
    }
    if (content === original) return;
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(claudeMd, content, 'utf8');
  } catch (err) {
    console.error('[skill-installer] Failed to inject Molio rules:', err instanceof Error ? err.message : err);
  }
}

export interface BundledSyncOpts {
  /** Injectable source dir for tests; defaults to resolveSkillsSourceDir(). */
  sourceDir?: string;
  /**
   * Daemon db. When present (together with customBySlug) mirroring goes through
   * guardedMirror: drift vs. baseline detection + quarantine before rebuild.
   * Absent ⇒ legacy plain mirror — old callers/tests keep the old behavior.
   */
  db?: Database.Database;
  /** slug → custom-instruction overlay (skills.custom_instructions). */
  customBySlug?: Map<string, string>;
  /** Passed through as the quarantine root's molioHome (tests). */
  molioHome?: string;
}

/**
 * Reconcile a vault's `<vault>/.claude/skills/` for the DB-registered bundled
 * skills, driven entirely by the effective/managed sets computed from the
 * `skills` table (vault-config.ts):
 *
 *  1. install/update every EFFECTIVE bundled slug (whole directory — these
 *     skills are multi-file and SKILL.md depends on its siblings);
 *  2. remove every MANAGED-but-not-effective slug's directory (a bundled skill
 *     toggled off, globally or for this vault). Removal demands OWNERSHIP
 *     PROOF — the dir must byte-for-byte mirror Molio's own source for that
 *     slug — so a user's own same-named skill (which always has a SKILL.md of
 *     its own) is never deleted;
 *  3. converge the .claude/CLAUDE.md rule blocks to the effective set.
 *
 * `managedSlugs` is the universe of bundled slugs the DB knows about; removal
 * only ever applies within it. A directory whose slug is NOT in `managedSlugs`
 * (e.g. a user's own `wiki-query`, or a bundled skill not yet seeded in a test
 * DB) is left strictly alone — this is the red line vault-config.test.ts guards.
 */
export function reconcileBundledSync(
  effectiveSlugs: Set<string>,
  managedSlugs: Set<string>,
  vaultPath: string,
  opts?: BundledSyncOpts,
): void {
  const sourceDir = opts?.sourceDir ?? resolveSkillsSourceDir();
  const claudeSkillsDir = path.join(vaultPath, '.claude', 'skills');
  const agentsSkillsDir = path.join(vaultPath, '.agents', 'skills');
  const sourceExists = fs.existsSync(sourceDir);
  if (!sourceExists) {
    skillWarn.warn(`source-dir:${sourceDir}`, `[skill-installer] Skills source directory not found: ${sourceDir}`);
  }

  // Never remove host/user Office skills by name. Historical copies of
  // docx/pdf/pptx/xlsx lack the ownership proof required for deletion.
  // --- Step 1: install/update effective bundled skills ---------------------
  if (sourceExists) {
    for (const skillName of effectiveSlugs) {
      const skillSrc = path.join(sourceDir, skillName);
      const skillDest = path.join(claudeSkillsDir, skillName);

      if (!fs.existsSync(skillSrc)) {
        skillWarn.warn(`skill-src:${skillSrc}`, `[skill-installer] Skill source not found: ${skillSrc}`);
        continue;
      }

      try {
        // Guarded mode (db + customBySlug both present): compose the overlay and
        // mirror from the COMPOSED view through guardedMirror — the same view
        // the ownership proof in step 2 compares against (one comparison
        // basis, never two). Either opt missing ⇒ legacy plain raw mirror.
        const guarded = !!opts?.db;
        const composed = guarded
          ? materializeComposedSource(skillSrc, opts?.customBySlug?.get(skillName))
          : { dir: skillSrc, dispose: () => {} };
        try {
          if (guarded && opts?.db) {
            // Baseline-tracked mirror; a user-patched dest is quarantined +
            // ledgered instead of silently healed away.
            guardedMirror(
              opts.db,
              {
                srcDir: composed.dir,
                destDir: skillDest,
                vaultPath,
                mirrorDir: skillName,
                label: `bundled-${skillName}`,
                skillId: skillName,
              },
              opts.molioHome ? { molioHome: opts.molioHome } : undefined,
            );
          } else if (mirrorDirIfChanged(composed.dir, skillDest)) {
            console.log(`[skill-installer] Installed/updated skill "${skillName}" → ${skillDest}`);
          }

          // Mirror to `<vault>/.agents/skills/<skillName>` so Codex CLI / DSH
          // and other Agent-Skills-compliant runtimes natively discover bundled
          // Wiki skills when opened inside the vault. Respect flat `<slug>.md`
          // user overrides and preserve hand-edited `.agents/skills/<slug>` copies
          // without emitting duplicate quarantine events.
          const agentsDest = path.join(agentsSkillsDir, skillName);
          const flatOverride = `${agentsDest}.md`;
          if (!fs.lstatSync(flatOverride, { throwIfNoEntry: false })) {
            if (guarded && opts?.db) {
              const agentsKey = `.agents/${skillName}`;
              const srcHash = hashDir(composed.dir);
              if (!fs.existsSync(agentsDest)) {
                mirrorDirIfChanged(composed.dir, agentsDest);
                setMirrorHash(opts.db, vaultPath, agentsKey, srcHash);
              } else {
                const destHash = hashDir(agentsDest);
                const baselineHash = getMirrorHash(opts.db, vaultPath, agentsKey);
                if (destHash === srcHash) {
                  setMirrorHash(opts.db, vaultPath, agentsKey, srcHash);
                } else if (baselineHash && destHash === baselineHash) {
                  mirrorDirIfChanged(composed.dir, agentsDest);
                  setMirrorHash(opts.db, vaultPath, agentsKey, srcHash);
                }
                // else: user hand-edited `.agents/skills/<slug>` (or pre-existing custom copy) → leave untouched.
              }
            } else {
              mirrorDirIfChanged(composed.dir, agentsDest);
            }
          }
        } finally {
          composed.dispose();
        }
      } catch (err) {
        console.error(
          `[skill-installer] Failed to install skill "${skillName}":`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  }

  // --- Step 2: remove managed bundled skills that are no longer effective --
  for (const skillName of managedSlugs) {
    if (effectiveSlugs.has(skillName)) continue;
    const claudeDest = path.join(claudeSkillsDir, skillName);
    const agentsDest = path.join(agentsSkillsDir, skillName);
    if (!fs.existsSync(claudeDest) && !fs.existsSync(agentsDest)) continue;
    // Ownership PROOF, not guesswork: the old "has a SKILL.md" guard was
    // inverted — a user's own same-named skill ALWAYS has a SKILL.md, so it
    // would be rm -rf'd the moment the bundled skill toggled off. Only delete
    // when the dir byte-for-byte mirrors Molio's COMPOSED source for this slug
    // (which a user-authored or overlay-carrying copy cannot). Without a
    // readable source we cannot prove ownership → skip deletion and let the
    // dir stay.
    const skillSrc = path.join(sourceDir, skillName);
    if (!sourceExists || !fs.existsSync(skillSrc)) continue;
    const proofView = opts?.db
      ? materializeComposedSource(skillSrc, opts?.customBySlug?.get(skillName))
      : { dir: skillSrc, dispose: () => {} };
    try {
      for (const skillDest of [claudeDest, agentsDest]) {
        if (!fs.existsSync(skillDest)) continue;
        if (!isAlreadySynced(proofView.dir, skillDest)) continue;
        try {
          fs.rmSync(skillDest, { recursive: true, force: true });
          console.log(`[skill-installer] Removed disabled skill "${skillName}"`);
        } catch (err) {
          console.error(
            `[skill-installer] Failed to remove disabled skill "${skillName}":`,
            err instanceof Error ? err.message : err,
          );
        }
      }
    } finally {
      proofView.dispose();
    }
  }

  // --- Step 3: converge .claude/CLAUDE.md rule blocks to the effective set --
  ensureMolioRules(path.join(vaultPath, '.claude'), effectiveSlugs);
}
