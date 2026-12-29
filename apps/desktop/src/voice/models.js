import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const revision =
  'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07';
const sense = (name) =>
  ['hf-mirror.com', 'huggingface.co'].map((host) => 'https://' + host + '/' + revision + '/' + name);
const manifest = [
  {
    name: 'tokens.txt',
    bundled: new URL('./assets/tokens.txt', import.meta.url),
    size: 315894,
    sha: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
    urls: sense('tokens.txt'),
  },
  {
    name: 'silero_vad.onnx',
    bundled: new URL('./assets/silero_vad.onnx', import.meta.url),
    size: 2327524,
    sha: '2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f',
    urls: [
      'https://cdn.jsdelivr.net/gh/snakers4/silero-vad@v5.1.2/src/silero_vad/data/silero_vad.onnx',
      'https://raw.githubusercontent.com/snakers4/silero-vad/v5.1.2/src/silero_vad/data/silero_vad.onnx',
    ],
  },
  {
    name: 'model.int8.onnx',
    size: 239233841,
    sha: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
    urls: [
      'https://molio-releases.oss-cn-guangzhou.aliyuncs.com/models/voice/sensevoice-20240717-v1/model.int8.onnx',
      ...sense('model.int8.onnx'),
    ],
  },
];

async function matches(path, file) {
  if ((await stat(path).catch(() => null))?.size !== file.size) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex') === file.sha;
}

async function downloadFile(path, file, request, signal, update) {
  if (await matches(path, file)) return;
  const part = path + '.part';
  // A quit between the last write and the rename leaves a complete .part.
  if (await matches(part, file)) {
    signal.throwIfAborted();
    await rename(part, path);
    return;
  }
  // Small assets live inside app.asar. Verify before touching a resumable
  // partial, and keep the original mirrors for older/incomplete packages.
  if (file.bundled) {
    const data = await readFile(file.bundled).catch(() => null);
    signal.throwIfAborted();
    if (data?.length === file.size && createHash('sha256').update(data).digest('hex') === file.sha) {
      await writeFile(part, data, { signal });
      signal.throwIfAborted();
      await rename(part, path);
      return;
    }
  }
  for (const url of file.urls) {
    signal.throwIfAborted();
    const attempt = new AbortController();
    const abort = AbortSignal.any([signal, attempt.signal]);
    let timeout;
    const reset = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => attempt.abort(), 30000);
    };
    try {
      let offset = (await stat(part).catch(() => null))?.size ?? 0;
      if (offset >= file.size) offset = 0;
      update(offset);
      reset();
      const response = await request(url, {
        signal: abort,
        headers: offset ? { Range: 'bytes=' + offset + '-' } : {},
      });
      if (response.status === 200) offset = 0;
      else if (
        response.status !== 206 ||
        response.headers.get('content-range') !==
          'bytes ' + offset + '-' + (file.size - 1) + '/' + file.size
      )
        throw new Error('RANGE');
      update(offset);
      if (!response.body) throw new Error('TRUNCATED');
      // Abort the reader itself, including a stalled body after headers arrived.
      const source = Readable.fromWeb(response.body, { signal: abort });
      const output = createWriteStream(part, { flags: offset ? 'a' : 'w' });
      await pipeline(
        source,
        async function* (chunks) {
          for await (const chunk of chunks) {
            reset();
            offset += chunk.length;
            if (offset > file.size) throw new Error('SIZE');
            update(offset);
            yield chunk;
          }
        },
        output,
        { signal: abort },
      );
      clearTimeout(timeout);
      if (offset !== file.size) throw new Error('TRUNCATED');
      if (!(await matches(part, file))) {
        await rm(part, { force: true });
        throw new Error('HASH');
      }
      signal.throwIfAborted();
      await rename(part, path);
      return;
    } catch (error) {
      if (signal.aborted || isDiskError(error)) throw error;
      if (url === file.urls.at(-1)) throw attempt.signal.aborted ? new Error('TIMEOUT') : error;
    } finally {
      clearTimeout(timeout);
      attempt.abort();
    }
  }
}

function isDiskError(error) {
  return ['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS', 'EIO', 'ENOTDIR', 'EISDIR'].includes(error?.code);
}

function reason(error) {
  if (['ENOSPC', 'EDQUOT'].includes(error?.code)) return 'space';
  if (isDiskError(error)) return 'disk';
  if (error?.message === 'HASH' || error?.message === 'SIZE') return 'integrity';
  if (error?.message === 'TIMEOUT') return 'timeout';
  return 'network';
}

// The marker records user intent, never a trusted byte count or an arbitrary
// URL. Reconstruct progress from the manifest and the actual files on disk.
export function createVoiceModels(dir, files = manifest, request = fetch) {
  const total = files.reduce((sum, f) => sum + f.size, 0);
  const marker = join(dir, 'download.json');
  const verified = new Map();
  const listeners = new Set();
  let state = 'missing', bytes = 0, error = null;
  let job, controller, closing = false;
  let lastUpdate = 0;

  function snapshot() {
    const progress = state === 'ready' ? 100 : Math.min(99, Math.floor(100 * bytes / total));
    return { state, progress, bytes, total, error };
  }

  function publish() {
    lastUpdate = Date.now();
    for (const listener of listeners) {
      try { listener(snapshot()); } catch { /* A closed renderer cannot fail the transfer. */ }
    }
  }

  async function remember(intent) {
    if (!intent) return rm(marker, { force: true });
    await mkdir(dir, { recursive: true });
    await writeFile(marker + '.tmp', JSON.stringify({ intent, error }));
    await rename(marker + '.tmp', marker);
  }

  async function available(file) {
    const path = join(dir, file.name);
    const info = await stat(path).catch(() => null);
    if (info?.size !== file.size) return false;
    const stamp = [info.ino, info.ctimeMs, info.mtimeMs].join('-');
    if (verified.get(path) === stamp) return true;
    if (!(await matches(path, file))) return false;
    verified.set(path, stamp);
    return true;
  }

  async function inspect() {
    let complete = true, saved = 0;
    for (const file of files) {
      if (await available(file)) saved += file.size;
      else {
        complete = false;
        const part = await stat(join(dir, file.name + '.part')).catch(() => null);
        if (part?.isFile() && part.size <= file.size) saved += part.size;
      }
    }
    bytes = saved;
    if (complete) {
      state = 'ready';
      error = null;
    } else if (state !== 'failed' && state !== 'paused') {
      state = saved ? 'paused' : 'missing';
    }
  }

  async function install(signal) {
    const disk = await fs.statfs(dir).catch(() => null);
    if (disk && disk.bavail * disk.bsize < 1024 ** 3) {
      throw Object.assign(new Error('Low disk space'), { code: 'ENOSPC' });
    }
    let done = 0;
    for (const file of files) {
      signal.throwIfAborted();
      await downloadFile(join(dir, file.name), file, request, signal, (offset) => {
        bytes = done + offset;
        if (Date.now() - lastUpdate >= 250) publish();
      });
      done += file.size;
      bytes = done;
    }
  }

  // Commands are serialized, but the transfer itself runs outside the queue.
  // A pause can therefore interrupt a stalled request. Quit keeps "running".
  async function start() {
    if (closing || job || state === 'ready') return;
    error = null;
    try {
      await remember('running');
    } catch (err) {
      state = 'failed';
      error = reason(err);
      publish();
      return;
    }
    if (closing) return;
    state = 'downloading';
    controller = new AbortController();
    const signal = controller.signal;
    job = (async () => {
      try {
        await install(signal);
        state = 'ready';
        bytes = total;
        await remember(null).catch(() => {});
      } catch (err) {
        state = signal.aborted ? 'paused' : 'failed';
        error = signal.aborted ? null : reason(err);
        if (!closing) {
          // Remove the running marker first, even if a full disk prevents
          // writing a replacement. Orphaned parts never trigger auto-resume.
          await remember(null).catch(() => {});
          await remember(state).catch(() => {});
        }
        await inspect().catch(() => { error = 'disk'; state = 'failed'; });
      } finally {
        job = controller = undefined;
        publish();
      }
    })();
    publish();
  }

  async function restore() {
    const saved = await readFile(marker, 'utf8').then(JSON.parse).catch(() => null);
    if (!saved) return;
    if (saved.intent === 'paused' || saved.intent === 'failed') {
      state = saved.intent;
      error = ['space', 'disk', 'integrity', 'network', 'timeout'].includes(saved.error) ? saved.error : null;
    }
    await inspect();
    if (state === 'ready') await remember(null).catch(() => {});
    else if (saved.intent === 'running') await start();
  }

  let queue = restore().catch(() => { state = 'failed'; error = 'disk'; });
  function serialize(action) {
    const next = queue.then(async () => {
      // A terminal result is visible only after its marker and byte count
      // have settled. Otherwise an immediate retry could see the old job.
      if (job && state !== 'downloading') await job;
      return action();
    });
    queue = next.catch(() => {});
    return next;
  }

  const status = () => serialize(async () => {
    if (!job) await inspect().catch(() => { error = 'disk'; state = 'failed'; });
    return snapshot();
  });

  const download = () => serialize(async () => {
    if (job) return;
    await inspect();
    await start();
  });

  const pause = () => serialize(async () => {
    if (!job) return;
    // Persist the explicit pause before acknowledging it or allowing quit.
    try {
      await remember(null);
    } finally {
      controller?.abort();
      await job;
    }
  });

  const remove = () => serialize(async () => {
    if (job) throw new Error('BUSY');
    await remember(null);
    await rm(marker + '.tmp', { force: true });
    verified.clear();
    for (const file of files) {
      for (const suffix of ['', '.part']) await rm(join(dir, file.name + suffix), { force: true });
    }
    state = 'missing';
    bytes = 0;
    error = null;
    publish();
  });

  function shutdown() {
    closing = true;
    controller?.abort();
    return serialize(() => job);
  }

  return {
    status, download, pause, remove, shutdown,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
