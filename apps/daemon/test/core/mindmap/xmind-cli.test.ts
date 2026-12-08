import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { zipSync, strToU8 } from 'fflate';

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../src/tools/skills/wiki-build/scripts/xmind-to-md.mjs',
);

describe('wiki-build/scripts/xmind-to-md.mjs', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'molio-xmind-cli-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('extracts XMind Zen content.json to Markdown stdout', () => {
    const xmindPath = path.join(tmpDir, 'demo.xmind');
    const buf = zipSync({
      'content.json': strToU8(
        JSON.stringify([
          {
            id: 's1',
            title: '历史脉络',
            rootTopic: {
              id: 'r1',
              title: '中国近代史',
              notes: { plain: { content: '1840-1949' } },
              children: {
                attached: [{ id: 't1', title: '洋务运动' }],
              },
            },
          },
        ]),
      ),
    });
    fs.writeFileSync(xmindPath, buf);

    const out = execFileSync(process.execPath, [SCRIPT_PATH, xmindPath], { encoding: 'utf-8' });
    assert.match(out, /# 中国近代史/);
    assert.match(out, /> 1840-1949/);
    assert.match(out, /## 洋务运动/);
  });

  it('extracts XMind 8 content.xml to Markdown stdout', () => {
    const xmindPath = path.join(tmpDir, 'legacy.xmind');
    const xml = `<xmap-content><sheet id="s1"><topic id="r1"><title>XMind 8 &amp; 旧版</title><children><topics type="attached"><topic id="t1"><title>节点 A</title></topic></topics></children></topic></sheet></xmap-content>`;
    fs.writeFileSync(xmindPath, zipSync({ 'content.xml': strToU8(xml) }));

    const out = execFileSync(process.execPath, [SCRIPT_PATH, xmindPath], { encoding: 'utf-8' });
    assert.match(out, /# XMind 8 & 旧版/);
    assert.match(out, /## 节点 A/);
  });

  it('exits non-zero with clear stderr for encrypted .xmind', () => {
    const xmindPath = path.join(tmpDir, 'enc.xmind');
    fs.writeFileSync(
      xmindPath,
      zipSync({
        'manifest.json': strToU8(
          JSON.stringify({ 'file-entries': { 'content.json': { 'encryption-data': { algorithm: 'AES' } } } }),
        ),
        'content.json': strToU8('[]'),
      }),
    );

    assert.throws(
      () => execFileSync(process.execPath, [SCRIPT_PATH, xmindPath], { encoding: 'utf-8', stdio: 'pipe' }),
      (err: unknown) => {
        const e = err as { status?: number; stderr?: string };
        return (e.status ?? 0) !== 0 && /加密|encrypted/i.test(e.stderr ?? '');
      },
    );
  });
});
