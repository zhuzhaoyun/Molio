import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase, closeDatabase } from '../../../src/core/db.js';
import { hashDir } from '../../../src/core/skills/dirsync.js';
import { getMirrorHash, setMirrorHash } from '../../../src/core/skills/mirror-state.js';
import { installHarnessProjectSkills } from '../../../src/core/skills/harness-project.js';
import { resolveSkillsSourceDir } from '../../../src/core/skill-installer.js';

test('DSH skills install inside the registered vault and respect existing project skills', t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-dsh-project-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const vault = path.join(project, 'vault');
  fs.mkdirSync(vault);
  fs.writeFileSync(path.join(project, '.git'), 'gitdir: ../worktrees/test');
  const root = path.join(vault, '.agents', 'skills');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'wiki-query.md'), 'local override');
  installHarnessProjectSkills(vault);
  assert.ok(fs.existsSync(path.join(root, 'wiki-build/scripts/deadcheck.mjs')));
  const build = path.join(root, 'wiki-build/SKILL.md');
  fs.writeFileSync(build, 'project edits');
  installHarnessProjectSkills(vault);
  assert.equal(fs.readFileSync(build, 'utf8'), 'project edits');
  assert.ok(!fs.existsSync(path.join(root, 'wiki-query')));
  assert.equal(fs.readFileSync(path.join(root, 'wiki-query.md'), 'utf8'), 'local override');
  assert.ok(!fs.existsSync(path.join(project, '.agents')));
  assert.ok(fs.existsSync(path.join(vault, '.agents/.molio-vault')));
  assert.deepEqual(fs.readdirSync(root).sort(), [
    'molio-doc', 'wechat-article-extractor', 'wiki-build', 'wiki-ingest', 'wiki-lint', 'wiki-query.md', 'wiki-save',
  ]);
  assert.ok(!fs.existsSync(path.join(vault, '.claude')));
  assert.ok(!fs.existsSync(path.join(vault, 'AGENTS.md')));
});

test('DSH upgrades only intact old bundles, preserving local edits and shared desktop skills', t => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-dsh-upgrade-'));
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
  const root = path.join(vault, '.agents', 'skills');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(vault, '.agents', '.molio-vault'), '');
  const src = resolveSkillsSourceDir();
  for (const slug of ['quiz-generate', 'quiz-repractice', 'tutor']) {
    fs.cpSync(path.join(src, slug), path.join(root, slug), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'tutor', 'my-notes.md'), 'custom');
  fs.mkdirSync(path.join(vault, '.claude', 'skills', 'quiz-repractice'), { recursive: true });
  installHarnessProjectSkills(vault);
  assert.ok(!fs.existsSync(path.join(root, 'quiz-generate')));
  assert.equal(fs.readFileSync(path.join(root, 'tutor', 'my-notes.md'), 'utf8'), 'custom');
  assert.ok(fs.existsSync(path.join(root, 'quiz-repractice', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(root, 'molio-doc', 'SKILL.md')));
});

test('DSH refreshes tracked bundles only until a user customizes them', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-dsh-mirror-'));
  const vault = path.join(tmp, 'vault');
  fs.mkdirSync(vault);
  const db = openDatabase(tmp);
  t.after(() => {
    closeDatabase();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  installHarnessProjectSkills(vault, db);
  const dir = path.join(vault, '.agents', 'skills', 'wiki-ingest');
  const md = path.join(dir, 'SKILL.md');
  const current = fs.readFileSync(md, 'utf8');
  const key = '.agents/wiki-ingest';
  assert.equal(getMirrorHash(db, vault, key), hashDir(dir));
  fs.writeFileSync(md, 'prior version');
  setMirrorHash(db, vault, key, hashDir(dir));
  installHarnessProjectSkills(vault, db);
  assert.equal(fs.readFileSync(md, 'utf8'), current);
  assert.equal(getMirrorHash(db, vault, key), hashDir(dir));
  fs.writeFileSync(md, 'user customization');
  installHarnessProjectSkills(vault, db);
  assert.equal(fs.readFileSync(md, 'utf8'), 'user customization');
});
