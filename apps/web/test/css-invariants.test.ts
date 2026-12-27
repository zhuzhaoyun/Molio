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

// 从 apps/web/src 下全部 .tsx 组件中提取挂载在原生 <select className=...> 上的静态类名集合（带前导 '.'）。
function collectSelectClassesFromTsx(srcDir: string): Set<string> {
  const classes = new Set<string>();
  const tsxFiles = collectFilesRecursive(srcDir, '.tsx', new Set(['vendor', 'e2e']));
  for (const file of tsxFiles) {
    const text = readFileSync(file, 'utf8');
    for (const tagMatch of text.matchAll(/<select\b[\s\S]*?>/g)) {
      const tag = tagMatch[0];
      for (const clsAttr of tag.matchAll(/className\s*=\s*(?:"([^"]+)"|'([^']+)'|\{`([^`]+)`\}|\{"([^"]+)"\}|\{'([^']+)'\})/g)) {
        const raw = (clsAttr[1] ?? clsAttr[2] ?? clsAttr[3] ?? clsAttr[4] ?? clsAttr[5] ?? '').replace(/\$\{[^}]*\}/g, ' ');
        for (const token of raw.split(/\s+/)) {
          const clean = token.trim().toLowerCase();
          if (/^[a-z0-9_-]+$/.test(clean)) classes.add(`.${clean}`);
        }
      }
    }
  }
  return classes;
}

const KNOWN_TSX_SELECT_CLASSES = collectSelectClassesFromTsx(WEB_SRC_DIR);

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
  rawCss: string,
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
    const prop = rawCss.slice(s, colonOffset).trim().toLowerCase();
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
          directDecls.push(...parseDeclarationSegment(rawCss, masked, cursor, nextSemi, lineStarts));
        }
        cursor = nextSemi + 1;
        continue;
      }

      if (nextOpen === -1) {
        if (parentSelector) {
          directDecls.push(...parseDeclarationSegment(rawCss, masked, cursor, end, lineStarts));
        }
        break;
      }

      const header = masked.slice(cursor, nextOpen).trim();
      const headerLine = lineAtOffset(lineStarts, cursor);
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

/** 剥除复合选择器中某个伪类调用（如 `:not(...)` / `:has(...)`），保留其余部分。 */
function stripFunctionalPseudo(compound: string, pseudoNames: readonly string[]): string {
  let out = '';
  let i = 0;
  while (i < compound.length) {
    if (compound[i] === ':') {
      const rest = compound.slice(i);
      const m = /^:([a-z-]+)\(/i.exec(rest);
      if (m && pseudoNames.includes(m[1]!.toLowerCase())) {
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
    if (compound[i] === ':') {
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

function compoundTargetsSelect(rawCompound: string): boolean {
  if (!rawCompound) return false;
  // Exclude pseudo-elements on non-select or select::after? Actually `background:` on `select` itself has no `::before`/`::after`.
  // Strip `:not(...)` and `:has(...)` first so `*:not(select)` or `.card:has(select)` don't misclassify the subject.
  const cleaned = stripFunctionalPseudo(rawCompound, ['not', 'has']);

  // 1. Recursive `:is(...)` / `:where(...)` on the subject compound selector
  for (const inner of extractIsWhereArgs(cleaned)) {
    if (targetsSelectElement(inner)) return true;
  }

  // Strip remaining parenthesized functional pseudo args & `[attr]` before checking tag/class tokens
  const surface = stripFunctionalPseudo(cleaned, ['is', 'where', 'nth-child', 'nth-of-type', 'lang', 'dir'])
    .replace(/\[[^\]]*\]/g, '');

  // Ignore pseudo-element rules like `.foo-select::before` (pseudo-elements don't carry base.css select arrow)
  if (/::[a-z-]+/i.test(surface)) return false;

  // 2. `<select>` type selector at start of subject compound
  if (/^(?:[a-z0-9_-]+\||\*\|)?select(?=$|[.#[:])/i.test(surface)) {
    return true;
  }

  // 3. Explicit `*-select` / `*__select` control class or TSX-discovered `<select className=...>` class on subject
  for (const m of surface.matchAll(/\.[a-z0-9_-]+/gi)) {
    const cls = m[0].toLowerCase();
    if (NON_CONTROL_SELECT_CLASSES.has(cls)) continue;
    if (cls.endsWith('-select') || cls.endsWith('__select') || KNOWN_TSX_SELECT_CLASSES.has(cls)) {
      return true;
    }
  }

  return false;
}

/** 判断逗号分隔的选择器列表中是否包含最终靶向 `<select>` 元素（或 `*-select` 下拉控件类）的分支。 */
export function targetsSelectElement(selectorList: string): boolean {
  for (const branch of splitSelectorList(selectorList)) {
    const subject = extractSubjectCompound(branch);
    if (compoundTargetsSelect(subject)) return true;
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

export function isHardcodedLightBackgroundValue(rawVal: string): boolean {
  const val = stripCssVarCalls(rawVal.replace(/!important/gi, '').trim().toLowerCase()).trim();
  if (!val) return false;

  // Named light colors
  if (/^(?:white|whitesmoke|snow|ivory|ghostwhite|floralwhite|aliceblue|seashell)$/.test(val)) {
    return true;
  }

  // 3/4/6/8-digit hex light colors (#fff, #ffff, #ffffff, #ffffffff, #fafafa, #f8fafc, etc.)
  const hexMatch = /#([0-9a-f]{3,8})(?![0-9a-f])/i.exec(val);
  if (hexMatch) {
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

  // rgb(255, 255, 255) / rgba(255, 255, 255, 0.9) / rgb(250 250 250 / 90%)
  const rgbMatch = /rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})(?:\s*[,/]\s*([0-9.]+%?))?\s*\)/i.exec(val);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    const rawA = rgbMatch[4];
    const alpha = !rawA ? 1 : rawA.endsWith('%') ? parseFloat(rawA) / 100 : parseFloat(rawA);
    if (r >= 240 && g >= 240 && b >= 240 && alpha >= 0.5) {
      return true;
    }
  }

  return false;
}

export function collectSelectCssViolations(file: string, rawCss: string): {
  shorthand: string[];
  lightBg: string[];
} {
  const shorthand: string[] = [];
  const lightBg: string[] = [];
  for (const rule of parseCssRules(file, rawCss)) {
    if (!targetsSelectElement(rule.selector)) continue;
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
    ];

    for (const [label, css, kind] of mustCatchCases) {
      const res = collectSelectCssViolations('synthetic.css', css);
      assert.ok(res[kind].length > 0, `CSS 守卫漏检了 [${label}]: ${css}`);
    }

    // 2. 非 <select> 规则与 CSS 变量兜底色不得误报
    const mustAllowCss = [
      `.user-select { background: red; }`,
      `.no-select { background: #fff; }`,
      `.my-select .item { background: #ffffff; }`,
      `.my-select > .dropdown-option { background: white; }`,
      `.card:has(select) { background: #fafafa; }`,
      `*:not(select) { background: #ffffff; }`,
      `.custom-select::before { content: ""; background: #ffffff; }`,
      `select { background-color: var(--bg); }`,
      `select { background-color: var(--bg, #ffffff); }`,
      `select { background-color: #ffffff00; }`, // fully transparent 8-digit hex
    ].join('\n');
    const cleanRes = collectSelectCssViolations('clean.css', mustAllowCss);
    assert.deepEqual(cleanRes.shorthand, []);
    assert.deepEqual(cleanRes.lightBg, []);
  });
});
