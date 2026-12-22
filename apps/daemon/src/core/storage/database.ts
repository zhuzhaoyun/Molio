import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as next } from 'node:timers/promises';
import type { SqliteDb } from '../db.js';
import { freeBytes, type Sweep } from './files.js';

const MiB = 1024 ** 2;

export function reusable(db: SqliteDb) {
  const page = Number(db.pragma('page_size', { simple: true }));
  return page * Number(db.pragma('freelist_count', { simple: true }));
}

// VACUUM can reassign implicit rowids. Keep every paired FTS id explicit
// before converting an older file to incremental reclamation.
function pinStateRowids(db: SqliteDb) {
  // table_info omits generated columns. A legacy rewrite must preserve those too.
  const columns = db.pragma('table_xinfo(vault_files_state)') as { name: string }[];
  if (columns.some((c) => c.name === 'rowid')) return;
  if (
    columns.map((c) => c.name).join(',') !== 'vault_id,file_path,mtime,size,parser_rev' ||
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE tbl_name='vault_files_state' AND type IN ('trigger','index') AND sql IS NOT NULL",
      )
      .get()
  )
    throw Error('Unexpected index schema');
  db.transaction(() =>
    db.exec(`
    CREATE TABLE storage_state_new (
      rowid INTEGER PRIMARY KEY, vault_id TEXT NOT NULL, file_path TEXT NOT NULL,
      mtime INTEGER NOT NULL, size INTEGER NOT NULL, parser_rev INTEGER NOT NULL DEFAULT 0,
      UNIQUE(vault_id,file_path)
    );
    INSERT INTO storage_state_new SELECT rowid,vault_id,file_path,mtime,size,parser_rev FROM vault_files_state;
    DROP TABLE vault_files_state;
    ALTER TABLE storage_state_new RENAME TO vault_files_state;
  `),
  )();
}

export async function reclaimDatabase(db: SqliteDb, sweep: Sweep, manual: boolean, busy: () => boolean) {
  const idle = () => sweep.enabled() && !busy();
  if (!idle()) return;
  // Old releases removed the vault but left behind its embeddings.
  const prune = db.prepare(`DELETE FROM vault_files_vec WHERE rowid IN
    (SELECT rowid FROM vault_files_vec WHERE vault_id NOT IN (SELECT id FROM vaults) LIMIT 512)`);
  while (idle() && prune.run().changes === 512) await next();
  if (!idle()) return;
  const unused = reusable(db);
  if (!unused || (!manual && unused < 64 * MiB)) return;
  const footprint = () =>
    fs.statSync(db.name).size + (fs.statSync(db.name + '-wal', { throwIfNoEntry: false })?.size ?? 0);
  const size = footprint();
  const mode = db.pragma('auto_vacuum', { simple: true });
  if (mode === 0) {
    // A full rewrite always requires a separate manual confirmation.
    if (!manual) return;
    const available = await freeBytes(path.dirname(db.name));
    if (!idle() || available === null || available < size * 2 + 1024 * MiB) {
      sweep.failed++;
      return;
    }
    pinStateRowids(db);
    db.exec('PRAGMA auto_vacuum=INCREMENTAL; VACUUM');
  } else if (mode === 2) {
    // Bound a maintenance turn to 256 MiB at the default page size.
    for (let i = 0; i < 256 && idle() && reusable(db); i++) {
      db.exec('PRAGMA incremental_vacuum(256)');
      await next();
    }
  }
  if (!idle()) return;
  const checkpoint = db.pragma('wal_checkpoint(PASSIVE)') as { log: number; checkpointed: number }[];
  if (checkpoint[0]?.log === checkpoint[0]?.checkpointed) db.pragma('wal_checkpoint(TRUNCATE)');
  sweep.bytes += Math.max(0, size - footprint());
}
