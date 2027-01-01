/**
 * .opencodereview/rule.json 完整性与首匹配顺序守卫。
 *
 * 1. 合法 JSON 且包含有效 rules 列表。
 * 2. 禁止出现“幽灵 ESLint”前提：当仓库中不存在任何 ESLint 配置文件时，
 *    不得以 "handled by ESLint" 为由屏蔽异步悬空 Promise、同步阻塞 I/O 或空 catch 等真实缺陷审查，
 *    也不得残留不带反引号或带反引号的 ESLint 规则名引用。
 * 3. 所有核心源码子包（daemon / web / desktop / cli / cloud / dsh-plugin-molio / contracts）
 *    都必须精确命中各自预期的非 Skip 领域审查规则，不得落入未配置的盲区或误命中其他规则。
 * 4. OCR 采用首个匹配生效原则：所有 `.test.*` / `.spec.*` 测试文件（含 `src/`、`e2e/`、
 *    `packages/dsh-plugin-molio/test/`）首个命中规则必须是 `Skip.`；非 `*.test.*` 测试辅助夹具
 *    不得命中生产领域规则；近似非测试源码文件名（如 `test.ts`、`chat.test-utils.ts`）必须保留领域规则。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RULE_PATH = resolve(REPO_ROOT, '.opencodereview/rule.json');
const TEST_SKIP_RULE_PATH = '**/*.{test,spec}.{ts,tsx,js,mjs,cjs}';

export const PHANTOM_ESLINT_RE =
  /(?:handled by ESLint|\beslint\b|@(?:typescript-)?eslint\/|(?:jsx-a11y|react-hooks)\/|(?<![a-z0-9_-])no-(?!op\b)(?:[a-z]{3,}(?:-[a-z0-9]+)*|[a-z]{2}(?:-[a-z0-9]+)+)(?![a-z0-9_-]))/i;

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
      .filter((r) => PHANTOM_ESLINT_RE.test(r.rule))
      .map((r) => r.path);
    assert.deepEqual(
      phantomMentions,
      [],
      '仓库当前未配置 ESLint，.opencodereview/rule.json 不得残留 "handled by ESLint" 或 ESLint 规则名引用：\n  ' +
        phantomMentions.join('\n  '),
    );
  });

  it('ESLint 残留检测正则能拦截带/不带反引号的旧规则词且不误伤常规英文词', () => {
    for (const shouldMatch of [
      'Already handled by ESLint',
      'Skip no-empty catch blocks',
      'Do not report `no-empty` or no-console',
      'Covered by @typescript-eslint/no-floating-promises',
      'Handled by @eslint/js and jsx-a11y/click-events-have-key-events',
      'Check no-eq-null and no-var',
    ]) {
      assert.match(shouldMatch, PHANTOM_ESLINT_RE, `应拦截残留 ESLint 描述：${shouldMatch}`);
    }

    for (const shouldNotMatch of [
      'Defensive check on non-null lookup',
      'Non-2xx SSE reconnect handling',
      'A no-op handler in a mono-repo',
    ]) {
      assert.doesNotMatch(shouldNotMatch, PHANTOM_ESLINT_RE, `不应误伤正常规则描述：${shouldNotMatch}`);
    }
  });

  it('所有核心源码子包与关键脚本都必须精确命中各自预期的非 Skip 领域审查规则', () => {
    const sampleCases = [
      ['apps/daemon/src/core/RunManager.ts', 'apps/daemon/src/**/*.{ts,tsx}'],
      ['apps/web/src/hooks/useChatCore.ts', 'apps/web/src/**/*.{ts,tsx}'],
      ['apps/web/src/styles/chat.css', 'apps/web/src/**/*.css'],
      ['apps/desktop/src/main.js', 'apps/desktop/src/**/*.{js,mjs,cjs}'],
      ['apps/desktop/src/preload.cjs', 'apps/desktop/src/**/*.{js,mjs,cjs}'],
      ['apps/desktop/scripts/prepare-resources.mjs', 'apps/desktop/scripts/**/*.{mjs,js}'],
      ['apps/cli/src/daemon-client.ts', 'apps/cli/src/**/*.ts'],
      ['apps/cloud/src/index.ts', 'apps/cloud/{src,scripts}/**/*.{ts,mjs,js}'],
      ['apps/cloud/scripts/deploy-package.mjs', 'apps/cloud/{src,scripts}/**/*.{ts,mjs,js}'],
      ['packages/dsh-plugin-molio/src/index.ts', 'packages/dsh-plugin-molio/{src,client,runtime}/**/*.{ts,mjs,jsx}'],
      ['packages/dsh-plugin-molio/client/index.jsx', 'packages/dsh-plugin-molio/{src,client,runtime}/**/*.{ts,mjs,jsx}'],
      ['packages/dsh-plugin-molio/runtime/sqlite.mjs', 'packages/dsh-plugin-molio/{src,client,runtime}/**/*.{ts,mjs,jsx}'],
      ['packages/contracts/src/index.ts', 'packages/contracts/src/**/*.ts'],
    ];

    for (const [sample, expectedPath] of sampleCases) {
      assert.ok(existsSync(resolve(REPO_ROOT, sample)), `样本文件不存在：${sample}`);
      const matched = parsed.rules.find((r) => globToRegExp(r.path).test(sample));
      assert.ok(matched, `${sample} 未命中任何规则（预期 ${expectedPath}）`);
      assert.equal(
        matched.path,
        expectedPath,
        `${sample} 首个命中规则不匹配（实际: ${matched.path}，预期: ${expectedPath}）`,
      );
      assert.doesNotMatch(
        matched.rule.trim(),
        /^Skip\./i,
        `${sample} 命中了 Skip 规则而非领域审查规则（${matched.path}）`,
      );
    }
  });

  it('首个匹配原则下，各包内的测试文件（含 e2e/*.spec.ts、src/*.test.ts 与 dsh-plugin-molio/test/*.test.*）均必须命中 Skip', () => {
    const testFiles = [
      'packages/dsh-plugin-molio/test/containing-vault.test.ts',
      'packages/dsh-plugin-molio/test/tools.test.ts',
      'packages/dsh-plugin-molio/test/bundle.test.mjs',
      'apps/web/src/components/chatScrollPin.test.ts',
      'apps/web/e2e/auth.spec.ts',
      'apps/daemon/test/core/db.test.ts',
      'scripts/ocr-rules.test.mjs',
    ];

    for (const tf of testFiles) {
      assert.ok(existsSync(resolve(REPO_ROOT, tf)), `测试样本不存在：${tf}`);
      const matched = parsed.rules.find((r) => globToRegExp(r.path).test(tf));
      assert.ok(matched, `${tf} 未命中测试 Skip 规则`);
      assert.equal(
        matched.path,
        TEST_SKIP_RULE_PATH,
        `${tf} 首个命中规则不是测试 Skip 规则（实际: ${matched.path}）`,
      );
      assert.match(matched.rule.trim(), /^Skip\./i, `${tf} 首个命中规则内容必须以 Skip. 开头`);
    }
  });

  it('dsh-plugin-molio/test 下非 *.test.* 测试桩/夹具不得命中生产领域规则，近似非测试源码名必须保留领域规则', () => {
    const nonTestFixtures = [
      'packages/dsh-plugin-molio/test/helpers.ts',
      'packages/dsh-plugin-molio/test/fake-daemon.ts',
      'packages/dsh-plugin-molio/test/official-host.mjs',
      'packages/dsh-plugin-molio/test/preview-layout.mjs',
    ];

    for (const fixture of nonTestFixtures) {
      assert.ok(existsSync(resolve(REPO_ROOT, fixture)), `测试夹具样本不存在：${fixture}`);
      const matched = parsed.rules.find((r) => globToRegExp(r.path).test(fixture));
      assert.equal(
        matched,
        undefined,
        `${fixture} 不应命中 packages/dsh-plugin-molio 生产领域规则（实际命中: ${matched?.path}）`,
      );
    }

    const nearTestBusinessFiles = [
      ['apps/daemon/src/test.ts', 'apps/daemon/src/**/*.{ts,tsx}'],
      ['apps/web/src/components/chat.test-utils.ts', 'apps/web/src/**/*.{ts,tsx}'],
    ];

    for (const [sample, expectedPath] of nearTestBusinessFiles) {
      const matched = parsed.rules.find((r) => globToRegExp(r.path).test(sample));
      assert.ok(matched, `近似非测试源码名 ${sample} 应保留领域规则（预期 ${expectedPath}）`);
      assert.equal(
        matched.path,
        expectedPath,
        `近似非测试源码名 ${sample} 首个命中规则不匹配（实际: ${matched.path}，预期: ${expectedPath}）`,
      );
      assert.doesNotMatch(
        matched.rule.trim(),
        /^Skip\./i,
        `近似非测试源码名 ${sample} 不应被误判为测试文件跳过`,
      );
    }
  });
});
