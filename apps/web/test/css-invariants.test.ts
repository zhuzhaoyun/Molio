/**
 * Web CSS 结构性不变量守卫。
 *
 * 1. `<select>` 选择器禁止使用 `background:` 简写（必须用 `background-color:`）。
 *    背景：`base.css` 全局给 `select` 定义了自定义下拉箭头（`background-image` /
 *    `background-repeat` / `background-position` / `background-size` 四个长写属性），
 *    任何组件样式在 `<select>` 上写 `background:` 简写都会把上述长写属性全部复位，
 *    导致下拉箭头丢失（历史已复发多次：bb5874e4、9f48b7c5，后续又在 knowledge.css 与
 *    resources.css 再次破防）。
 * 2. 表单 `<select>` 规则块禁止硬编码浅色背景（如 `#fff` / `#ffffff` / `#ffffffff` / `#fafafa` / `white`），
 *    必须走主题 CSS 变量（如 `var(--bg)`），避免深色模式出现刺眼白块（#254）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../src');

function collectFilesRecursive(dir: string, ext: string, skipDirs: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      out.push(...collectFilesRecursive(resolve(dir, entry.name), ext, skipDirs));
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      out.push(resolve(dir, entry.name));
    }
  }
  return out.sort();
}

function skipJsTemplateLiteral(text: string, openTickIdx: number): number {
  let i = openTickIdx + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '`') return i + 1;
    if (ch === '$' && text[i + 1] === '{') {
      i = skipJsExpression(text, i + 1);
      continue;
    }
    i++;
  }
  return i;
}

function skipJsExpression(text: string, openBraceIdx: number): number {
  let i = openBraceIdx + 1;
  let depth = 1;
  while (i < text.length && depth > 0) {
    const ch = text[i]!;
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      if (i < text.length) i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < text.length) {
        if (text[i] === '\\' && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (text[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '`') {
      i = skipJsTemplateLiteral(text, i);
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  return i;
}

/**
 * 按引号与 `{...}` 表达式深度扫描 JSX 开始标签的真正闭合 `>`（避免 `onChange={(e) => ...}` 提前截断）。
 * 若顶层遇到 `;` 或 `<`（非 JSX 标签，如泛型/比较表达式），返回 `-1`。
 */
function findJsxOpeningTagEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '>') return i;
    if (ch === ';' || ch === '<') return -1;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < text.length && text[i] !== quote) i++;
      if (i < text.length) i++;
      continue;
    }
    if (ch === '{') {
      i = skipJsExpression(text, i);
      continue;
    }
    i++;
  }
  return -1;
}

function stripTemplateInterpolations(tplInner: string): string {
  let out = '';
  let i = 0;
  while (i < tplInner.length) {
    const ch = tplInner[i]!;
    if (ch === '\\' && i + 1 < tplInner.length) {
      out += ch + tplInner[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === '$' && tplInner[i + 1] === '{') {
      out += ' ';
      i = skipJsExpression(tplInner, i + 1);
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function pushStaticClassTokens(raw: string, out: string[]): void {
  for (const token of raw.split(/\s+/)) {
    const clean = token.trim().toLowerCase();
    if (/^[a-z0-9_-]+$/.test(clean)) out.push(`.${clean}`);
  }
}

function extractTopLevelClassNames(tagBody: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < tagBody.length) {
    const ch = tagBody[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < tagBody.length && tagBody[i] !== quote) i++;
      if (i < tagBody.length) i++;
      continue;
    }
    if (ch === '{') {
      i = skipJsExpression(tagBody, i);
      continue;
    }
    if (
      tagBody.startsWith('className', i) &&
      (i === 0 || !/[a-zA-Z0-9_$-]/.test(tagBody[i - 1]!)) &&
      !/[a-zA-Z0-9_$-]/.test(tagBody[i + 9] ?? '')
    ) {
      let j = i + 9;
      while (j < tagBody.length && /\s/.test(tagBody[j]!)) j++;
      if (tagBody[j] === '=') {
        j++;
        while (j < tagBody.length && /\s/.test(tagBody[j]!)) j++;
        const vch = tagBody[j];
        if (vch === '"' || vch === "'") {
          const end = tagBody.indexOf(vch, j + 1);
          if (end !== -1) {
            pushStaticClassTokens(tagBody.slice(j + 1, end), out);
            i = end + 1;
            continue;
          }
        } else if (vch === '{') {
          const end = skipJsExpression(tagBody, j);
          const expr = tagBody.slice(j + 1, end - 1).trim();
          if (
            (expr.startsWith('"') && expr.endsWith('"') && expr.length >= 2) ||
            (expr.startsWith("'") && expr.endsWith("'") && expr.length >= 2)
          ) {
            pushStaticClassTokens(expr.slice(1, -1), out);
          } else if (expr.startsWith('`') && skipJsTemplateLiteral(expr, 0) === expr.length) {
            pushStaticClassTokens(stripTemplateInterpolations(expr.slice(1, -1)), out);
          }
          i = end;
          continue;
        }
      }
    }
    i++;
  }
  return out;
}

export interface TsxSelectClassSets {
  /** 仅出现在原生 `<select>` 标签、未出现在任何非 `<select>` 标签上的静态类名（带前导 '.'）。 */
  selectClasses: Set<string>;
  /** 仅出现在非 `<select>` 标签、从未出现在 `<select>` 标签上的静态类名（带前导 '.'）。 */
  nonSelectOnlyClasses: Set<string>;
}

/** 从一组 TSX 源码中提取 `<select>` 专有类名，并排除非 `<select>` 标签出现过的共享或容器类名。 */
export function collectSelectClassesFromTsxSources(sources: readonly string[]): TsxSelectClassSets {
  const selectRaw = new Set<string>();
  const nonSelectRaw = new Set<string>();

  for (const text of sources) {
    for (const m of text.matchAll(/<([a-zA-Z][a-zA-Z0-9_.-]*)(?=[\s/>])/g)) {
      const idx = m.index ?? 0;
      if (idx > 0 && /[a-zA-Z0-9_$)\]]/.test(text[idx - 1]!)) continue;
      const tagName = m[1]!;
      const bodyStart = idx + 1 + tagName.length;
      const tagEnd = findJsxOpeningTagEnd(text, bodyStart);
      if (tagEnd === -1) continue;

      const classNames = extractTopLevelClassNames(text.slice(bodyStart, tagEnd));
      if (classNames.length === 0) continue;

      const target = tagName === 'select' ? selectRaw : nonSelectRaw;
      for (const cls of classNames) target.add(cls);
    }
  }

  const selectClasses = new Set<string>();
  for (const cls of selectRaw) {
    if (!nonSelectRaw.has(cls)) selectClasses.add(cls);
  }
  const nonSelectOnlyClasses = new Set<string>();
  for (const cls of nonSelectRaw) {
    if (!selectRaw.has(cls)) nonSelectOnlyClasses.add(cls);
  }
  return { selectClasses, nonSelectOnlyClasses };
}

// 从 apps/web/src 下全部 .tsx 组件中提取原生 <select> 专有静态类名，并记录非 <select> 专有类名以防误伤。
function collectSelectClassesFromTsx(srcDir: string): TsxSelectClassSets {
  const tsxFiles = collectFilesRecursive(srcDir, '.tsx', new Set(['vendor', 'e2e']));
  return collectSelectClassesFromTsxSources(tsxFiles.map((file) => readFileSync(file, 'utf8')));
}

const {
  selectClasses: KNOWN_TSX_SELECT_CLASSES,
  nonSelectOnlyClasses: KNOWN_TSX_NON_SELECT_ONLY_CLASSES,
} = collectSelectClassesFromTsx(WEB_SRC_DIR);

export interface CssDeclaration {
  prop: string;
  value: string;
  line: number;
}

export interface CssRule {
  file: string;
  line: number;
  selector: string;
  declarations: CssDeclaration[];
}

const CONDITIONAL_AT_RULE_RE = /^@(?:media|supports|layer|container|scope|starting-style|document)\b/i;

/**
 * 单遍词法净化：同时识别 CSS 注释 `/* ... * /` 与单双引号字符串（含 `\` 转义）。
 * - 注释替换为空格（保留换行符以维持精确行号）；
 * - 字符串保留首尾引号，内部非换行字符替换为空格，既维持行号又彻底消除 `content: "{"` / `content: "/*"`
 *   对后续花括号配对和分号切分的干扰。
 */
export function maskCssCommentsAndStrings(raw: string): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        out += raw[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < raw.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }

    if (ch === '"' || ch === '\'') {
      const quote = ch;
      out += quote;
      i++;
      while (i < raw.length) {
        const c = raw[i]!;
        if (c === '\\' && i + 1 < raw.length) {
          out += ' ';
          out += raw[i + 1] === '\n' ? '\n' : ' ';
          i += 2;
          continue;
        }
        if (c === quote) {
          out += quote;
          i++;
          break;
        }
        out += c === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

/** 在括号/方括号深度为 0 处按逗号切分选择器列表（不会切碎 `:is(select, .foo)`）。 */
export function splitSelectorList(selectorList: string): string[] {
  const parts: string[] = [];
  let paren = 0;
  let bracket = 0;
  let start = 0;
  for (let i = 0; i < selectorList.length; i++) {
    const c = selectorList[i]!;
    if (c === '(') paren++;
    else if (c === ')' && paren > 0) paren--;
    else if (c === '[') bracket++;
    else if (c === ']' && bracket > 0) bracket--;
    else if (c === ',' && paren === 0 && bracket === 0) {
      const piece = selectorList.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = selectorList.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function resolveNestedSelector(parentList: string, childList: string): string {
  const parents = splitSelectorList(parentList);
  const children = splitSelectorList(childList);
  const combined: string[] = [];
  for (const p of parents) {
    for (const c of children) {
      combined.push(c.includes('&') ? c.replace(/&/g, p) : `${p} ${c}`);
    }
  }
  return combined.join(', ');
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineAtOffset(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function parseDeclarationSegment(
  maskedCss: string,
  segStart: number,
  segEnd: number,
  lineStarts: number[],
): CssDeclaration[] {
  const decls: CssDeclaration[] = [];
  let paren = 0;
  let stmtStart = segStart;

  const flush = (end: number) => {
    let s = stmtStart;
    while (s < end && /\s/.test(maskedCss[s]!)) s++;
    if (s >= end) return;
    const colonOffset = maskedCss.indexOf(':', s);
    if (colonOffset === -1 || colonOffset >= end) return;
    const prop = maskedCss.slice(s, colonOffset).trim().toLowerCase();
    // Ignore accidental selector fragments without a valid CSS property token
    if (!/^[a-z-]+$/.test(prop) && !prop.startsWith('--')) return;
    const value = maskedCss.slice(colonOffset + 1, end).trim();
    decls.push({ prop, value, line: lineAtOffset(lineStarts, s) });
  };

  for (let i = segStart; i < segEnd; i++) {
    const c = maskedCss[i]!;
    if (c === '(') paren++;
    else if (c === ')' && paren > 0) paren--;
    else if (c === ';' && paren === 0) {
      flush(i);
      stmtStart = i + 1;
    }
  }
  flush(segEnd);
  return decls;
}

/**
 * 递归解析顶层与嵌套 CSS 规则（支持 `@media` / `@container` / `@scope` / `@supports` / `@layer`
 * 及原生 CSS 嵌套 `.card { select { ... } }`）。
 */
export function parseCssRules(file: string, rawCss: string): CssRule[] {
  const masked = maskCssCommentsAndStrings(rawCss);
  const lineStarts = buildLineStarts(masked);
  const rules: CssRule[] = [];

  function findMatchingBrace(openIdx: number, limit: number): number {
    let depth = 0;
    for (let i = openIdx; i < limit; i++) {
      if (masked[i] === '{') depth++;
      else if (masked[i] === '}') {
        depth--;
        if (depth === 0) return i;
      }
    }
    return limit;
  }

  function scanContainer(start: number, end: number, parentSelector: string | null) {
    let cursor = start;
    const directDecls: CssDeclaration[] = [];

    while (cursor < end) {
      while (cursor < end && /\s/.test(masked[cursor]!)) cursor++;
      if (cursor >= end) break;

      // Scan forward at paren-depth 0 for the next `;` or `{`
      let paren = 0;
      let nextSemi = -1;
      let nextOpen = -1;
      for (let i = cursor; i < end; i++) {
        const c = masked[i]!;
        if (c === '(') paren++;
        else if (c === ')' && paren > 0) paren--;
        else if (paren === 0) {
          if (c === ';') {
            nextSemi = i;
            break;
          }
          if (c === '{') {
            nextOpen = i;
            break;
          }
        }
      }

      if (nextSemi !== -1 && (nextOpen === -1 || nextSemi < nextOpen)) {
        // Statement or direct declaration ending in `;`
        const header = masked.slice(cursor, nextSemi).trim();
        if (parentSelector && !header.startsWith('@')) {
          directDecls.push(...parseDeclarationSegment(masked, cursor, nextSemi, lineStarts));
        }
        cursor = nextSemi + 1;
        continue;
      }

      if (nextOpen === -1) {
        if (parentSelector) {
          directDecls.push(...parseDeclarationSegment(masked, cursor, end, lineStarts));
        }
        break;
      }

      const header = masked.slice(cursor, nextOpen).trim();
      const closeIdx = findMatchingBrace(nextOpen, end);

      if (header.startsWith('@')) {
        if (CONDITIONAL_AT_RULE_RE.test(header)) {
          scanContainer(nextOpen + 1, closeIdx, parentSelector);
        }
        // Non-conditional at-rules (`@keyframes`, `@font-face`, `@property`) are skipped
      } else if (header.length > 0) {
        const resolvedSelector = parentSelector ? resolveNestedSelector(parentSelector, header) : header;
        scanContainer(nextOpen + 1, closeIdx, resolvedSelector);
      }

      cursor = closeIdx + 1;
    }

    if (parentSelector && directDecls.length > 0) {
      rules.push({
        file,
        line: directDecls[0]!.line,
        selector: parentSelector,
        declarations: directDecls,
      });
    }
  }

  scanContainer(0, masked.length, null);
  return rules;
}

/** 提取单个选择器分支最右侧的目标复合选择器（subject compound selector），忽略括号/属性内组合符。 */
function extractSubjectCompound(selectorBranch: string): string {
  let paren = 0;
  let bracket = 0;
  let lastSplit = 0;
  const s = selectorBranch.trim();

  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '(') paren++;
    else if (c === ')' && paren > 0) paren--;
    else if (c === '[') bracket++;
    else if (c === ']' && bracket > 0) bracket--;
    else if (paren === 0 && bracket === 0 && (c === '>' || c === '+' || c === '~' || /\s/.test(c))) {
      let j = i + 1;
      while (j < s.length && (/\s/.test(s[j]!) || s[j] === '>' || s[j] === '+' || s[j] === '~')) j++;
      if (j < s.length) {
        lastSplit = j;
        i = j - 1;
      }
    }
  }
  return s.slice(lastSplit).trim();
}

/** 剥除复合选择器中单冒号函数式伪类调用（若未传 `pseudoNames` 则剥除全部单冒号函数式伪类，保留 `::` 伪元素）。 */
function stripFunctionalPseudo(compound: string, pseudoNames?: readonly string[]): string {
  let out = '';
  let i = 0;
  while (i < compound.length) {
    if (compound[i] === ':' && compound[i - 1] !== ':' && compound[i + 1] !== ':') {
      const rest = compound.slice(i);
      const m = /^:([a-z-]+)\(/i.exec(rest);
      if (m && (!pseudoNames || pseudoNames.includes(m[1]!.toLowerCase()))) {
        let depth = 1;
        let k = i + m[0].length;
        while (k < compound.length && depth > 0) {
          if (compound[k] === '(') depth++;
          else if (compound[k] === ')') depth--;
          k++;
        }
        i = k;
        continue;
      }
    }
    out += compound[i]!;
    i++;
  }
  return out;
}

/** 提取复合选择器顶层的 `:is(...)` / `:where(...)` 参数列表。 */
function extractIsWhereArgs(compound: string): string[] {
  const args: string[] = [];
  let i = 0;
  while (i < compound.length) {
    if (compound[i] === ':' && compound[i - 1] !== ':' && compound[i + 1] !== ':') {
      const m = /^:(?:is|where)\(/i.exec(compound.slice(i));
      if (m) {
        const argStart = i + m[0].length;
        let depth = 1;
        let k = argStart;
        while (k < compound.length && depth > 0) {
          if (compound[k] === '(') depth++;
          else if (compound[k] === ')') depth--;
          k++;
        }
        args.push(compound.slice(argStart, k - 1));
        i = k;
        continue;
      }
    }
    i++;
  }
  return args;
}

const NON_CONTROL_SELECT_CLASSES = new Set(['.user-select', '.no-select']);

export interface SelectTargetOptions {
  knownSelectClasses?: ReadonlySet<string>;
  knownNonSelectOnlyClasses?: ReadonlySet<string>;
}

function compoundTargetsSelect(
  rawCompound: string,
  knownSelectClasses: ReadonlySet<string>,
  knownNonSelectOnlyClasses: ReadonlySet<string>,
): boolean {
  if (!rawCompound) return false;
  // Strip `:not(...)` and `:has(...)` first so `*:not(select)` or `.card:has(select)` don't misclassify the subject.
  const cleaned = stripFunctionalPseudo(rawCompound, ['not', 'has']);

  // Strip remaining single-colon functional pseudo args & `[attr]` before checking pseudo-elements, tag, and class tokens
  const surface = stripFunctionalPseudo(cleaned).replace(/\[[^\]]*\]/g, '');

  // 1. Exclude pseudo-elements (`::before`, `::after`, `::part(...)`, legacy `:before`/`:after`),
  //    including `:is(select, input)::before` — pseudo-elements don't carry base.css's `<select>` arrow.
  if (/(?:::[a-z-]+|:(?:before|after|first-line|first-letter)(?![a-z0-9_-]))/i.test(surface)) {
    return false;
  }

  // 2. Explicit element type selector at start of subject compound (`select` matches; non-`<select>` like `button`/`div` cannot)
  const typeMatch = /^(?:[a-z0-9_-]+\||\*\|)?([a-z][a-z0-9_-]*)(?=$|[.#[:])/i.exec(surface);
  if (typeMatch) {
    return typeMatch[1]!.toLowerCase() === 'select';
  }

  // 3. Recursive `:is(...)` / `:where(...)` on the subject compound selector
  for (const inner of extractIsWhereArgs(cleaned)) {
    if (targetsSelectElement(inner, { knownSelectClasses, knownNonSelectOnlyClasses })) return true;
  }

  // 4. Explicit `*-select` / `*__select` control class or TSX-discovered `<select className=...>` class on subject
  for (const m of surface.matchAll(/\.[a-z0-9_-]+/gi)) {
    const cls = m[0].toLowerCase();
    if (NON_CONTROL_SELECT_CLASSES.has(cls) || knownNonSelectOnlyClasses.has(cls)) continue;
    if (cls.endsWith('-select') || cls.endsWith('__select') || knownSelectClasses.has(cls)) {
      return true;
    }
  }

  return false;
}

/** 判断逗号分隔的选择器列表中是否包含最终靶向 `<select>` 元素（或 `*-select` 下拉控件类）的分支。 */
export function targetsSelectElement(selectorList: string, opts?: SelectTargetOptions): boolean {
  const knownSelectClasses = opts?.knownSelectClasses ?? KNOWN_TSX_SELECT_CLASSES;
  const knownNonSelectOnlyClasses = opts?.knownNonSelectOnlyClasses ?? KNOWN_TSX_NON_SELECT_ONLY_CLASSES;
  for (const branch of splitSelectorList(selectorList)) {
    const subject = extractSubjectCompound(branch);
    if (compoundTargetsSelect(subject, knownSelectClasses, knownNonSelectOnlyClasses)) return true;
  }
  return false;
}

function stripCssVarCalls(input: string): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    if (input.slice(i, i + 4) === 'var(') {
      let depth = 1;
      i += 4;
      while (i < input.length && depth > 0) {
        if (input[i] === '(') depth++;
        else if (input[i] === ')') depth--;
        i++;
      }
      out += 'var_token';
      continue;
    }
    out += input[i];
    i++;
  }
  return out;
}

function hslToRgb(hDeg: number, sPct: number, lPct: number): [number, number, number] {
  const h = ((hDeg % 360) + 360) % 360;
  const s = Math.min(100, Math.max(0, sPct)) / 100;
  const l = Math.min(100, Math.max(0, lPct)) / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (h < 60) {
    r1 = c;
    g1 = x;
  } else if (h < 120) {
    r1 = x;
    g1 = c;
  } else if (h < 180) {
    g1 = c;
    b1 = x;
  } else if (h < 240) {
    g1 = x;
    b1 = c;
  } else if (h < 300) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }
  return [(r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255];
}

function parseAlpha(rawA: string | undefined): number {
  if (!rawA) return 1;
  return rawA.endsWith('%') ? parseFloat(rawA) / 100 : parseFloat(rawA);
}

function parseHueDegrees(rawNum: string, unit: string | undefined): number {
  const num = parseFloat(rawNum);
  switch (unit?.toLowerCase()) {
    case 'rad':
      return (num * 180) / Math.PI;
    case 'grad':
      return num * 0.9;
    case 'turn':
      return num * 360;
    default:
      return num;
  }
}

export function isHardcodedLightBackgroundValue(rawVal: string): boolean {
  const val = stripCssVarCalls(rawVal.replace(/!\s*important/gi, '').trim().toLowerCase()).trim();
  if (!val) return false;

  // Named light colors (CSS token boundary so `white no-repeat` matches while `--white` / `off-white` / `url(white.svg)` do not)
  if (/(?<![a-z0-9_/-])(?:white|whitesmoke|snow|ivory|ghostwhite|floralwhite|aliceblue|seashell)(?![a-z0-9_.-])/.test(val)) {
    return true;
  }

  // 3/4/6/8-digit hex light colors (#fff, #ffff, #ffffff, #ffffffff, #fafafa, #f8fafc, etc.)
  for (const hexMatch of val.matchAll(/#([0-9a-f]{3,8})(?![0-9a-f])/gi)) {
    const h = hexMatch[1]!.toLowerCase();
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 255;
    if (h.length === 3 || h.length === 4) {
      r = parseInt(h[0]! + h[0]!, 16);
      g = parseInt(h[1]! + h[1]!, 16);
      b = parseInt(h[2]! + h[2]!, 16);
      if (h.length === 4) a = parseInt(h[3]! + h[3]!, 16);
    } else if (h.length === 6 || h.length === 8) {
      r = parseInt(h.slice(0, 2), 16);
      g = parseInt(h.slice(2, 4), 16);
      b = parseInt(h.slice(4, 6), 16);
      if (h.length === 8) a = parseInt(h.slice(6, 8), 16);
    }
    if ((h.length === 3 || h.length === 4 || h.length === 6 || h.length === 8) && r >= 240 && g >= 240 && b >= 240 && a >= 128) {
      return true;
    }
  }

  // rgb(255, 255, 255) / rgba(255, 255, 255, 0.9) / rgb(250 250 250 / 90%) / rgb(100% 100% 100%)
  const rgbRe =
    /rgba?\(\s*((?:\d+(?:\.\d+)?|\.\d+)%?)\s*(?:,\s*|\s+)((?:\d+(?:\.\d+)?|\.\d+)%?)\s*(?:,\s*|\s+)((?:\d+(?:\.\d+)?|\.\d+)%?)(?:\s*(?:,|\/)\s*((?:\d+(?:\.\d+)?|\.\d+)%?))?\s*\)/gi;
  for (const rgbMatch of val.matchAll(rgbRe)) {
    const parseChannel = (token: string) => (token.endsWith('%') ? parseFloat(token) * 2.55 : parseFloat(token));
    const r = parseChannel(rgbMatch[1]!);
    const g = parseChannel(rgbMatch[2]!);
    const b = parseChannel(rgbMatch[3]!);
    const alpha = parseAlpha(rgbMatch[4]);
    if (r >= 240 && g >= 240 && b >= 240 && alpha >= 0.5) {
      return true;
    }
  }

  // hsl(0 0% 100%) / hsla(210deg, 20%, 98%, 0.9) / hsl(0 0% 96% / 80%)
  const hslRe =
    /hsla?\(\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))(deg|rad|grad|turn)?\s*(?:,\s*|\s+)((?:\d+(?:\.\d+)?|\.\d+)%?)\s*(?:,\s*|\s+)((?:\d+(?:\.\d+)?|\.\d+)%?)(?:\s*(?:,|\/)\s*((?:\d+(?:\.\d+)?|\.\d+)%?))?\s*\)/gi;
  for (const hslMatch of val.matchAll(hslRe)) {
    const h = parseHueDegrees(hslMatch[1]!, hslMatch[2]);
    const s = parseFloat(hslMatch[3]!);
    const l = parseFloat(hslMatch[4]!);
    const alpha = parseAlpha(hslMatch[5]);
    const [r, g, b] = hslToRgb(h, s, l);
    if (r >= 240 && g >= 240 && b >= 240 && alpha >= 0.5) {
      return true;
    }
  }

  return false;
}

export function collectSelectCssViolations(
  file: string,
  rawCss: string,
  opts?: SelectTargetOptions,
): {
  shorthand: string[];
  lightBg: string[];
} {
  const shorthand: string[] = [];
  const lightBg: string[] = [];
  for (const rule of parseCssRules(file, rawCss)) {
    if (!targetsSelectElement(rule.selector, opts)) continue;
    const normSel = rule.selector.replace(/\s+/g, ' ');
    for (const d of rule.declarations) {
      if (d.prop === 'background') {
        shorthand.push(`${rule.file}:${d.line} → ${normSel}`);
      }
      if ((d.prop === 'background' || d.prop === 'background-color') && isHardcodedLightBackgroundValue(d.value)) {
        lightBg.push(`${rule.file}:${d.line} → ${normSel} (${d.prop}: ${d.value})`);
      }
    }
  }
  return { shorthand, lightBg };
}

describe('CSS select 样式结构不变量', () => {
  const cssFiles = collectFilesRecursive(WEB_SRC_DIR, '.css', new Set(['vendor']));
  const aggregated = cssFiles.map((absPath) =>
    collectSelectCssViolations(relative(WEB_SRC_DIR, absPath).replace(/\\/g, '/'), readFileSync(absPath, 'utf8')),
  );

  it('<select> 选择器必须使用 background-color 而非 background 简写（保留 base.css 下拉箭头）', () => {
    const violations = aggregated.flatMap((a) => a.shorthand);
    assert.deepEqual(
      violations,
      [],
      '<select> 规则块禁止使用 `background:` 简写（会重置 base.css 的下拉箭头 background-image），请改用 `background-color:`：\n  ' +
        violations.join('\n  '),
    );
  });

  it('<select> 选择器禁止硬编码浅色背景色（#fff/#ffffff/#ffffffff/#fafafa/white 等，防止深色模式白块）', () => {
    const violations = aggregated.flatMap((a) => a.lightBg);
    assert.deepEqual(
      violations,
      [],
      '<select> 背景色必须使用主题 CSS 变量（如 var(--bg)），禁止硬编码浅色值：\n  ' +
        violations.join('\n  '),
    );
  });

  it('解析器与选择器守卫自检：覆盖 :is/:where、@container/@MEDIA、原生嵌套、字符串花括号及非目标排除', () => {
    // 1. 现代 CSS 绕过反例均必须被检出
    const mustCatchCases: Array<[string, string, 'shorthand' | 'lightBg']> = [
      [':is(select, .foo)', `:is(select, .foo) { background: var(--bg); }`, 'shorthand'],
      ['.rt-codex :is(select, input)', `.rt-codex :is(select, input, .rt-codex-fixed) { background: var(--bg); }`, 'shorthand'],
      [':where(select)', `:where(select) { background: var(--bg); }`, 'shorthand'],
      ['@container wrapper', `@container (min-width: 300px) { select { background: var(--bg); } }`, 'shorthand'],
      ['@MEDIA uppercase & @scope', `@MEDIA screen { @scope (.card) { select { background: var(--bg); } } }`, 'shorthand'],
      ['native CSS nesting descendant', `.card { color: red; select { background: var(--bg); } }`, 'shorthand'],
      ['native CSS nesting &', `select { color: inherit; &:focus { background: var(--bg); } }`, 'shorthand'],
      ['string containing "{" before select', `.a::before { content: "{"; }\nselect { background: var(--bg); }`, 'shorthand'],
      ['string containing "/*" before comment', `.a::before { content: "/*"; }\nselect { background: var(--bg); }\n/* end */`, 'shorthand'],
      ['BEM __select shorthand & light hex', `.graph-settings__select { background: #F9F9F9; }`, 'shorthand'],
      ['BEM __select hardcoded #F9F9F9', `.graph-settings__select { background-color: #F9F9F9; }`, 'lightBg'],
      ['named white background-color', `select { background-color: white; }`, 'lightBg'],
      ['8-digit #ffffffff hex', `.custom-select { background-color: #ffffffff; }`, 'lightBg'],
      ['#fafafa light gray hex', `select { background-color: #fafafa; }`, 'lightBg'],
      ['rgb(255, 255, 255)', `select { background-color: rgb(255, 255, 255); }`, 'lightBg'],
      ['property with inline comment before colon', `select { background /* note */ : var(--bg); }`, 'shorthand'],
      ['background-color with inline comment before colon', `select { background-color /* note */ : #ffffff; }`, 'lightBg'],
      ['named white inside background shorthand value', `select { background: white no-repeat; }`, 'lightBg'],
      ['named white with spaced ! important', `select { background-color: white ! important; }`, 'lightBg'],
      ['hex with spaced ! important', `select { background-color: #fff ! important; }`, 'lightBg'],
      ['hsl space syntax light color', `select { background-color: hsl(0 0% 100%); }`, 'lightBg'],
      ['hsla comma syntax light color', `select { background-color: hsla(210deg, 20%, 98%, 0.9); }`, 'lightBg'],
      ['rgb percentage space syntax light color', `select { background-color: rgb(100% 100% 100%); }`, 'lightBg'],
      ['rgba percentage comma syntax light color', `select { background-color: rgba(96%, 96%, 96%, 0.8); }`, 'lightBg'],
    ];

    for (const [label, css, kind] of mustCatchCases) {
      const res = collectSelectCssViolations('synthetic.css', css);
      assert.ok(res[kind].length > 0, `CSS 守卫漏检了 [${label}]: ${css}`);
    }

    // 2. 非 <select> 规则、伪元素与 CSS 变量兜底色不得误报
    const mustAllowCss = [
      `.user-select { background: red; }`,
      `.no-select { background: #fff; }`,
      `.my-select .item { background: #ffffff; }`,
      `.my-select > .dropdown-option { background: white; }`,
      `.card:has(select) { background: #fafafa; }`,
      `*:not(select) { background: #ffffff; }`,
      `.custom-select::before { content: ""; background: #ffffff; }`,
      `:is(select, input)::before { content: ""; background: #ffffff; }`,
      `:where(select, .foo-select)::after { content: ""; background: white no-repeat; }`,
      `select::before { content: ""; background: #ffffff; }`,
      `button.foo-select { background: #ffffff; }`,
      `div.publish-listing-select { background: white no-repeat; }`,
      `div:is(select, .foo-select) { background: #ffffff; }`,
      `.publish-listing-select { background: #ffffff; }`,
      `select { background-color: var(--bg); }`,
      `select { background-color: var(--bg, #ffffff); }`,
      `select { background-color: var(--bg, hsl(0 0% 100%)); }`,
      `select { background-color: #ffffff00; }`, // fully transparent 8-digit hex
      `select { background-color: hsl(0 0% 50%); }`,
      `select { background-color: hsl(0 0% 100% / 0.2); }`,
      `select { background-color: rgb(50% 50% 50%); }`,
      `select { background-color: rgb(100% 100% 100% / 10%); }`,
      `select { background-color: var(--bg-white) ! important; }`,
    ].join('\n');
    const cleanRes = collectSelectCssViolations('clean.css', mustAllowCss);
    assert.deepEqual(cleanRes.shorthand, []);
    assert.deepEqual(cleanRes.lightBg, []);
  });

  it('TSX 标签扫描自检：含箭头函数 onChange 的 <select> 不截断，且排除非 <select> 容器与共享工具类', () => {
    const sampleTsx = `
      export function Demo() {
        return (
          <div className="publish-listing-select shared-util">
            <select
              value={val}
              onChange={(e) => {
                if (e.target.value.length > 0) setVal(e.target.value);
              }}
              className="x shared-util"
            >
              <option value="a">A</option>
            </select>
            <button className="only-btn" onClick={() => setVal('')}>Reset</button>
          </div>
        );
      }
    `;
    const sets = collectSelectClassesFromTsxSources([sampleTsx]);

    assert.equal(sets.selectClasses.has('.x'), true, '应扫出 onChange 箭头函数之后的 className="x"');
    assert.equal(sets.selectClasses.has('.shared-util'), false, '共享工具类不得被视为 <select> 专有类');
    assert.equal(sets.selectClasses.has('.publish-listing-select'), false, '非 <select> 容器类不得进入 selectClasses');
    assert.equal(sets.nonSelectOnlyClasses.has('.publish-listing-select'), true, '仅出现在 <div> 上的容器类应记入 nonSelectOnlyClasses');

    // 验证结合自定义 TSX 集合时的 CSS 守卫判定
    const opts = {
      knownSelectClasses: sets.selectClasses,
      knownNonSelectOnlyClasses: sets.nonSelectOnlyClasses,
    };
    const hitSelectClass = collectSelectCssViolations('tsx-guard.css', `.x { background: var(--bg); }`, opts);
    assert.equal(hitSelectClass.shorthand.length, 1);

    const allowSharedAndContainer = collectSelectCssViolations(
      'tsx-guard.css',
      `.shared-util { background: #ffffff; }\n.publish-listing-select { background: #ffffff; }\n.only-btn { background: #ffffff; }`,
      opts,
    );
    assert.deepEqual(allowSharedAndContainer.shorthand, []);
    assert.deepEqual(allowSharedAndContainer.lightBg, []);
  });
});
