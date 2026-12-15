import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const revision =
  'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07';
const sense = (name) =>
  ['hf-mirror.com', 'huggingface.co'].map((host) => 'https://' + host + '/' + revision + '/' + name);
const manifest = [
  {
    name: 'tokens.txt',
    size: 315894,
    sha: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
    urls: sense('tokens.txt'),
  },
  {
    name: 'silero_vad.onnx',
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
    urls: sense('model.int8.onnx'),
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
      const output = createWriteStream(part, { flags: offset ? 'a' : 'w' });
      await pipeline(
        response.body,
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
      if (offset !== file.size) throw new Error('TRUNCATED');
      if (!(await matches(part, file))) {
        await rm(part, { force: true });
        throw new Error('HASH');
      }
      signal.throwIfAborted();
      await rename(part, path);
      return;
    } catch (error) {
      if (signal.aborted || url === file.urls.at(-1)) throw error;
    } finally {
      clearTimeout(timeout);
      attempt.abort();
    }
  }
}

// An application-wide task can outlive a composer. Only explicit user actions
// start/cancel it. Keep resumable parts outside the knowledge base.
export function createVoiceModels(dir, files = manifest, request = fetch) {
  const total = files.reduce((sum, f) => sum + f.size, 0);
  let state = 'missing';
  let progress = 0;
  let check, job, controller;
  // Hash only on first use or after the file changes. Do not rely on a cached
  // ready flag if the user moved or removed assets outside the app.
  const verified = new Map();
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
  async function status() {
    if (!job && !check) {
      check = (async () => {
        for (const file of files) {
          if (!(await available(file))) {
            if (state === 'ready') state = 'missing';
            return;
          }
        }
        state = 'ready';
      })()
        .catch(() => {
          state = 'failed';
        })
        .finally(() => {
          check = undefined;
        });
    }
    await check;
    return { state, progress };
  }

  async function install(signal) {
    let done = 0;
    await mkdir(dir, { recursive: true });
    for (const file of files) {
      signal.throwIfAborted();
      await downloadFile(join(dir, file.name), file, request, signal, (bytes) => {
        progress = Math.floor((100 * (done + bytes)) / total);
      });
      done += file.size;
    }
  }

  async function download() {
    await status();
    if (job || state === 'ready') return;
    state = 'downloading';
    progress = 0;
    controller = new AbortController();
    job = install(controller.signal)
      .then(() => {
        state = 'ready';
        progress = 100;
      })
      .catch(() => {
        state = controller.signal.aborted ? 'missing' : 'failed';
      })
      .finally(() => {
        job = undefined;
        controller = undefined;
      });
  }

  async function cancel() {
    controller?.abort();
    await job;
  }

  async function remove() {
    await status();
    if (job) throw new Error('BUSY');
    state = 'missing';
    verified.clear();
    progress = 0;
    job = Promise.all(
      files.flatMap((file) =>
        ['', '.part'].map((suffix) => rm(join(dir, file.name + suffix), { force: true })),
      ),
    ).finally(() => {
      job = undefined;
    });
    await job;
  }

  return { status, download, cancel, remove };
}
