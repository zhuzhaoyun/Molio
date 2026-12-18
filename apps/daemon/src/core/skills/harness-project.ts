import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { resolveSkillsSourceDir } from '../skill-installer.js';
import { copyDirSync, hashDir, mirrorDirIfChanged } from './dirsync.js';
import { HARNESS_SKILLS } from './harness-skills.js';
import { getMirrorHash, setMirrorHash } from './mirror-state.js';

// Before baseline tracking, the plugin copied the entire desktop set once.
// Only recognize exact 0.2.6 bundles (LF / CRLF) in marked DSH vaults.
// Never infer ownership from a filename or SKILL.md version alone.
const LEGACY_HASHES: Record<string, string[]> = {
  'wiki-build': ['eebf75c210a0e97b62cd921c99bded7135dddc02a3e46e3e8e98cb5cdae5b612', '5599a9c562ccfe242d7b085b1b3352ad220363ce946d7c8f05077147854d2611'],
  'wiki-ingest': ['f8e5fe42152433ca44ffa5ad1f42c712af65cacdbac216d1820acf754cfade33', 'a3f0eb0de6eeab33e2b100507e3d6b17a30bfdf3309af4b003258e304c8a74a4'],
  'wiki-query': ['93b174870446d83ff0d5949df5fc07f936b4273b62baf8f9c7df3a5ef16f39f0', 'b4a9684598993b05fd7eced67c36a7bdf54b4fa23ae85e2a3432b40f91422b05'],
  'wiki-lint': ['aae47a367bc962b80e1fb0cdda18070e23b55e1562f7e4be979d6c7eede9aa89', '394c2205fd5a9374b68e0b851b7d3b69af1115fc4ac44a48278b943e9aeaaf0f'],
  'wiki-save': ['f588695c8c8e4cf433b9218ebcd67a001ccb79fd54473d0c3460dc9c8fec8c5a', '2002ed493cb6882bed05fce6225a8b209a6474e69ae6451b862a3ae6f949ede0'],
  'docling': ['73667140cf7a3fa14e1c794dfe5f9e44e7fb7186e4f874218b8ac6a606c43409', '9cbf32b7a950a7f983fb75fe472611afe8afb7c432bb9124810f5c9a802f2660'],
  'molio-doctor': ['38b97ad0b3f773a1ab4ce01fdad9b3e32f8fc4789725b3b1f71bf41a32a273c3', '511e5136f2c46fa74d5665bc83316e10f021701f0e5c78c89bbbfc0cc0d69833'],
  'tutor': ['7f5769f2049887d1a153b6aacc7e2517a203a4c5a5ec8c6c180c91253b953aad', 'e9bc59d4549a73d74d37c2a7a9d59e6458fcb8bc196ae9e5efc5b92ef7327d2e'],
  'quiz-generate': ['cabf8e10f8da4fffcdadf63e15ce5fc1ec7e2e89fab125ee4c7d44600735ce55', '17629ca37324f32b18455a0b36a535c7ecd3d3401e4191689479f845765253c2'],
  'quiz-repractice': ['4814bc1022b359eb4cca226bad8ce9d0c68981835ef5906b3233eee1f3b6c29c', '1d5dfd1758d4f4c882ce833c1dae9f191e9fcd391daa7562cac942428553fc85'],
  'rule-sandbox': ['9df2d9e078dedc6367be946d54fdd6bcbd03ee2b57ba952197ebae650d4a306e', 'b2a804702b024b75832e1c836b8bbb96c0e6ce2106673d8ee08eb80e4a66c20a'],
};

function existingHash(dir: string): string | null {
  try {
    return hashDir(dir, { rejectSpecialEntries: true });
  } catch {
    return null;
  }
}

/** Provision complete, editable skill bundles in DSH's project-agents discovery root. */
export function installHarnessProjectSkills(vault: string, db?: Database.Database): void {
  if (!fs.statSync(vault, { throwIfNoEntry: false })?.isDirectory()) return;
  let root = path.resolve(vault);
  for (const segment of ['.agents', 'skills']) {
    root = path.join(root, segment);
    fs.mkdirSync(root, { recursive: true });
    if (!fs.lstatSync(root).isDirectory()) throw new Error('Expected a project directory: ' + root);
  }

  const source = resolveSkillsSourceDir();
  const marker = path.join(path.dirname(root), '.molio-vault');
  const marked = fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile();
  const desktopOwns = (name: string) => fs.existsSync(path.join(vault, '.claude', 'skills', name));
  for (const name of HARNESS_SKILLS) {
    const dest = path.join(root, name);
    // DSH also supports flat <name>.md skills. Preserve both forms of user overrides.
    if (fs.lstatSync(dest + '.md', { throwIfNoEntry: false })) continue;
    const src = path.join(source, name);
    const key = '.agents/' + name;
    const entry = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (entry) {
      if (!marked || !entry.isDirectory()) continue;
      const hash = existingHash(dest);
      if (!hash) continue;
      const baseline = db && getMirrorHash(db, vault, key);
      // A shared desktop mirror can carry custom instructions. Leave it
      // to desktop unless this is an exact pre-tracking DSH bundle.
      const legacy = LEGACY_HASHES[name]?.includes(hash);
      if (!legacy && (desktopOwns(name) || hash !== baseline)) continue;
      const nextHash = hashDir(src);
      if (hash !== nextHash) mirrorDirIfChanged(src, dest);
      if (db && baseline !== nextHash) setMirrorHash(db, vault, key, nextHash);
      continue;
    }
    const stage = fs.mkdtempSync(path.join(path.dirname(root), '.molio-skill-'));
    try {
      copyDirSync(src, stage);
      fs.renameSync(stage, dest);
    } catch (err) {
      if (fs.existsSync(dest)) continue;
      throw err;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
    if (db) setMirrorHash(db, vault, key, hashDir(src));
  }
  if (marked) {
    for (const [name, hashes] of Object.entries(LEGACY_HASHES)) {
      if (HARNESS_SKILLS.includes(name) || desktopOwns(name)) continue;
      const dest = path.join(root, name);
      if (!fs.lstatSync(dest, { throwIfNoEntry: false })?.isDirectory()) continue;
      const hash = existingHash(dest);
      if (hash && hashes.includes(hash)) fs.rmSync(dest, { recursive: true, force: true });
    }
    return;
  }
  try {
    fs.writeFileSync(marker, '', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}
