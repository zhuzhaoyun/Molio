// Only the trusted main process constructs a manifest. The renderer and model
// may suggest relative paths, never trusted file counts, hashes or native paths.
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const key = (name) => name.normalize('NFC').toLowerCase();
const MAX_ENTRIES = 5000;
const MAX_BYTES = 256 * 1024 ** 2;
const MAX_TEXT = 2 * 1024 ** 2;
const reserved = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const control =
  /^(?:external|node_modules|AGENTS\.md|CLAUDE\.md|desktop\.ini|autorun\.inf|package\.json|manifest\.webmanifest|startup|AppData|Windows|ProgramData)$/i;

export function checkedPath(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 2048 ||
    /[<>:"\\|?*\x00-\x1f\x7f~\u202a-\u202e\u2066-\u2069]/u.test(value) ||
    value
      .split('/')
      .some((s) => !s || s.startsWith('.') || /[ .]$/.test(s) || control.test(s) || reserved.test(s))
  ) {
    throw new Error('不支持该路径。请使用知识库内的普通文件或目录。');
  }
  return value;
}

export async function checkRoot(root) {
  if (!path.isAbsolute(root) || root === path.parse(root).root || /^[/\\]{2}/.test(root)) {
    throw new Error('仅支持本机知识库目录，网络共享保持只读。');
  }
  const real = await fs.realpath(root);
  if (key(path.resolve(root)) !== key(real)) throw new Error('知识库根目录不能是链接。');
  const st = await fs.lstat(root, { bigint: true });
  if (!st.isDirectory() || !st.ino) throw new Error('无法确认目录身份。');
  if (process.platform === 'win32') {
    // UNC checks alone miss mapped shares. No user strings are interpolated
    // until the drive letter has been reduced to exactly one ASCII character.
    const drive = /^([a-z]):\\/i.exec(real)?.[1];
    if (!drive) throw new Error('无法核实本地磁盘。');
    const { stdout } = await promisify(execFile)(
      path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$d=[System.IO.DriveInfo]::new('${drive}'); if ($d.DriveType -eq 'Fixed' -and $d.DriveFormat -eq 'NTFS') { 'ok' }`,
      ],
      { windowsHide: true, timeout: 5000 },
    );
    if (stdout.trim() !== 'ok') throw new Error('当前仅支持本机固定 NTFS 磁盘。');
  } else if (process.platform === 'darwin') {
    // Darwin's numeric statfs type varies across systems. Ask df to filter
    // this exact path by filesystem name and require a local disk device.
    const { stdout } = await promisify(execFile)('/bin/df', ['-P', '-t', 'apfs', real], {
      timeout: 5000,
      env: { LC_ALL: 'C' },
    }).catch(() => ({ stdout: '' }));
    if (!/^\/dev\/disk\d+(?:s\d+)*\s/m.test(stdout)) throw new Error('当前仅支持本机 APFS 磁盘。');
  } else if (![0xef53, 0x794c7630, 0x9123683e, 0x1021994].includes((await fs.statfs(root)).type)) {
    throw new Error('无法确认本地文件系统。');
  }
  return identity(st);
}

export const identity = (st) => `${st.dev}:${st.ino}`;

export async function inspect(root, name, missing = false) {
  const parts = checkedPath(name).split('/');
  const base = await fs.lstat(root, { bigint: true });
  if (!base.isDirectory()) throw new Error('根目录已更改。');
  let abs = root;
  const chain = [identity(base)];
  for (let i = 0; i < parts.length; i++) {
    abs = path.join(abs, parts[i]);
    const last = i === parts.length - 1;
    let st;
    try {
      st = await fs.lstat(abs, { bigint: true });
    } catch (e) {
      if (last && missing && e.code === 'ENOENT') return { abs, chain, missing: true };
      throw e;
    }
    if (
      st.dev !== base.dev ||
      !st.ino ||
      st.isSymbolicLink() ||
      (!st.isDirectory() && !(last && st.isFile() && st.nlink === 1n))
    ) {
      throw new Error(`检测到链接、挂载或特殊文件，已停止：${name}`);
    }
    chain.push(identity(st));
    if (last) {
      if (key(await fs.realpath(abs)) !== key(abs)) throw new Error('文件路径发生重定向。');
      if (st.isDirectory()) return { abs, chain, directory: true };
      if (st.size > BigInt(MAX_BYTES)) throw new Error('单个文件过大，已保持原样。');
      const handle = await fs.open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const actual = await handle.stat({ bigint: true });
        if (identity(actual) !== identity(st) || actual.nlink !== 1n) throw new Error('文件身份已更改。');
        const data = await handle.readFile();
        if (data.length !== Number(st.size)) throw new Error('读取期间文件发生变化。');
        return { abs, chain, data, hash: digest(data), mode: Number(st.mode & 0o777n) };
      } finally {
        await handle.close();
      }
    }
  }
}

export async function buildManifest(root, operations) {
  if (!Array.isArray(operations) || !operations.length || operations.length > 500)
    throw new Error('请核对草稿，单次最多 500 项操作。');
  const claims = [];
  const groups = [];
  let bytes = 0,
    entries = 0;
  function claim(name) {
    const p = key(checkedPath(name));
    if (claims.some((c) => c === p || c.startsWith(p + '/') || p.startsWith(c + '/'))) {
      throw new Error('清单含重复或相互重叠的路径。');
    }
    claims.push(p);
  }
  for (const item of operations) {
    if (!item || !['write', 'move', 'remove'].includes(item.op))
      throw new Error('仅支持保存、移动或移入恢复区。');
    claim(item.path);
    const group = { op: item.op, path: item.path, files: [], bytes: 0, steps: [] };
    if (item.op === 'move') {
      claim(item.to);
      if (path.extname(item.path) !== path.extname(item.to)) throw new Error('移动文件不能更改文件类型。');
      group.to = item.to;
    }
    if (item.op === 'write') {
      if (
        !/\.(?:md|txt|csv|tsv|json)$/i.test(item.path) ||
        typeof item.content !== 'string' ||
        Buffer.byteLength(item.content) > MAX_TEXT
      )
        throw new Error('只支持 2 MiB 以内的文本草稿。');
      group.after = item.content;
    }
    async function visit(name) {
      if (++entries > MAX_ENTRIES) throw new Error('目录项目过多，请拆分核对。');
      const src = await inspect(root, name, item.op === 'write');
      if (src.directory) {
        if (item.op !== 'remove') throw new Error('只支持移动单个文件。');
        group.directory = true;
        (group.directories ??= []).push(name);
        for (const child of (await fs.readdir(src.abs)).sort()) await visit(name + '/' + child);
        group.steps.push({ name, chain: src.chain, directory: true });
        return;
      }
      const step = { name, chain: src.chain, hash: src.hash, mode: src.mode };
      if (item.op === 'write') {
        if (src.missing) group.op = 'create';
        else {
          if (src.data.length > MAX_TEXT) throw new Error('原文件过大，无法展示完整预览。');
          group.before = new TextDecoder('utf-8', { fatal: true }).decode(src.data);
        }
        step.after = digest(item.content);
      } else if (item.op === 'move') {
        const dest = await inspect(root, item.to, true);
        if (!dest.missing) throw new Error('移动目标已存在。');
        step.to = item.to;
        step.targetChain = dest.chain;
      }
      group.bytes += src.data?.length ?? Buffer.byteLength(item.content);
      bytes += (src.data?.length ?? 0) + (item.op === 'write' ? Buffer.byteLength(item.content) : 0);
      if (bytes > MAX_BYTES) throw new Error('单批变更超过 256 MiB，请拆分处理。');
      group.files.push(name);
      group.steps.push(step);
    }
    await visit(item.path);
    groups.push(group);
  }
  return groups;
}
