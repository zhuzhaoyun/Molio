// Propose replacements only for the latest dictation. Never edit a draft or
// feed guesses back into the recognizer. Each click accepts one occurrence.
export type VoiceSuggestion = { index: number; from: string; to: string };

const products: [RegExp, string][] = [
  [/(?:毛里o|mo里[欧o]|猫io)/giu, 'Molio'],
  [/codeex/giu, 'Codex'],
  [/cloth?\s*code/giu, 'Claude Code'],
  [/cha(?:s)?\s*gpt/giu, 'ChatGPT'],
  [/obidian/giu, 'Obsidian'],
];

export function voiceSuggestions(text: string): VoiceSuggestion[] {
  const items: VoiceSuggestion[] = [];
  // Require task context in the same clause and skip paths, identifiers and literals.
  for (const clause of text.matchAll(/[^。！？；\n]+/gu)) {
    const part = clause[0];
    if (/`|https?:\/\//i.test(part)) continue;
    if (/整理|清单|会议|任务|列出|优先级|提醒|添加|生成/.test(part)) {
      for (const m of part.matchAll(/代办(事项|清单|任务)/g)) {
        items.push({ index: clause.index + m.index, from: m[0], to: '待办' + m[1] });
      }
    }
    for (const m of part.matchAll(/(?:不要|别|无需|保留)[^，,]{1,18}?[，,]?\s*(之(?:修改|调整|保留|输出|列出|删除|更改))/g)) {
      const from = m[1];
      items.push({ index: clause.index + m.index + m[0].length - from.length, from, to: '只' + from.slice(1) });
    }
    if (!/使用|用|打开|导入|导出|笔记|知识库|同步|产品|项目|代码|比较|对比|文档|配置|模型|插件|链接|安装|功能|检查|助手|回答/.test(part)) continue;
    for (const [pattern, to] of products) {
      for (const m of part.matchAll(pattern)) {
        const before = part[m.index - 1] ?? '';
        const after = part[m.index + m[0].length] ?? '';
        if (/[a-z0-9_@./\\-]/i.test(before + after)) continue;
        items.push({ index: clause.index + m.index, from: m[0], to });
      }
    }
  }
  return items.sort((a, b) => a.index - b.index);
}
