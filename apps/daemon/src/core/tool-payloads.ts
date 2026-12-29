import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { ChatMessage } from '@molio/contracts';
import type { SqliteDb } from './db.js';

export function createPayloadTables(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_payloads (
      hash TEXT PRIMARY KEY, data BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tool_payload_refs (
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      hash TEXT NOT NULL REFERENCES tool_payloads(hash),
      PRIMARY KEY(message_id, position)
    );
    CREATE INDEX IF NOT EXISTS tool_payload_hash ON tool_payload_refs(hash);
    CREATE TRIGGER IF NOT EXISTS tool_payload_release AFTER DELETE ON tool_payload_refs BEGIN
      DELETE FROM tool_payloads WHERE hash = old.hash
        AND NOT EXISTS (SELECT 1 FROM tool_payload_refs WHERE hash = old.hash);
    END;
  `);
}

// The references, not the placeholder, establish ownership. A message supplied
// by a client can never read another conversation's output by submitting a hash.
const placeholder = '[Molio: stored output]';

export function storeTools(db: SqliteDb, msg: ChatMessage, write: (json: string | null) => void): void {
  const payloads = new Map<number, string>();
  const tools = (Array.isArray(msg.tools) ? msg.tools : undefined)?.map((tool, i) => {
    if (typeof tool?.result !== 'string' || tool.result.length < 8192) return tool;
    payloads.set(i, tool.result);
    return { ...tool, result: placeholder };
  });
  db.transaction(() => {
    write(tools ? JSON.stringify(tools) : null);
    db.prepare('DELETE FROM tool_payload_refs WHERE message_id = ?').run(msg.id);
    for (const [i, result] of payloads) {
      const bytes = Buffer.from(JSON.stringify(result));
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (!db.prepare('SELECT 1 FROM tool_payloads WHERE hash=?').get(hash)) {
        db.prepare('INSERT INTO tool_payloads VALUES (?,?)').run(hash, gzipSync(bytes, { level: 1 }));
      }
      db.prepare('INSERT INTO tool_payload_refs VALUES (?,?,?)').run(msg.id, i, hash);
    }
  })();
}

export function loadTools(db: SqliteDb, id: string, json: string): ChatMessage['tools'] {
  const tools = JSON.parse(json);
  if (json.includes(placeholder)) {
    const rows = db
      .prepare(
        `SELECT position, data FROM tool_payload_refs JOIN tool_payloads USING(hash)
      WHERE message_id = ?`,
      )
      .iterate(id) as Iterable<{ position: number; data: Buffer }>;
    for (const { position, data } of rows) {
      if (tools[position]?.result === placeholder)
        tools[position].result = JSON.parse(gunzipSync(data).toString());
    }
  }
  return tools;
}
