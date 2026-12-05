import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import {
  openDatabase, closeDatabase, createDesktopConversation, createVault,
  deleteVault, getConversation, upsertMessage, listConversationHistory, setActiveVaultId,
} from '../../src/core/db.js';
import type Database from 'better-sqlite3';

describe('createDesktopConversation vaultId', () => {
  let db: Database.Database;
  let tempDir: string;

  before(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'molio-vault-col-'));
    db = openDatabase(tempDir);
  });

  after(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('writes vaultId when provided', () => {
    const v = createVault(db, 'V', '/tmp/vc-v');
    const c = createDesktopConversation(db, 't', v.id);
    const got = getConversation(db, c.id);
    assert.equal(got?.vaultId, v.id);
    const raw = db.prepare('SELECT vault_id FROM conversations WHERE id = ?').get(c.id) as { vault_id: string | null };
    assert.equal(raw.vault_id, v.id);
  });

  it('writes null vaultId when not provided', () => {
    const c = createDesktopConversation(db, 't2', null);
    assert.equal(getConversation(db, c.id)?.vaultId, null);
    const raw = db.prepare('SELECT vault_id FROM conversations WHERE id = ?').get(c.id) as { vault_id: string | null };
    assert.equal(raw.vault_id, null);
  });

  it('deleting a vault does not cascade-delete its conversations', () => {
    const v = createVault(db, 'Vdel', '/tmp/vc-del');
    const c = createDesktopConversation(db, 't3', v.id);
    upsertMessage(db, c.id, { id: 'vc-m', role: 'user', content: 'hi', timestamp: Date.now() });
    deleteVault(db, v.id);
    // conversation still exists, vault_id now dangles
    const raw = db.prepare('SELECT vault_id FROM conversations WHERE id = ?').get(c.id) as { vault_id: string | null };
    assert.equal(raw.vault_id, v.id); // unchanged — no FK cascade
    // history LEFT JOIN yields vaultName null but item still present
    const page = listConversationHistory(db, { vaultId: v.id });
    assert.equal(page.items.length, 1);
    const item = page.items[0]!;
    assert.equal(item.vaultName, null);
  });

  it('keeps vaults.json snapshot synced for offline @molio/cli', () => {
    const v = createVault(db, 'SnapVault', '/tmp/snap-v', 'snapshot desc');
    setActiveVaultId(db, v.id);
    const snapPath = join(tempDir, 'vaults.json');
    const snap1 = JSON.parse(readFileSync(snapPath, 'utf8')) as {
      activeVaultId: string | null;
      vaults: Array<{ id: string; name: string; description?: string }>;
    };
    assert.equal(snap1.activeVaultId, v.id);
    assert.ok(snap1.vaults.some((item) => item.id === v.id && item.description === 'snapshot desc'));

    deleteVault(db, v.id);
    const snap2 = JSON.parse(readFileSync(snapPath, 'utf8')) as {
      activeVaultId: string | null;
      vaults: Array<{ id: string }>;
    };
    assert.equal(snap2.activeVaultId, null);
    assert.ok(!snap2.vaults.some((item) => item.id === v.id));
  });
});
