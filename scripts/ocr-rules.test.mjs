/**
 * .opencodereview/rule.json 完整性与首匹配顺序守卫。
 *
 * 1. 合法 JSON 且包含有效 rules 列表。
 * 2. 禁止出现“幽灵 ESLint”前提：当仓库中不存在任何 ESLint 配置文件时，
 *    不得以 "handled by ESLint" 为由屏蔽异步悬空 Promise、同步阻塞 I/O 或空 catch 等真实缺陷审查。
 * 3. 所有核心源码子包（daemon / web / desktop / cli / cloud / dsh-plugin-molio / contracts）
 *    都必须命中显式的领域审查规则，不得落入未配置的盲区。
 * 4. OCR 采用首个匹配生效原则：所有 `.test.*` / `.spec.*` 测试文件（包括位于 `src/` 或
 *    `packages/dsh-plugin-molio/test/` 下的测试文件）首个命中规则必须是 `Skip.`，不得被包级规则截胡。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RULE_PATH = resolve(REPO_ROOT, '.opencodereview/rule.json');

function hasEslintConfig() {
  const names = readdirSync(REPO_ROOT);
  return names.some((n) => n.startsWith('eslint.config.') || n.startsWith('.eslintrc'));
}

export function globToRegExp(glob) {
  let out = '^';
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        out += '(?:.+/)?';
        i += 3;
      } else {
        out += '.*';
        i += 2;
      }
      continue;
    }
    if (c === '*') {
      out += '[^/]*';
      i++;
      continue;
    }
    if (c === '?') {
      out += '[^/]';
      i++;
      continue;
    }
    if (c === '{') {
      const close = glob.indexOf('}', i + 1);
      if (close !== -1) {
        const alts = glob
          .slice(i + 1, close)
          .split(',')
          .map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&'));
        out += `(?:${alts.join('|')})`;
        i = close + 1;
        continue;
      }
    }
    if (/[.+^$()|[\]\\]/.test(c)) {
      out += '\\' + c;
    } else {
      out += c;
    }
    i++;
  }
  out += '$';
  return new RegExp(out);
}

describe('.opencodereview/rule.json 结构与覆盖契约', () => {
  const raw = readFileSync(RULE_PATH, 'utf8');
  const parsed = JSON.parse(raw);

  it('包含有效 rules 数组，且在无 ESLint 配置时不得残留 ESLint 接管声明或规则名引用', () => {
    assert.ok(Array.isArray(parsed.rules) && parsed.rules.length > 0, 'rule.json 必须包含非空 rules 数组');
    if (hasEslintConfig()) return;
    const phantomMentions = parsed.rules
      .filter((r) => /handled by ESLint|@(?:typescript-)?eslint\/|`no-[a-z0-9-]+`|jsx-a11y\//i.test(r.rule))
      .map((r) => r.path);
    assert.deepEqual(
      phantomMentions,
      [],
      '仓库当前未配置 ESLint，.opencodereview/rule.json 不得残留 "handled by ESLint" 或 ESLint 规则名引用：\n  ' +
        phantomMentions.join('\n  '),
    );
  });

  it('所有核心源码子包都必须命中非 Skip 的领域审查规则', () => {
    const sampleFiles = [
      'apps/daemon/src/core/RunManager.ts',
      'apps/web/src/hooks/useChatCore.ts',
      'apps/web/src/styles/chat.css',
      'apps/desktop/src/main.js',
      'apps/cli/src/daemon-client.ts',
      'apps/cloud/src/index.ts',
      'packages/dsh-plugin-molio/src/index.ts',
      'packages/contracts/src/index.ts',
    ];

    const uncovered = [];
    for (const sample of sampleFiles) {
      assert.ok(existsSync(resolve(REPO_ROOT, sample)), `样本文件不存在：${sample}`);
      const matched = parsed.rules.find((r) => globToRegExp(r.path).test(sample));
      if (!matched || /^Skip\./i.test(matched.rule.trim())) {
        uncovered.push(`${sample}（命中: ${matched ? `Skip (${matched.path})` : '无规则'}）`);
      }
    }

    assert.deepEqual(
      uncovered,
      [],
      '以下核心源码包在 .opencodereview/rule.json 中缺少领域审查规则：\n  ' + uncovered.join('\n  '),
    );
  });

  it('首个匹配原则下，各包内的测试文件（含 src/*.test.ts 与 dsh-plugin-molio/test/*）均必须命中 Skip', () => {
    const testFiles = [
      'packages/dsh-plugin-molio/test/containing-vault.test.ts',
      'packages/dsh-plugin-molio/test/tools.test.ts',
      'packages/dsh-plugin-molio/test/bundle.test.mjs',
      'apps/web/src/components/chatScrollPin.test.ts',
      'apps/daemon/test/core/db.test.ts',
      'scripts/ocr-rules.test.mjs',
    ];

    const leaked = [];
    for (const tf of testFiles) {
      assert.ok(existsSync(resolve(REPO_ROOT, tf)), `测试样本不存在：${tf}`);
      const matched = parsed.rules.find((r) => globToRegExp(r.path).test(tf));
      if (!matched || !/^Skip\./i.test(matched.rule.trim())) {
        leaked.push(`${tf}（首个命中: ${matched ? matched.path : '无规则'}）`);
      }
    }

    assert.deepEqual(
      leaked,
      [],
      '以下测试文件被领域规则提前截胡而未命中 Skip（请确保测试 Skip 规则排在领域规则之前）：\n  ' + leaked.join('\n  '),
    );
  });
});
