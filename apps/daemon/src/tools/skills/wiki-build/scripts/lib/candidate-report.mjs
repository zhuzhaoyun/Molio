import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { baseDir, workspace, recordGenerated } from './workspace.mjs';

const REPORT = 'linkpass-candidates.json';
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function assertDirectory(dir, create) {
  if (create && !stat(dir)) fs.mkdirSync(dir);
  if (!stat(dir)?.isDirectory()) throw Error('Missing or linked report directory: ' + dir);
}

function assertRegular(file) {
  const info = stat(file);
  if (info && (!info.isFile() || info.nlink !== 1)) throw Error('Unsafe report or metadata file: ' + file);
  return info;
}

// Do not replace hand-written JSON (including annotated reports). Keep the
// original two-field format outside managed builds. A job owns only its report.
function serialize(job, candidates) {
  return JSON.stringify({ job, cjkGuardSkipped: candidates.length, candidates }, null, 2);
}

function assertReport(file, job) {
  const text = fs.readFileSync(file, 'utf8');
  const { candidates } = JSON.parse(text);
  const valid = Array.isArray(candidates) && candidates.every(entry =>
    entry && Object.keys(entry).length === 4 &&
    ['file', 'surface', 'target', 'context'].every(k => typeof entry[k] === 'string') &&
    entry.file.startsWith('wiki/'));
  if (!valid || serialize(job, candidates) !== text) {
    throw Error('Refusing to overwrite an unrecognized report: ' + file);
  }
}

// Validate before the first Wiki edit, then recheck before publishing. Never
// create an arbitrary folder from --candidates, including on an empty vault.
export function prepareCandidateReport(vault, { candidates, aliases, batches }) {
  const file = path.resolve(candidates);
  const dir = path.dirname(file);
  const base = baseDir(vault);
  const managed = dir !== base;
  const name = path.basename(file);
  if (name !== REPORT && (managed || name !== 'lint-' + REPORT)) throw Error('Unexpected report name');
  if (managed && path.dirname(dir) !== path.join(base, 'jobs')) throw Error('Unexpected report directory');
  const job = managed ? path.basename(dir) : undefined;

  function check(create) {
    assertDirectory(path.dirname(base), create && !managed);
    assertDirectory(base, create && !managed);
    if (managed) {
      assertDirectory(path.join(base, 'jobs'));
      assertDirectory(dir);
      assertRegular(path.join(base, 'LOCK'));
      if (workspace(vault) !== dir) throw Error('Not the active build workspace');
      const manifest = path.join(dir, 'generated.jsonl');
      if (assertRegular(manifest)) fs.accessSync(manifest, fs.constants.W_OK);
    }
    fs.accessSync(dir, fs.constants.W_OK);
    const info = assertRegular(file);
    for (const input of [aliases, batches]) {
      if (!input) continue;
      const source = fs.statSync(input, { throwIfNoEntry: false });
      if (file === path.resolve(input) || (info && source && info.dev === source.dev && info.ino === source.ino)) {
        throw Error('Report path is also an input');
      }
    }
    return info;
  }

  const before = check(true);
  if (before) assertReport(file, job);
  return entries => {
    const unchanged = () => {
      const now = check(false);
      if (['dev', 'ino', 'size', 'ctimeMs', 'mtimeMs'].some(k => before?.[k] !== now?.[k])) {
        throw Error('Candidate report changed during scan: ' + file);
      }
    };
    unchanged();
    const tmp = path.join(dir, '.' + REPORT + '.' + randomUUID() + '.tmp');
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(fd, serialize(job, entries));
      } finally {
        fs.closeSync(fd);
      }
      unchanged();
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    if (managed) recordGenerated(vault, [file]);
  };
}
