/**
 * @molio/cli 源码级红线守卫（/correct Encode Lessons in Structure）。
 *
 * 使用仓库根已安装的真实 TypeScript 编译器 AST（`ts.createSourceFile`）解析全部 CLI 源码，
 * 从根本上免疫转义字符（`\x63` / `\u0063`）、模板插值内正则花括号（`` `${/}/.test("}") ? ...}` ``）、
 * 多行导入、下标访问（`process['stdout']`）、别名导入与解构等一切词法/正则绕过手法，
 * 同时基于词法作用域栈正确处理内层同名局部变量/参数遮蔽：
 *
 * 1. `src/**` 对 `@molio/contracts` 只允许纯类型引用（`import type` / `export type` / 全 `type` 具名说明符），
 *    严禁任何运行时值导入、副作用导入、值重导出、动态 `import()` 或 `require()`。
 * 2. 除 `src/output.ts` 外，`src/**` 禁止直接访问、导入或解构 `process.stdout` / `process.stderr`
 *    （必须走可注入的 `sinks`）。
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

class LexicalScope<T> {
  private readonly bindings = new Map<string, T>();
  constructor(readonly parent: LexicalScope<T> | null = null) {}

  set(name: string, value: T): void {
    this.bindings.set(name, value);
  }

  lookup(name: string): T | undefined {
    let cur: LexicalScope<T> | null = this;
    while (cur) {
      if (cur.bindings.has(name)) return cur.bindings.get(name);
      cur = cur.parent;
    }
    return undefined;
  }
}

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(full);
  }
  return out.sort();
}

function unwrapExpression(expr: import('typescript').Expression): import('typescript').Expression {
  let cur = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isAsExpression(cur)) cur = cur.expression;
    else if (ts.isSatisfiesExpression(cur)) cur = cur.expression;
    else if (ts.isNonNullExpression(cur)) cur = cur.expression;
    else if (ts.isTypeAssertionExpression(cur)) cur = cur.expression;
    else return cur;
  }
}

function isFunctionWithBody(
  node: import('typescript').Node,
): node is
  | import('typescript').FunctionDeclaration
  | import('typescript').FunctionExpression
  | import('typescript').ArrowFunction
  | import('typescript').MethodDeclaration
  | import('typescript').GetAccessorDeclaration
  | import('typescript').SetAccessorDeclaration
  | import('typescript').ConstructorDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function collectBindingIdentifiers(name: import('typescript').BindingName, out: string[]): void {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isOmittedExpression(el)) continue;
    collectBindingIdentifiers(el.name, out);
  }
}

function isContractsSpecifier(decoded: string): boolean {
  return decoded === '@molio/contracts' || decoded.startsWith('@molio/contracts/');
}

function isNodeModuleSpecifier(decoded: string): boolean {
  return decoded === 'node:module' || decoded === 'module';
}

function isNodeProcessSpecifier(decoded: string): boolean {
  return decoded === 'node:process' || decoded === 'process';
}

/** 静态折叠字符串字面量、无插值模板、`const` 字符串变量与字符串拼接（自动解码 `\x63` / `\u0063`）。 */
function tryEvaluateStaticString(
  rawExpr: import('typescript').Expression,
  resolveString?: (name: string) => string | null,
): string | null {
  const expr = unwrapExpression(rawExpr);
  if (ts.isStringLiteralLike(expr)) {
    return expr.text;
  }
  if (ts.isIdentifier(expr) && resolveString) {
    return resolveString(expr.text);
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = tryEvaluateStaticString(expr.left, resolveString);
    const right = tryEvaluateStaticString(expr.right, resolveString);
    if (left !== null && right !== null) return left + right;
  }
  if (ts.isTemplateExpression(expr)) {
    let acc = expr.head.text;
    for (const span of expr.templateSpans) {
      const inner = tryEvaluateStaticString(span.expression, resolveString);
      if (inner === null) return null;
      acc += inner + span.literal.text;
    }
    return acc;
  }
  return null;
}

function getBindingPropertyName(
  el: import('typescript').BindingElement,
  resolveString?: (name: string) => string | null,
): string | null {
  if (!el.propertyName) {
    return ts.isIdentifier(el.name) ? el.name.text : null;
  }
  if (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)) {
    return el.propertyName.text;
  }
  if (ts.isComputedPropertyName(el.propertyName)) {
    return tryEvaluateStaticString(el.propertyName.expression, resolveString);
  }
  return null;
}

/** 将拼接/模板表达式拆分为静态字符串与动态占位片段（合并相邻静态片段）。 */
function flattenStringParts(
  rawExpr: import('typescript').Expression,
  resolveString: (name: string) => string | null,
): Array<string | null> {
  const expr = unwrapExpression(rawExpr);
  const folded = tryEvaluateStaticString(expr, resolveString);
  if (folded !== null) return [folded];

  const rawParts: Array<string | null> = [];
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    rawParts.push(...flattenStringParts(expr.left, resolveString), ...flattenStringParts(expr.right, resolveString));
  } else if (ts.isTemplateExpression(expr)) {
    if (expr.head.text.length > 0) rawParts.push(expr.head.text);
    for (const span of expr.templateSpans) {
      rawParts.push(...flattenStringParts(span.expression, resolveString));
      if (span.literal.text.length > 0) rawParts.push(span.literal.text);
    }
  } else {
    return [null];
  }

  const merged: Array<string | null> = [];
  for (const part of rawParts) {
    if (typeof part === 'string' && typeof merged[merged.length - 1] === 'string') {
      merged[merged.length - 1] = (merged[merged.length - 1] as string) + part;
    } else {
      merged.push(part);
    }
  }
  return merged;
}

type ContractsBinding =
  | { kind: 'string'; value: string }
  | { kind: 'require' }
  | { kind: 'createRequire' }
  | { kind: 'nodeModule' }
  | { kind: 'other' };

function lookupContractsString(scope: LexicalScope<ContractsBinding>, name: string): string | null {
  const binding = scope.lookup(name);
  return binding?.kind === 'string' ? binding.value : null;
}

function isNodeModuleExpr(
  rawExpr: import('typescript').Expression,
  scope: LexicalScope<ContractsBinding>,
): boolean {
  const expr = unwrapExpression(rawExpr);
  if (ts.isIdentifier(expr)) {
    return scope.lookup(expr.text)?.kind === 'nodeModule';
  }
  if (ts.isAwaitExpression(expr)) {
    return isNodeModuleExpr(expr.expression, scope);
  }
  if (ts.isCallExpression(expr) && expr.arguments.length > 0) {
    const isDynamicImport = expr.expression.kind === ts.SyntaxKind.ImportKeyword;
    const isReq = isRequireCallCallee(expr.expression, scope);
    if (isDynamicImport || isReq) {
      const target = tryEvaluateStaticString(expr.arguments[0]!, (n) => lookupContractsString(scope, n));
      return target !== null && isNodeModuleSpecifier(target);
    }
  }
  return false;
}

function isCreateRequireRef(
  rawExpr: import('typescript').Expression,
  scope: LexicalScope<ContractsBinding>,
): boolean {
  const expr = unwrapExpression(rawExpr);
  if (ts.isIdentifier(expr)) {
    const binding = scope.lookup(expr.text);
    return binding ? binding.kind === 'createRequire' : expr.text === 'createRequire';
  }
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'createRequire') {
    return isNodeModuleExpr(expr.expression, scope);
  }
  if (ts.isElementAccessExpression(expr)) {
    const prop = tryEvaluateStaticString(expr.argumentExpression, (n) => lookupContractsString(scope, n));
    return prop === 'createRequire' && isNodeModuleExpr(expr.expression, scope);
  }
  return false;
}

function isCreateRequireCall(
  rawExpr: import('typescript').Expression,
  scope: LexicalScope<ContractsBinding>,
): boolean {
  const expr = unwrapExpression(rawExpr);
  return ts.isCallExpression(expr) && isCreateRequireRef(expr.expression, scope);
}

function isRequireCallCallee(
  rawExpr: import('typescript').Expression,
  scope: LexicalScope<ContractsBinding>,
): boolean {
  const expr = unwrapExpression(rawExpr);
  if (ts.isIdentifier(expr)) {
    const binding = scope.lookup(expr.text);
    return binding ? binding.kind === 'require' : expr.text === 'require';
  }
  return isCreateRequireCall(expr, scope);
}

function exprReferencesContracts(
  rawExpr: import('typescript').Expression,
  scope: LexicalScope<ContractsBinding>,
): boolean {
  const expr = unwrapExpression(rawExpr);
  const resolveString = (n: string) => lookupContractsString(scope, n);

  const folded = tryEvaluateStaticString(expr, resolveString);
  if (folded !== null) {
    return isContractsSpecifier(folded);
  }

  if (ts.isConditionalExpression(expr)) {
    return exprReferencesContracts(expr.whenTrue, scope) || exprReferencesContracts(expr.whenFalse, scope);
  }
  if (
    ts.isBinaryExpression(expr) &&
    (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
  ) {
    return exprReferencesContracts(expr.left, scope) || exprReferencesContracts(expr.right, scope);
  }

  // 仅基于静态字符串片段（含 const 折叠结果）检查，绝不靠变量标识符名正则误伤无关本地动态导入
  if (
    (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
    ts.isTemplateExpression(expr)
  ) {
    const parts = flattenStringParts(expr, resolveString);
    if (typeof parts[0] === 'string' && isContractsSpecifier(parts[0])) {
      return true;
    }
    return parts.some((p) => typeof p === 'string' && p.includes('@molio/contracts'));
  }

  return false;
}

function populateContractsVarList(
  declList: import('typescript').VariableDeclarationList,
  blockScope: LexicalScope<ContractsBinding>,
  fnScope: LexicalScope<ContractsBinding>,
): void {
  const isConst = (declList.flags & ts.NodeFlags.Const) !== 0;
  const isBlockScoped = (declList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) !== 0;
  const targetScope = isBlockScoped ? blockScope : fnScope;

  for (const decl of declList.declarations) {
    if (ts.isIdentifier(decl.name)) {
      let binding: ContractsBinding = { kind: 'other' };
      if (decl.initializer) {
        if (isCreateRequireCall(decl.initializer, blockScope) || isRequireCallCallee(decl.initializer, blockScope)) {
          binding = { kind: 'require' };
        } else if (isCreateRequireRef(decl.initializer, blockScope)) {
          binding = { kind: 'createRequire' };
        } else if (isNodeModuleExpr(decl.initializer, blockScope)) {
          binding = { kind: 'nodeModule' };
        } else if (isConst) {
          const val = tryEvaluateStaticString(decl.initializer, (n) => lookupContractsString(blockScope, n));
          if (val !== null) binding = { kind: 'string', value: val };
        }
      }
      targetScope.set(decl.name.text, binding);
    } else if (ts.isObjectBindingPattern(decl.name)) {
      const fromNodeModule = decl.initializer ? isNodeModuleExpr(decl.initializer, blockScope) : false;
      for (const el of decl.name.elements) {
        const prop = getBindingPropertyName(el, (n) => lookupContractsString(blockScope, n));
        if (fromNodeModule && prop === 'createRequire' && ts.isIdentifier(el.name)) {
          targetScope.set(el.name.text, { kind: 'createRequire' });
        } else {
          const names: string[] = [];
          collectBindingIdentifiers(el.name, names);
          for (const n of names) targetScope.set(n, { kind: 'other' });
        }
      }
    } else {
      const names: string[] = [];
      collectBindingIdentifiers(decl.name, names);
      for (const n of names) targetScope.set(n, { kind: 'other' });
    }
  }
}

function populateContractsStatements(
  statements: readonly import('typescript').Statement[],
  blockScope: LexicalScope<ContractsBinding>,
  fnScope: LexicalScope<ContractsBinding>,
): void {
  // Pass 1: hoisted imports, functions, classes, enums
  for (const stmt of statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
      const clause = stmt.importClause;
      const fromNodeModule =
        ts.isStringLiteralLike(stmt.moduleSpecifier) && isNodeModuleSpecifier(stmt.moduleSpecifier.text);
      if (clause.name) {
        blockScope.set(clause.name.text, fromNodeModule ? { kind: 'nodeModule' } : { kind: 'other' });
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          blockScope.set(clause.namedBindings.name.text, fromNodeModule ? { kind: 'nodeModule' } : { kind: 'other' });
        } else {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const importedName = el.propertyName ? el.propertyName.text : el.name.text;
            blockScope.set(
              el.name.text,
              fromNodeModule && importedName === 'createRequire' ? { kind: 'createRequire' } : { kind: 'other' },
            );
          }
        }
      }
    } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name) {
      blockScope.set(stmt.name.text, { kind: 'other' });
    }
  }
  // Pass 2: variable declarations in declaration order (supports chained const folding)
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      populateContractsVarList(stmt.declarationList, blockScope, fnScope);
    }
  }
}

export function findRuntimeContractsViolations(relFile: string, sourceCode: string): string[] {
  const sf = ts.createSourceFile(relFile, sourceCode, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: string[] = [];

  const lineOf = (node: import('typescript').Node): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  function visit(
    node: import('typescript').Node,
    scope: LexicalScope<ContractsBinding>,
    fnScope: LexicalScope<ContractsBinding>,
  ): void {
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
      return;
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
      return;
    }

    // 3. `import x = require('@molio/contracts')`
    if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      exprReferencesContracts(node.moduleReference.expression, scope)
    ) {
      violations.push(`${relFile}:${lineOf(node)}: import-equals require ${node.getText(sf).replace(/\s+/g, ' ')}`);
      return;
    }

    // 4. Dynamic `import(...)`, `require(...)`, `const r = createRequire(...); r(...)`, or `createRequire(...)(...)`
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall = isRequireCallCallee(node.expression, scope);
      if ((isDynamicImport || isRequireCall) && exprReferencesContracts(node.arguments[0]!, scope)) {
        violations.push(`${relFile}:${lineOf(node)}: dynamic ${isDynamicImport ? 'import' : 'require'}(${node.arguments[0]!.getText(sf)})`);
      }
    }

    // Lexical scope transitions
    if (isFunctionWithBody(node)) {
      const nextFnScope = new LexicalScope<ContractsBinding>(scope);
      if (ts.isFunctionExpression(node) && node.name) {
        nextFnScope.set(node.name.text, { kind: 'other' });
      }
      for (const param of node.parameters) {
        const names: string[] = [];
        collectBindingIdentifiers(param.name, names);
        for (const n of names) nextFnScope.set(n, { kind: 'other' });
      }
      for (const param of node.parameters) {
        if (param.initializer) visit(param.initializer, nextFnScope, nextFnScope);
      }
      if (node.body) visit(node.body, nextFnScope, nextFnScope);
      return;
    }

    if (ts.isBlock(node) || ts.isModuleBlock(node)) {
      const nextScope = new LexicalScope<ContractsBinding>(scope);
      populateContractsStatements(node.statements, nextScope, fnScope);
      for (const stmt of node.statements) visit(stmt, nextScope, fnScope);
      return;
    }

    if (ts.isCaseBlock(node)) {
      const nextScope = new LexicalScope<ContractsBinding>(scope);
      const allStmts = node.clauses.flatMap((c) => [...c.statements]);
      populateContractsStatements(allStmts, nextScope, fnScope);
      for (const clause of node.clauses) visit(clause, nextScope, fnScope);
      return;
    }

    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      const nextScope = new LexicalScope<ContractsBinding>(scope);
      if (node.initializer && ts.isVariableDeclarationList(node.initializer)) {
        populateContractsVarList(node.initializer, nextScope, fnScope);
      }
      ts.forEachChild(node, (child) => visit(child, nextScope, fnScope));
      return;
    }

    if (ts.isCatchClause(node)) {
      const nextScope = new LexicalScope<ContractsBinding>(scope);
      if (node.variableDeclaration) {
        const names: string[] = [];
        collectBindingIdentifiers(node.variableDeclaration.name, names);
        for (const n of names) nextScope.set(n, { kind: 'other' });
      }
      visit(node.block, nextScope, fnScope);
      return;
    }

    ts.forEachChild(node, (child) => visit(child, scope, fnScope));
  }

  const rootScope = new LexicalScope<ContractsBinding>(null);
  populateContractsStatements(sf.statements, rootScope, rootScope);
  for (const stmt of sf.statements) visit(stmt, rootScope, rootScope);
  return violations;
}

type StdioBinding =
  | { kind: 'process' }
  | { kind: 'require' }
  | { kind: 'createRequire' }
  | { kind: 'nodeModule' }
  | { kind: 'string'; value: string }
  | { kind: 'other' };

function lookupStdioString(scope: LexicalScope<StdioBinding>, name: string): string | null {
  const binding = scope.lookup(name);
  return binding?.kind === 'string' ? binding.value : null;
}

function isStdioNodeModuleExpr(
  rawExpr: import('typescript').Expression,
  scope: LexicalScope<StdioBinding>,
): boolean {
  const expr = unwrapExpression(rawExpr);
  if (ts.isIdentifier(expr)) {
    return scope.lookup(expr.text)?.kind === 'nodeModule';
  }
  if (ts.isAwaitExpression(expr)) {
    return isStdioNodeModuleExpr(expr.expression, scope);
  }
  if (ts.isCallExpression(expr) && expr.arguments.length > 0) {
    const isDynamicImport = expr.expression.kind === ts.SyntaxKind.ImportKeyword;
    const isReq = isStdioRequireCallee(expr.expression, scope);
    if (isDynamicImport || isReq) {
      const target = tryEvaluateStaticString(expr.arguments[0]!, (n) => lookupStdioString(scope, n));
      return target !== null && isNodeModuleSpecifier(target);
    }
  }
  return false;
}

function isStdioCreateRequireRef(
  rawExpr: import('typescript').Expression,
  scope: LexicalScope<StdioBinding>,
): boolean {
  const expr = unwrapExpression(rawExpr);
  if (ts.isIdentifier(expr)) {
    const binding = scope.lookup(expr.text);
    return binding ? binding.kind === 'createRequire' : expr.text === 'createRequire';
  }
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'createRequire') {
    return isStdioNodeModuleExpr(expr.expression, scope);
  }
  if (ts.isElementAccessExpression(expr)) {
    const prop = tryEvaluateStaticString(expr.argumentExpression, (n) => lookupStdioString(scope, n));
    return prop === 'createRequire' && isStdioNodeModuleExpr(expr.expression, scope);
  }
  return false;
}

function isStdioCreateRequireCall(
  rawExpr: import('typescript').Expression,
  scope: LexicalScope<StdioBinding>,
): boolean {
  const expr = unwrapExpression(rawExpr);
  return ts.isCallExpression(expr) && isStdioCreateRequireRef(expr.expression, scope);
}

function isStdioRequireCallee(
  rawExpr: import('typescript').Expression,
  scope: LexicalScope<StdioBinding>,
): boolean {
  const expr = unwrapExpression(rawExpr);
  if (ts.isIdentifier(expr)) {
    const binding = scope.lookup(expr.text);
    return binding ? binding.kind === 'require' : expr.text === 'require';
  }
  return isStdioCreateRequireCall(expr, scope);
}

function isUnshadowedGlobalObject(
  rawExpr: import('typescript').Expression,
  scope: LexicalScope<StdioBinding>,
): boolean {
  const expr = unwrapExpression(rawExpr);
  if (!ts.isIdentifier(expr)) return false;
  if (expr.text !== 'globalThis' && expr.text !== 'global') return false;
  return scope.lookup(expr.text) === undefined;
}

function isProcessReference(
  rawExpr: import('typescript').Expression,
  scope: LexicalScope<StdioBinding>,
): boolean {
  const expr = unwrapExpression(rawExpr);
  if (ts.isIdentifier(expr)) {
    const binding = scope.lookup(expr.text);
    return binding ? binding.kind === 'process' : expr.text === 'process';
  }
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'process') {
    return isUnshadowedGlobalObject(expr.expression, scope);
  }
  if (ts.isElementAccessExpression(expr)) {
    const prop = tryEvaluateStaticString(expr.argumentExpression, (n) => lookupStdioString(scope, n));
    return prop === 'process' && isUnshadowedGlobalObject(expr.expression, scope);
  }
  if (ts.isAwaitExpression(expr)) {
    return isProcessReference(expr.expression, scope);
  }
  if (ts.isCallExpression(expr) && expr.arguments.length > 0) {
    const isDynamicImport = expr.expression.kind === ts.SyntaxKind.ImportKeyword;
    const isRequire = isStdioRequireCallee(expr.expression, scope);
    if (isDynamicImport || isRequire) {
      const target = tryEvaluateStaticString(expr.arguments[0]!, (n) => lookupStdioString(scope, n));
      return target !== null && isNodeProcessSpecifier(target);
    }
  }
  return false;
}

function populateStdioVarList(
  declList: import('typescript').VariableDeclarationList,
  blockScope: LexicalScope<StdioBinding>,
  fnScope: LexicalScope<StdioBinding>,
): void {
  const isConst = (declList.flags & ts.NodeFlags.Const) !== 0;
  const isBlockScoped = (declList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) !== 0;
  const targetScope = isBlockScoped ? blockScope : fnScope;

  for (const decl of declList.declarations) {
    if (ts.isIdentifier(decl.name)) {
      let binding: StdioBinding = { kind: 'other' };
      if (decl.initializer) {
        if (isProcessReference(decl.initializer, blockScope)) {
          binding = { kind: 'process' };
        } else if (isStdioCreateRequireCall(decl.initializer, blockScope) || isStdioRequireCallee(decl.initializer, blockScope)) {
          binding = { kind: 'require' };
        } else if (isStdioCreateRequireRef(decl.initializer, blockScope)) {
          binding = { kind: 'createRequire' };
        } else if (isStdioNodeModuleExpr(decl.initializer, blockScope)) {
          binding = { kind: 'nodeModule' };
        } else if (isConst) {
          const val = tryEvaluateStaticString(decl.initializer, (n) => lookupStdioString(blockScope, n));
          if (val !== null) binding = { kind: 'string', value: val };
        }
      }
      targetScope.set(decl.name.text, binding);
    } else if (ts.isObjectBindingPattern(decl.name)) {
      const fromGlobal = decl.initializer ? isUnshadowedGlobalObject(decl.initializer, blockScope) : false;
      const fromNodeModule = decl.initializer ? isStdioNodeModuleExpr(decl.initializer, blockScope) : false;
      for (const el of decl.name.elements) {
        const prop = getBindingPropertyName(el, (n) => lookupStdioString(blockScope, n));
        if (fromGlobal && prop === 'process' && ts.isIdentifier(el.name)) {
          targetScope.set(el.name.text, { kind: 'process' });
        } else if (fromNodeModule && prop === 'createRequire' && ts.isIdentifier(el.name)) {
          targetScope.set(el.name.text, { kind: 'createRequire' });
        } else {
          const names: string[] = [];
          collectBindingIdentifiers(el.name, names);
          for (const n of names) targetScope.set(n, { kind: 'other' });
        }
      }
    } else {
      const names: string[] = [];
      collectBindingIdentifiers(decl.name, names);
      for (const n of names) targetScope.set(n, { kind: 'other' });
    }
  }
}

function populateStdioStatements(
  statements: readonly import('typescript').Statement[],
  blockScope: LexicalScope<StdioBinding>,
  fnScope: LexicalScope<StdioBinding>,
): void {
  // Pass 1: hoisted imports, functions, classes, enums
  for (const stmt of statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
      const clause = stmt.importClause;
      const fromNodeProcess =
        ts.isStringLiteralLike(stmt.moduleSpecifier) && isNodeProcessSpecifier(stmt.moduleSpecifier.text);
      const fromNodeModule =
        ts.isStringLiteralLike(stmt.moduleSpecifier) && isNodeModuleSpecifier(stmt.moduleSpecifier.text);
      if (clause.name) {
        blockScope.set(
          clause.name.text,
          fromNodeProcess ? { kind: 'process' } : fromNodeModule ? { kind: 'nodeModule' } : { kind: 'other' },
        );
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          blockScope.set(
            clause.namedBindings.name.text,
            fromNodeProcess ? { kind: 'process' } : fromNodeModule ? { kind: 'nodeModule' } : { kind: 'other' },
          );
        } else {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const importedName = el.propertyName ? el.propertyName.text : el.name.text;
            blockScope.set(
              el.name.text,
              fromNodeModule && importedName === 'createRequire' ? { kind: 'createRequire' } : { kind: 'other' },
            );
          }
        }
      }
    } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name) {
      blockScope.set(stmt.name.text, { kind: 'other' });
    }
  }
  // Pass 2: variable declarations in declaration order
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      populateStdioVarList(stmt.declarationList, blockScope, fnScope);
    }
  }
}

export function findDirectStdioViolations(relFile: string, sourceCode: string): string[] {
  const sf = ts.createSourceFile(relFile, sourceCode, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: string[] = [];

  const lineOf = (node: import('typescript').Node): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  function visit(
    node: import('typescript').Node,
    scope: LexicalScope<StdioBinding>,
    fnScope: LexicalScope<StdioBinding>,
  ): void {
    // Skip pure TypeScript type positions
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      return;
    }

    // Named value imports of stdout / stderr from `node:process` or `process`
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      isNodeProcessSpecifier(node.moduleSpecifier.text) &&
      node.importClause &&
      !node.importClause.isTypeOnly &&
      node.importClause.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const el of node.importClause.namedBindings.elements) {
        if (el.isTypeOnly) continue;
        const importedName = el.propertyName ? el.propertyName.text : el.name.text;
        if (importedName === 'stdout' || importedName === 'stderr') {
          violations.push(`${relFile}:${lineOf(el)}: import ${node.moduleSpecifier.text}.${importedName}`);
        }
      }
      return;
    }

    if (
      ts.isPropertyAccessExpression(node) &&
      isProcessReference(node.expression, scope) &&
      (node.name.text === 'stdout' || node.name.text === 'stderr')
    ) {
      violations.push(`${relFile}:${lineOf(node)}: process.${node.name.text}`);
    }

    if (ts.isElementAccessExpression(node) && isProcessReference(node.expression, scope)) {
      const prop = tryEvaluateStaticString(node.argumentExpression, (n) => lookupStdioString(scope, n));
      if (prop === 'stdout' || prop === 'stderr') {
        violations.push(`${relFile}:${lineOf(node)}: process[${JSON.stringify(prop)}]`);
      }
    }

    // Destructuring `const { stdout } = process` / `const { stdout: out } = p`
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      isProcessReference(node.initializer, scope) &&
      ts.isObjectBindingPattern(node.name)
    ) {
      for (const el of node.name.elements) {
        const rawProp = getBindingPropertyName(el, (n) => lookupStdioString(scope, n));
        if (rawProp === 'stdout' || rawProp === 'stderr') {
          violations.push(`${relFile}:${lineOf(node)}: destructured process.${rawProp}`);
        }
      }
    }

    // Lexical scope transitions
    if (isFunctionWithBody(node)) {
      const nextFnScope = new LexicalScope<StdioBinding>(scope);
      if (ts.isFunctionExpression(node) && node.name) {
        nextFnScope.set(node.name.text, { kind: 'other' });
      }
      for (const param of node.parameters) {
        const names: string[] = [];
        collectBindingIdentifiers(param.name, names);
        for (const n of names) nextFnScope.set(n, { kind: 'other' });
      }
      for (const param of node.parameters) {
        if (param.initializer) visit(param.initializer, nextFnScope, nextFnScope);
      }
      if (node.body) visit(node.body, nextFnScope, nextFnScope);
      return;
    }

    if (ts.isBlock(node) || ts.isModuleBlock(node)) {
      const nextScope = new LexicalScope<StdioBinding>(scope);
      populateStdioStatements(node.statements, nextScope, fnScope);
      for (const stmt of node.statements) visit(stmt, nextScope, fnScope);
      return;
    }

    if (ts.isCaseBlock(node)) {
      const nextScope = new LexicalScope<StdioBinding>(scope);
      const allStmts = node.clauses.flatMap((c) => [...c.statements]);
      populateStdioStatements(allStmts, nextScope, fnScope);
      for (const clause of node.clauses) visit(clause, nextScope, fnScope);
      return;
    }

    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      const nextScope = new LexicalScope<StdioBinding>(scope);
      if (node.initializer && ts.isVariableDeclarationList(node.initializer)) {
        populateStdioVarList(node.initializer, nextScope, fnScope);
      }
      ts.forEachChild(node, (child) => visit(child, nextScope, fnScope));
      return;
    }

    if (ts.isCatchClause(node)) {
      const nextScope = new LexicalScope<StdioBinding>(scope);
      if (node.variableDeclaration) {
        const names: string[] = [];
        collectBindingIdentifiers(node.variableDeclaration.name, names);
        for (const n of names) nextScope.set(n, { kind: 'other' });
      }
      visit(node.block, nextScope, fnScope);
      return;
    }

    ts.forEachChild(node, (child) => visit(child, scope, fnScope));
  }

  const rootScope = new LexicalScope<StdioBinding>(null);
  populateStdioStatements(sf.statements, rootScope, rootScope);
  for (const stmt of sf.statements) visit(stmt, rootScope, rootScope);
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

  it('AST 守卫自检：覆盖多行值导入、混合导入、副作用导入、重导出、静态折叠、别名导入与作用域遮蔽', () => {
    // 合法白名单：包含纯类型导入、标识符含 molio 的无关动态本地模块加载、内层遮蔽与合法 node:process 非 stdio 用法
    assert.deepEqual(
      findRuntimeContractsViolations(
        'ok-contracts.ts',
        [
          `import type { AgentEvent,\n  RunInfo } from '@molio/contracts';`,
          `import { type ChatMessage, type CreateRunRequest } from "@molio/contracts";`,
          `export type { AgentInfo } from '@molio/contracts';`,
          `export { type ToolEvent } from '@molio/contracts';`,
          `// import { bad } from '@molio/contracts'`,
          `const msg = "mention '@molio/contracts' in string";`,
          'const tpl = `plain text mentioning @molio/contracts without import`;',
          `const molioPluginPath = './local/molio-helper.js';`,
          `export async function loadLocal(molioModulePath: string) {`,
          `  await import(molioPluginPath);`,
          `  await import(molioModulePath);`,
          '  await import(`./plugins/${molioModulePath}.js`);',
          `}`,
          `const pkg = '@molio/contracts';`,
          `export async function shadowed(pkg: string) { return import(pkg); }`,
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
      ['const-folded-dynamic-import', `const pkg = '@molio/contracts'; const m = await import(pkg);`],
      ['const-template-folded-dynamic-import', 'const scope = "@molio"; const pkg = `${scope}/contracts`; const m = await import(pkg);'],
      ['dynamic-subpath-contracts', `const base = '@molio/contracts'; async function f(sub: string) { return import(\`\${base}/\${sub}\`); }`],
      ['template-interpolation-dynamic-import', 'const m = `${await import(\'@molio/contracts\')}`;'],
      ['regex-brace-in-template-dynamic-import', 'const m = `${/}/.test("}") ? await import("@molio/contracts") : null}`;'],
      ['commonjs-require', `const m = require('@molio/contracts');`],
      ['const-folded-require', `const pkg = '@molio/contracts'; const m = require(pkg);`],
      ['createRequire-alias', `import { createRequire } from 'node:module'; const req = createRequire(import.meta.url); const m = req('@molio/contracts');`],
      ['createRequire-renamed-import', `import { createRequire as cr } from 'node:module'; const req = cr(import.meta.url); const m = req('@molio/contracts');`],
      ['createRequire-renamed-immediate', `import { createRequire as cr } from 'node:module'; const m = cr(import.meta.url)('@molio/contracts');`],
      ['createRequire-namespace-import', `import * as mod from 'node:module'; const req = mod.createRequire(import.meta.url); const m = req('@molio/contracts');`],
      ['createRequire-immediate', `import { createRequire } from 'node:module'; const m = createRequire(import.meta.url)('@molio/contracts');`],
      ['value-reexport-star', `export * from '@molio/contracts';`],
      ['value-reexport-named', `export { parseSegments } from '@molio/contracts';`],
    ];
    for (const [label, snippet] of mustFailContracts) {
      const v = findRuntimeContractsViolations(`${label}.ts`, snippet);
      assert.ok(v.length > 0, `AST 守卫漏检了 ${label}: ${snippet}`);
    }

    // stdio 白名单：合法的 node:process 非 stdio 导入、纯类型导入、内层参数/局部变量遮蔽外层 process 别名
    assert.deepEqual(
      findDirectStdioViolations(
        'ok-stdio.ts',
        [
          `import p from 'node:process';`,
          `import { env, cwd } from 'node:process';`,
          `export const info = { cwd: p.cwd(), env, c: cwd() };`,
          `const proc = process;`,
          `export function withShadowedParam(proc: { stdout: { write(s: string): void } }) {`,
          `  proc.stdout.write('safe');`,
          `}`,
          `export function withShadowedLocal() {`,
          `  const proc = { stderr: { write(_s: string) {} } };`,
          `  proc.stderr.write('safe');`,
          `}`,
          `export function withShadowedDefaultImport(p: { stdout: string }) {`,
          `  return p.stdout;`,
          `}`,
          `export function withShadowedGlobalProcess(process: { stdout: string }) {`,
          `  return process.stdout;`,
          `}`,
        ].join('\n'),
      ),
      [],
    );

    const mustFailStdio: Array<[string, string]> = [
      ['direct-stdout', `process.stdout.write('x');`],
      ['process-alias-stdout', `const p = process; p.stdout.write('x');`],
      ['outer-alias-used-in-inner-fn', `const p = process; function f() { p.stdout.write('x'); }`],
      ['element-access-escaped', `process['\\x73tdout'].write('x');`],
      ['element-access-const-folded', `const stream = 'stderr'; process[stream].write('x');`],
      ['globalThis-stderr', `globalThis.process.stderr.write('x');`],
      ['destructured-stdout', `const { stdout } = process; stdout.write('x');`],
      ['node-process-named-stdout', `import { stdout } from 'node:process'; stdout.write('x');`],
      ['node-process-named-stderr-alias', `import { stderr as err } from 'node:process'; err.write('x');`],
      ['process-named-stdout', `import { stdout } from 'process'; stdout.write('x');`],
      ['node-process-default-import', `import p from 'node:process'; p.stdout.write('x');`],
      ['node-process-namespace-import', `import * as p from 'node:process'; p.stderr.write('x');`],
      ['node-process-default-destructured', `import p from 'node:process'; const { stdout } = p; stdout.write('x');`],
      ['createRequire-alias-node-process', `import { createRequire as cr } from 'node:module'; const req = cr(import.meta.url); const p = req('node:process'); p.stdout.write('x');`],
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
