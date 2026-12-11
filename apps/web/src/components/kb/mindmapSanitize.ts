/**
 * Sanitize a markmap node tree in place (review C2): markmap-lib runs
 * markdown-it with html:true and markmap-view injects node.content via
 * .html() — hostile documents could otherwise run script in the Electron
 * renderer. DOMPurify with the default profile keeps formatting/links and
 * strips script/event handlers/javascript: URLs.
 */
import DOMPurify from 'isomorphic-dompurify';

export interface SanitizableMindmapNode {
  content?: string;
  children?: SanitizableMindmapNode[];
}

export function sanitizeMindmapTree(root: SanitizableMindmapNode): SanitizableMindmapNode {
  if (typeof root.content === 'string') {
    root.content = DOMPurify.sanitize(root.content);
  }
  for (const child of root.children ?? []) {
    sanitizeMindmapTree(child);
  }
  return root;
}
