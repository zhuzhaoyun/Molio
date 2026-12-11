export type MindMapErrorCode =
  | 'XMIND_ENCRYPTED'
  | 'XMIND_INVALID'
  | 'XMIND_TOO_LARGE'
  | 'UNSUPPORTED_FORMAT';

export class MindMapParseError extends Error {
  readonly code: MindMapErrorCode;

  constructor(code: MindMapErrorCode, message: string) {
    super(message);
    this.name = 'MindMapParseError';
    this.code = code;
  }
}

/**
 * Thrown when a write path targets a mind-map file. Mind-map source files are
 * user assets owned by XMind — Molio reads and indexes them but never writes,
 * so a text write (append/save/create) must not silently replace the binary.
 */
export class MindMapProtectedError extends Error {
  readonly code = 'MINDMAP_READONLY' as const;

  constructor(relPath: string) {
    super(`Mind map files are read-only in Molio (edit in XMind instead): ${relPath}`);
    this.name = 'MindMapProtectedError';
  }
}

export interface MindMapNode {
  title: string;
  notes?: string;
  labels?: string[];
  callouts?: string[];
  summaries?: string[];
  children: MindMapNode[];
}

export interface MindMapSheet {
  title: string;
  root: MindMapNode;
  detached?: MindMapNode[];
}

export interface MindMapDocument {
  format: 'xmind-json' | 'xmind-xml';
  sheets: MindMapSheet[];
}
