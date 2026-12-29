import type { ToolEvent } from '../../hooks/useChatCore.ts';
import { groupInlineSources } from '../../utils/inlineSources.ts';
import { writeKey } from '../../utils/toolRefs.ts';
import { parseSources } from '../../utils/ruleSandbox.ts';

type Receipts = Map<string, { result: string; direct: boolean }[]>;

// Only use this answer's completed document reads. A search for a directory,
// a failed tool, a previous answer or the card's own Source is not a receipt.
export function readDocuments(tools?: ToolEvent[], vaultPath?: string) {
  const byPath: Receipts = new Map();
  for (const tool of tools ?? []) {
    if (tool.isError || tool.status !== 'done' || typeof tool.result !== 'string' || !tool.result.trim() ||
        (tool.name !== 'Read' && tool.name !== 'Bash')) continue;
    if (tool.name === 'Bash') {
      // The ordinary source list is a navigation aid, not an execution log.
      // A command can switch directories or mention branches it never took.
      const input = tool.input;
      const command = typeof input === 'string' ? input : (input as { command?: unknown } | null)?.command;
      if (typeof command !== 'string' || /\|\||(?:^|[\s"';&|])(?:cd|pushd|popd|for|if|case|while|until)\s/.test(command)) continue;
    }
    for (const { kind, path, navigable, bucket } of groupInlineSources([tool], { vaultPath }).ordered) {
      // The navigation chips group plain text with media. Accept .txt reads
      // for evidence without admitting other media, metadata or outside paths.
      if (bucket && !(bucket === 'media' && /\.txt$/i.test(path))) continue;
      if (kind !== 'file' || !navigable || !parseSources([{ path }])) continue;
      const seen = byPath.get(path) ?? [];
      seen.push({ result: tool.result, direct: tool.name === 'Read' });
      byPath.set(path, seen);
    }
  }
  return byPath;
}

export type SourceStatus = 'read' | 'quoted' | 'unconfirmed';

// One command can return several files. Match each quote against both the
// recorded response and the exact current document before claiming a match.
export async function checkDocument(path: string, quotes: string[], receipts: Receipts,
  lookup: (path: string, withText: boolean) => Promise<{ path: string; content?: string } | null>,
): Promise<SourceStatus> {
  const key = writeKey(path);
  const records = receipts.get(key);
  if (!records || quotes.some(q => !records.some(r => r.result.includes(q)))) return 'unconfirmed';
  try {
    const direct = records.some(r => r.direct);
    const document = await lookup(key, !!quotes.length || !direct);
    if (document?.path !== key) return 'unconfirmed';
    if (quotes.length) return quotes.every(q => document.content?.includes(q)) ? 'quoted' : 'unconfirmed';
    // With no explicit quote, shell output needs the actual document. Keep
    // truncated output unconfirmed. A direct Read already identifies its file.
    const content = document.content?.trim();
    return direct || (content && records.some(r => r.result.includes(content))) ? 'read' : 'unconfirmed';
  } catch {
    return 'unconfirmed';
  }
}
