import { scanFences } from '@molio/contracts';
import { openUIAvailable } from '../../utils/openUIEnabled';
import { MAX_SANDBOX_RAW_CHARS, parseRuleSandbox, type ParseRuleSandboxResult } from '../../utils/ruleSandbox';
import { parseViews, type CalculationViews } from '../../utils/calculationViews';

export { openUIAvailable };

export type ChatSandbox = ParseRuleSandboxResult & { group?: CalculationViews };

// Keep parsing independent of the live preference so switching off does not
// turn a collection into a single calculator or change message slot identity.
export function parseChatSandbox(raw: string): ChatSandbox {
  if (openUIAvailable && raw.length <= MAX_SANDBOX_RAW_CHARS && raw.includes('"views"')) {
    try {
      const data: unknown = JSON.parse(raw);
      if (data && typeof data === 'object' && 'views' in data && 'template' in data && data.template === 'calculation') {
        const group = parseViews(data);
        return group ? { ok: true, group, sandbox: group.models[0], invalidVerdicts: [] }
          : { ok: false, error: 'invalid linked calculations' };
      }
    } catch {
      return { ok: false, error: 'invalid linked calculations' };
    }
  }
  return parseRuleSandbox(raw);
}

/** Extract only top-level OpenUI blocks with Molio's existing fence scanner.
 * Keep one stable React slot when a block moves from live work to the answer. */
export function detachOpenUI(text: string) {
  const fences = openUIAvailable && text.includes('```openui') ? scanFences(text) : [];
  const blocks = fences.filter(f => f.lang === 'openui');
  if (!blocks.length) return { text, blocks };
  let rest = '', start = 0;
  for (const block of blocks) {
    rest += text.slice(start, block.openStart);
    start = block.blockEnd;
  }
  // Require an explicit slot and a single adjacent rule. Do not merge by
  // topic, file name or position alone. The lazy renderer validates the AST.
  const [rule, panel] = fences;
  const adjacent = fences.length === 2 && rule.lang === 'rule-sandbox' && rule.complete &&
    panel.lang === 'openui' && !text.slice(rule.blockEnd, panel.openStart).trim();
  const paired = adjacent && panel.complete && /\bCalculation\s*\(\s*\)/.test(panel.body);
  return { text: (rest + text.slice(start)).trim(), blocks, paired, pending: adjacent && !panel.complete };
}
