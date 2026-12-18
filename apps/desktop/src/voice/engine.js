import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Only one transcription at a time. Kill the native process on timeout or
// cancellation so a late decode cannot be delivered to another conversation.
export function createVoiceEngine({
  dir,
  entry = fileURLToPath(new URL('./worker.cjs', import.meta.url)),
  spawn = fork,
  idleMs = 60000,
  timeoutMs = 15000,
} = {}) {
  let child, pending, timer;

  function close(reason = 'CANCELLED') {
    clearTimeout(timer);
    const old = child;
    child = undefined;
    pending?.reject(new Error(reason));
    pending = undefined;
    old?.kill();
  }

  async function run(pcm) {
    if (!(pcm instanceof ArrayBuffer) || !pcm.byteLength || pcm.byteLength % 2 || pcm.byteLength > 960000) {
      throw new Error('INVALID');
    }
    if (pending) throw new Error('BUSY');
    clearTimeout(timer);
    if (!child) {
      const proc = spawn(entry, [dir], {
        serialization: 'advanced',
        execArgv: [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
      child = proc;
      const failed = () => {
        if (child === proc) close('UNAVAILABLE');
      };
      proc.on('error', failed);
      proc.on('exit', failed);
      proc.on('message', (result) => {
        if (proc !== child || !pending) return;
        if (typeof result?.text !== 'string') return failed();
        clearTimeout(timer);
        pending.resolve(result);
        pending = undefined;
        timer = setTimeout(close, idleMs);
      });
    }
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
      timer = setTimeout(() => close('TIMEOUT'), timeoutMs);
      try {
        child.send(Buffer.from(pcm));
      } catch {
        close('UNAVAILABLE');
      }
    });
  }
  return { run, close };
}
