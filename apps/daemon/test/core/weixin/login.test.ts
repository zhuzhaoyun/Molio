import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunManager } from '../../../src/core/RunManager.js';
import type { ConversationService } from '../../../src/core/conversations/service.js';
import { WeixinService } from '../../../src/core/weixin/service.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const qr = () => Response.json({ qrcode: 'private-qr', qrcode_img_content: 'data:image/png;base64,AA==' });
const networkError = (code: string) =>
  new TypeError('fetch failed', { cause: Object.assign(new Error('private-detail'), { code }) });

describe('Weixin QR login over an unreliable connection', () => {
  let service: WeixinService;
  let dir: string;
  const oldDir = process.env.MOLIO_DATA_DIR;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'molio-qr-'));
    process.env.MOLIO_DATA_DIR = dir;
    service = new WeixinService({} as RunManager, {} as ConversationService);
  });

  afterEach(() => {
    service.stop();
    globalThis.fetch = originalFetch;
    if (oldDir === undefined) delete process.env.MOLIO_DATA_DIR;
    else process.env.MOLIO_DATA_DIR = oldDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it('retries a reset while waiting for scan without replacing the QR or starting two polls', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let codes = 0, scans = 0, polls = 0;
    globalThis.fetch = async url => {
      if (String(url).includes('get_bot_qrcode')) { codes++; return qr(); }
      if (String(url).includes('get_qrcode_status')) {
        if (++scans === 1) throw networkError('ECONNRESET');
        return Response.json({ status: 'confirmed', bot_token: 'secret' });
      }
      polls++;
      return new Promise<Response>(() => {});
    };
    await service.beginLogin();
    await tick();
    assert.equal(service.getStatus().loginStatus, 'waiting_scan');
    assert.ok(service.getStatus().qrcodeUrl);
    assert.equal(scans, 1);
    t.mock.timers.tick(1000);
    await tick();
    assert.equal(service.getStatus().connectionState, 'polling');
    assert.equal(service.getStatus().lastError, null);
    assert.deepEqual([codes, scans, polls], [1, 2, 1]);
  });

  it('bounds QR retries and surfaces the failed phase and nested DNS code without secrets', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      throw new TypeError('fetch failed', { cause: new AggregateError([networkError('ENOTFOUND').cause]) });
    };
    await service.beginLogin();
    await tick();
    for (const ms of [1000, 2000, 60_000]) {
      t.mock.timers.tick(ms);
      await tick();
    }
    assert.equal(calls, 3);
    const status = service.getStatus();
    assert.equal(status.connectionState, 'error');
    assert.equal(status.loginStatus, 'error');
    assert.match(status.lastError!, /二维码.*ilinkai\.weixin\.qq\.com.*ENOTFOUND/);
    assert.doesNotMatch(status.lastError!, /private|fetch failed/);
  });

  it('does not retry a certificate rejection or leave an unusable QR on screen', async () => {
    globalThis.fetch = async url => {
      if (String(url).includes('get_bot_qrcode')) return qr();
      throw networkError('UNABLE_TO_VERIFY_LEAF_SIGNATURE');
    };
    await service.beginLogin();
    await tick();
    const status = service.getStatus();
    assert.equal(status.connectionState, 'error');
    assert.equal(status.qrcodeUrl, '');
    assert.match(status.lastError!, /扫码.*证书.*UNABLE_TO_VERIFY_LEAF_SIGNATURE/);
    assert.doesNotMatch(status.lastError!, /private|qrcode=/);
  });

  it('aborts the outstanding request and ignores a late confirmation after stop', async () => {
    let signal: AbortSignal | null | undefined;
    let confirm!: (response: Response) => void;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('get_bot_qrcode')) return qr();
      signal = init?.signal;
      return new Promise<Response>(resolve => { confirm = resolve; });
    };
    await service.beginLogin();
    await tick();
    service.stop();
    confirm(Response.json({ status: 'confirmed', bot_token: 'secret' }));
    await tick();
    assert.equal(service.getStatus().connectionState, 'idle');
    assert.equal(existsSync(join(dir, 'weixin-credentials.json')), false);
    assert.ok(signal?.aborted);
  });
});
