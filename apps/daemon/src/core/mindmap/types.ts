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
