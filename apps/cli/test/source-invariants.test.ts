/**
 * @molio/cli 源码级红线守卫（/correct Encode Lessons in Structure）。
 *
 * 使用仓库根已安装的真实 TypeScript 编译器 AST（`ts.createSourceFile`）解析全部 CLI 源码，
 * 从根本上免疫转义字符（`\x63` / `\u0063`）、模板插值内正则花括号（`` `${/}/.test("}") ? ...}` ``）、
 * 多行导入、下标访问（`process['stdout']`）与解构别名等一切词法/正则绕过手法：
 *
 * 1. `src/**` 对 `@molio/contracts` 只允许纯类型引用（`import type` / `export type` / 全 `type` 具名说明符），
 *    严禁任何运行时值导入、副作用导入、值重导出、动态 `import()` 或 `require()`。
 * 2. 除 `src/output.ts` 外，`src/**` 禁止直接访问或解构 `process.stdout` / `process.stderr`（必须走可注入的 `sinks`）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, parse, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * 向上查找 `@molio/cli` 包根目录（兼容直接运行 `test/*.test.ts` 与 `tsc` 编译后运行 `dist/test/*.test.js`，
 * 防止编译后 `../src` 误指到 `dist/src` 仅扫描 `.d.ts` 声明文件）。
 */
function resolveCliSrcDir(): string {
  let cur = THIS_DIR;
  const root = parse(cur).root;
  while (true) {
    const pkgPath = join(cur, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string };
        if (pkg.name === '@molio/cli') {
          return join(cur, 'src');
        }
      } catch {
        // ignore malformed package.json
      }
    }
    if (cur === root) break;
    cur = dirname(cur);
  }
  return resolve(THIS_DIR, '../src');
}

const SRC_DIR = resolveCliSrcDir();

/**
 * 向上查找仓库根 `node_modules/typescript`（同时兼容主工作区 CI checkout 与 `.artifacts/worktrees/<wt>` 隔离工作树，
 * 无需向 `apps/cli/package.json` 添加新依赖，100% 兼容 `pnpm install --frozen-lockfile`）。
 */
function loadTypeScriptCompiler(): typeof import('typescript') {
  let cur = THIS_DIR;
  const root = parse(cur).root;
  while (true) {
    const candidatePkg = join(cur, 'node_modules', 'typescript', 'package.json');
    if (existsSync(candidatePkg)) {
      const req = createRequire(candidatePkg);
      return req('.') as typeof import('typescript');
    }
    if (cur === root) break;
    cur = dirname(cur);
  }
  const fallbackReq = createRequire(import.meta.url);
  return fallbackReq('typescript') as typeof import('typescript');
}

const ts = loadTypeScriptCompiler();

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(full);
  }
  return out.sort();
}

function isContractsSpecifier(decoded: string): boolean {
  return decoded === '@molio/contracts' || decoded.startsWith('@molio/contracts/');
}

/** 静态折叠字符串字面量、无插值模板与字符串拼接，识别任何指向 `@molio/contracts` 的模块表达式（自动解码 `\x63` / `\u0063`）。 */
function tryEvaluateStaticString(expr: import('typescript').Expression): string | null {
  if (ts.isParenthesizedExpression(expr)) {
    return tryEvaluateStaticString(expr.expression);
  }
  if (ts.isStringLiteralLike(expr)) {
    return expr.text;
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = tryEvaluateStaticString(expr.left);
    const right = tryEvaluateStaticString(expr.right);
    if (left !== null && right !== null) return left + right;
  }
  if (ts.isTemplateExpression(expr)) {
    let acc = expr.head.text;
    for (const span of expr.templateSpans) {
      const inner = tryEvaluateStaticString(span.expression);
      if (inner === null) return null;
      acc += inner + span.literal.text;
    }
    return acc;
  }
  return null;
}

function exprReferencesContracts(
  sf: import('typescript').SourceFile,
  expr: import('typescript').Expression,
): boolean {
  const folded = tryEvaluateStaticString(expr);
  if (folded !== null) {
    return isContractsSpecifier(folded);
  }
  // 动态计算模块名（如 import(prefix + pkg)）若源码片段涉及 molio/contracts 一律拦截
  const raw = expr.getText(sf);
  return /molio|contracts/i.test(raw);
}

function isCreateRequireCall(expr: import('typescript').Expression): boolean {
  if (ts.isParenthesizedExpression(expr)) return isCreateRequireCall(expr.expression);
  if (!ts.isCallExpression(expr)) return false;
  if (ts.isIdentifier(expr.expression) && expr.expression.text === 'createRequire') return true;
  if (ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === 'createRequire') return true;
  return false;
}

export function findRuntimeContractsViolations(relFile: string, sourceCode: string): string[] {
  const sf = ts.createSourceFile(relFile, sourceCode, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: string[] = [];
  const requireAliases = new Set<string>(['require']);

  // Pre-pass: collect variable bindings initialized from `createRequire(...)`
  function collectRequireAliases(node: import('typescript').Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isCreateRequireCall(node.initializer)) {
      requireAliases.add(node.name.text);
    }
    ts.forEachChild(node, collectRequireAliases);
  }
  collectRequireAliases(sf);

  const lineOf = (node: import('typescript').Node): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  function visit(node: import('typescript').Node): void {
    // 1. `import ... from '@molio/contracts'` or `import '@molio/contracts'`
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (isContractsSpecifier(node.moduleSpecifier.text)) {
        const clause = node.importClause;
        if (!clause) {
          violations.push(`${relFile}:${lineOf(node)}: side-effect import '${node.moduleSpecifier.text}'`);
        } else if (!clause.isTypeOnly) {
          const pureInlineTypes =
            !clause.name &&
            clause.namedBindings !== undefined &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((el) => el.isTypeOnly);
          if (!pureInlineTypes) {
            violations.push(`${relFile}:${lineOf(node)}: runtime import ${node.getText(sf).replace(/\s+/g, ' ')}`);
          }
        }
      }
    }

    // 2. `export ... from '@molio/contracts'`
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (isContractsSpecifier(node.moduleSpecifier.text) && !node.isTypeOnly) {
        const pureInlineTypes =
          node.exportClause !== undefined &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((el) => el.isTypeOnly);
        if (!pureInlineTypes) {
          violations.push(`${relFile}:${lineOf(node)}: runtime re-export ${node.getText(sf).replace(/\s+/g, ' ')}`);
        }
      }
    }

    // 3. `import x = require('@molio/contracts')`
    if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      exprReferencesContracts(sf, node.moduleReference.expression)
    ) {
      violations.push(`${relFile}:${lineOf(node)}: import-equals require ${node.getText(sf).replace(/\s+/g, ' ')}`);
    }

    // 4. Dynamic `import(...)`, `require(...)`, `const r = createRequire(...); r(...)`, or `createRequire(...)(...)`
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall =
        (ts.isIdentifier(node.expression) && requireAliases.has(node.expression.text)) ||
        isCreateRequireCall(node.expression);
      if ((isDynamicImport || isRequireCall) && exprReferencesContracts(sf, node.arguments[0]!)) {
        violations.push(`${relFile}:${lineOf(node)}: dynamic ${isDynamicImport ? 'import' : 'require'}(${node.arguments[0]!.getText(sf)})`);
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

function isProcessReference(expr: import('typescript').Expression, processAliases?: ReadonlySet<string>): boolean {
  if (ts.isParenthesizedExpression(expr)) return isProcessReference(expr.expression, processAliases);
  if (ts.isIdentifier(expr) && (expr.text === 'process' || processAliases?.has(expr.text))) return true;
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === 'globalThis' || expr.expression.text === 'global') &&
    expr.name.text === 'process'
  ) {
    return true;
  }
  return false;
}

export function findDirectStdioViolations(relFile: string, sourceCode: string): string[] {
  const sf = ts.createSourceFile(relFile, sourceCode, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: string[] = [];
  const processAliases = new Set<string>(['process']);
  function collectProcessAliases(node: import('typescript').Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isProcessReference(node.initializer, processAliases)) {
      processAliases.add(node.name.text);
    }
    ts.forEachChild(node, collectProcessAliases);
  }
  collectProcessAliases(sf);

  const lineOf = (node: import('typescript').Node): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  function visit(node: import('typescript').Node): void {
    // Skip pure TypeScript type positions
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      return;
    }

    if (
      ts.isPropertyAccessExpression(node) &&
      isProcessReference(node.expression, processAliases) &&
      (node.name.text === 'stdout' || node.name.text === 'stderr')
    ) {
      violations.push(`${relFile}:${lineOf(node)}: process.${node.name.text}`);
    }

    if (ts.isElementAccessExpression(node) && isProcessReference(node.expression, processAliases)) {
      const prop = tryEvaluateStaticString(node.argumentExpression);
      if (prop === 'stdout' || prop === 'stderr') {
        violations.push(`${relFile}:${lineOf(node)}: process[${JSON.stringify(prop)}]`);
      }
    }

    // Destructuring `const { stdout } = process`
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      isProcessReference(node.initializer, processAliases) &&
      ts.isObjectBindingPattern(node.name)
    ) {
      for (const el of node.name.elements) {
        const rawProp = el.propertyName
          ? ts.isIdentifier(el.propertyName)
            ? el.propertyName.text
            : ts.isStringLiteralLike(el.propertyName)
              ? el.propertyName.text
              : ''
          : ts.isIdentifier(el.name)
            ? el.name.text
            : '';
        if (rawProp === 'stdout' || rawProp === 'stderr') {
          violations.push(`${relFile}:${lineOf(node)}: destructured process.${rawProp}`);
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

describe('@molio/cli 源码红线守卫（TypeScript AST）', () => {
  const files = collectTsFiles(SRC_DIR);
  const relFiles = files.map((f) => relative(SRC_DIR, f).replace(/\\/g, '/'));

  it('所有 @molio/contracts 引用必须为纯类型导入/重导出（编译后完全擦除）', () => {
    assert.ok(
      files.length >= 15 && relFiles.includes('index.ts') && relFiles.includes('output.ts'),
      `SRC_DIR (${SRC_DIR}) 未定位到真实 CLI 源码目录，仅扫到 ${files.length} 个文件`,
    );
    const violations = files.flatMap((f) => {
      const rel = relative(SRC_DIR, f).replace(/\\/g, '/');
      return findRuntimeContractsViolations(rel, readFileSync(f, 'utf8'));
    });
    assert.deepEqual(violations, [], `禁止对 @molio/contracts 进行运行时值引用：\n  ${violations.join('\n  ')}`);
  });

  it('AST 守卫自检：覆盖多行值导入、混合导入、副作用导入、重导出、转义说明符与含正则花括号的模板插值', () => {
    assert.deepEqual(
      findRuntimeContractsViolations(
        'ok.ts',
        [
          `import type { AgentEvent,\n  RunInfo } from '@molio/contracts';`,
          `import { type ChatMessage, type CreateRunRequest } from "@molio/contracts";`,
          `export type { AgentInfo } from '@molio/contracts';`,
          `export { type ToolEvent } from '@molio/contracts';`,
          `// import { bad } from '@molio/contracts'`,
          `const msg = "mention '@molio/contracts' in string";`,
          'const tpl = `plain text mentioning @molio/contracts without import`;',
        ].join('\n'),
      ),
      [],
    );

    const mustFailContracts: Array<[string, string]> = [
      ['multiline-value-import', `import {\n  parseSegments,\n} from '@molio/contracts';`],
      ['mixed-inline-type-and-value', `import { type AgentEvent, parseSegments } from '@molio/contracts';`],
      ['namespace-import', `import * as Contracts from '@molio/contracts';`],
      ['side-effect-import', `import '@molio/contracts';`],
      ['hex-escaped-static-import', `import { parseSegments } from '@molio/\\x63ontracts';`],
      ['dynamic-import', `const m = await import('@molio/contracts');`],
      ['hex-escaped-dynamic-import', `const m = await import('@molio/\\x63ontracts');`],
      ['unicode-escaped-backtick-import', 'const m = await import(`@molio/\\u0063ontracts`);'],
      ['concat-dynamic-import', `const m = await import('@molio/' + 'contracts');`],
      ['template-interpolation-dynamic-import', 'const m = `${await import(\'@molio/contracts\')}`;'],
      ['regex-brace-in-template-dynamic-import', 'const m = `${/}/.test("}") ? await import("@molio/contracts") : null}`;'],
      ['commonjs-require', `const m = require('@molio/contracts');`],
      ['createRequire-alias', `import { createRequire } from 'node:module'; const req = createRequire(import.meta.url); const m = req('@molio/contracts');`],
      ['createRequire-immediate', `import { createRequire } from 'node:module'; const m = createRequire(import.meta.url)('@molio/contracts');`],
      ['value-reexport-star', `export * from '@molio/contracts';`],
      ['value-reexport-named', `export { parseSegments } from '@molio/contracts';`],
    ];
    for (const [label, snippet] of mustFailContracts) {
      const v = findRuntimeContractsViolations(`${label}.ts`, snippet);
      assert.ok(v.length > 0, `AST 守卫漏检了 ${label}: ${snippet}`);
    }

    const mustFailStdio: Array<[string, string]> = [
      ['direct-stdout', `process.stdout.write('x');`],
      ['process-alias-stdout', `const p = process; p.stdout.write('x');`],
      ['element-access-escaped', `process['\\x73tdout'].write('x');`],
      ['globalThis-stderr', `globalThis.process.stderr.write('x');`],
      ['destructured-stdout', `const { stdout } = process; stdout.write('x');`],
      ['regex-brace-in-template-stdout', 'const s = `${/}/.test("}") ? process.stdout.write("x") : ""}`;'],
    ];
    for (const [label, snippet] of mustFailStdio) {
      const v = findDirectStdioViolations(`${label}.ts`, snippet);
      assert.ok(v.length > 0, `AST stdio 守卫漏检了 ${label}: ${snippet}`);
    }
  });

  it('除 output.ts 外，命令与服务层禁止直接访问 process.stdout / process.stderr', () => {
    const violations = files.flatMap((f) => {
      const rel = relative(SRC_DIR, f).replace(/\\/g, '/');
      if (rel === 'output.ts') return [];
      return findDirectStdioViolations(rel, readFileSync(f, 'utf8'));
    });
    assert.deepEqual(
      violations,
      [],
      `以下文件直接访问了 process.stdout/stderr，必须改走 output.ts 的 sinks：\n  ${violations.join('\n  ')}`,
    );
  });
});
