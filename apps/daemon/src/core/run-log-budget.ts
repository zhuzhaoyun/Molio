import type { BufferedEvent } from '../types.js';

export const LOG_BUDGET = 200 * 1024 * 1024;
const RUN_LIMIT = 16 * 1024 * 1024;

// Limits apply only to diagnostic copies. SSE, conversation history and
// recovery records always receive the original event.
export function diagnosticLine(record: BufferedEvent, written: number): string {
  if (written >= RUN_LIMIT) return '';
  let line = JSON.stringify(record) + '\n';
  const size = Buffer.byteLength(line);
  if (size > 32 * 1024) {
    line = JSON.stringify({ ...record, data: { omittedBytes: size } }) + '\n';
  }
  return written + Buffer.byteLength(line) > RUN_LIMIT ? '' : line;
}
