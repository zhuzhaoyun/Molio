// apps/web/src/utils/diff.ts
// 行级空白 diff —— 产出面板「变更」tab 用的伪 diff 引擎。
// 纯函数，零依赖，便于单测。仅做行级增删，不做词级/字符级（280px dock 里
// 词级过于细碎，行级已足够回答「它动了哪些地方」）。
// Phase 2 之前只覆盖 Edit/MultiEdit 的 old_string→new_string；Write 覆盖整
// 文件替换缺旧内容，由调用方标注占位。

export interface DiffLine {
  type: 'add' | 'del' | 'same';
  text: string;
}

/**
 * 对两段文本做行级 LCS diff。
 * @param oldText 改动前（Edit 的 old_string）
 * @param newText 改动后（Edit 的 new_string）
 * @returns 按出现顺序排列的行序列；只含 add/del 行（same 行剔除，避免刷屏），
 *          靠 type 区分增删。
 */
export function lineDiff(oldText: string, newText: string): DiffLine[] {
  if (oldText === newText) return [];
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const out: DiffLine[] = [];

  // 只为改动窗口建表。任一侧到达公共后缀时，剩余 LCS 长度恰为后缀长度，
  // 因此表内可统一减去这个常数。回溯仍须逐行匹配重复行，不能直接丢弃后缀。
  let start = 0;
  while (start < a.length && a[start] === b[start]) start++;
  let m = a.length;
  let n = b.length;
  while (m > start && n > start && a[m - 1] === b[n - 1]) {
    m--;
    n--;
  }
  const lcs: Uint32Array[] = [];
  for (let i = m; i >= start; i--) {
    const row = new Uint32Array(n - start + 1);
    lcs[i - start] = row;
    if (i === m) continue;
    const below = lcs[i - start + 1];
    for (let j = n - 1; j >= start; j--) {
      const col = j - start;
      row[col] = a[i] === b[j] ? below[col + 1] + 1 : Math.max(below[col], row[col + 1]);
    }
  }

  // 回溯生成 diff
  let i = start;
  let j = start;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (i >= m || j >= n
      ? a.length - i > b.length - j
      : lcs[i - start + 1][j - start] >= lcs[i - start][j - start + 1]) {
      out.push({ type: 'del', text: a[i] });
      i++;
    } else {
      out.push({ type: 'add', text: b[j] });
      j++;
    }
  }
  while (i < a.length) out.push({ type: 'del', text: a[i++] });
  while (j < b.length) out.push({ type: 'add', text: b[j++] });

  return out;
}

/** 是否构成「有效」改动：至少有一条增或删（old/new 逐字相同则无变更可视）。 */
export function hasRealChange(oldText: string, newText: string): boolean {
  return oldText.replace(/\r\n/g, '\n') !== newText.replace(/\r\n/g, '\n');
}

function splitLines(text: string): string[] {
  // 统一 CRLF，保留空行。
  return text.replace(/\r\n/g, '\n').split('\n');
}
