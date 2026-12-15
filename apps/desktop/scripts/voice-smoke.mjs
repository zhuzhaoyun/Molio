// Run via Electron. This never asks for a physical microphone or opens a vault.
import { app, BrowserWindow, ipcMain, session } from 'electron';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { registerVoice } from '../src/voice/ipc.js';

const dir = resolve(process.env.MOLIO_TEST_VOICE_DIR);
const sample = join(dir, 'test_wavs', 'zh.wav');

app.commandLine.appendSwitch('use-fake-device-for-media-stream');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const web = resolve(import.meta.dirname, '../../web');
const fixture = readFileSync(sample);
const worklet = readFileSync(join(web, 'public/voice-capture.js'));
const server = createServer((req, res) => {
  if (req.url === '/zh.wav') {
    res.writeHead(200, { 'content-type': 'audio/wav' }).end(fixture);
  } else if (req.url === '/voice-capture.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' }).end(worklet);
  } else res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Voice smoke</title>');
});
const watchdog = setTimeout(() => app.exit(1), 35000);
let voice;
async function run() {
  await app.whenReady();
  const { outputFiles } = await build({
    entryPoints: [join(web, 'src/components/captureVoice.ts')],
    write: false,
    format: 'iife',
    globalName: 'audio',
    bundle: true,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  ipcMain.on('app:get-info', (e) => {
    e.returnValue = {};
  });
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      preload: resolve(import.meta.dirname, '../src/preload.cjs'),
    },
  });
  voice = registerVoice({
    ipcMain,
    session: session.defaultSession,
    origin,
    isApp: (wc) => wc === win.webContents,
    dir,
    entry: process.env.MOLIO_TEST_VOICE_ENTRY,
  });
  await win.loadURL(origin);
  const result = await win.webContents.executeJavaScript(
    outputFiles[0].text +
      `
    (async () => {
      const api = window.__electron__.voice;
      const id = crypto.randomUUID();
      const lock = await api.acquire(id);
      if (lock !== 'ready') throw Error(lock);
      try {
        // Exercise the actual Chromium permission callback with the fake device.
        // Feed the public sample from Web Audio because the sandboxed audio
        // service cannot read command-line WAV paths on macOS.
        const fake = await navigator.mediaDevices.getUserMedia({audio:true});
        fake.getTracks().forEach(track => track.stop());
        const ctx = new AudioContext();
        const source = ctx.createBufferSource();
        source.buffer = await ctx.decodeAudioData(await (await fetch('/zh.wav')).arrayBuffer());
        const stream = ctx.createMediaStreamDestination();
        source.connect(stream);
        navigator.mediaDevices.getUserMedia = async () => stream.stream;
        const pcm = await audio.captureVoice(new AbortController().signal,
          finish => { source.start(); setTimeout(finish, 5700); }, () => {});
        await ctx.close();
        const {text} = await api.transcribe(id, pcm);
        return {text, bytes:pcm.byteLength};
      } finally { await api.release(id); }
    })()
  `,
    true,
  );
  console.log(result);
  assert.match(result.text, /时间.*早上/);
  assert.ok(result.bytes > 140000 && result.bytes < 210000);
}
run().then(
  () => shutdown(0),
  (err) => {
    console.error(err);
    shutdown(1);
  },
);
function shutdown(code) {
  clearTimeout(watchdog);
  voice?.close();
  server.close();
  app.exit(code);
}
