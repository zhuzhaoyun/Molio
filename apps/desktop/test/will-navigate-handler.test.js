/**
 * Regression test — clicking a plain <a href="https://…"> inside the app
 * (rendered KB/chat markdown without target=_blank) navigated the Electron
 * window itself to the external site, leaving the user stranded outside
 * Molio with the knowledge base unusable.
 *
 * 判定逻辑抽在 src/navigation-policy.js（纯函数），这里直接喂 URL 验证分类；
 * 另通过模拟 webContents 验证 will-navigate 的拦截、放行和错误处理。
 */

import { describe, it } from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decideNavigation, shouldClearReadiness } from '../src/navigation-policy.js';
import { registerExternalLinkHandlers } from '../src/external-links.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainSource = readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf-8');

const APP_ORIGINS = new Set(['http://localhost:3100', 'http://localhost:5173']);

describe('decideNavigation（导航放行策略）', () => {
  it('外部 http(s) 交给系统浏览器', () => {
    assert.equal(decideNavigation('https://www.anthropic.com/store', APP_ORIGINS), 'external');
    assert.equal(decideNavigation('http://127.0.0.1:9999/x', APP_ORIGINS), 'external');
    // URL 解析会规范化协议大小写
    assert.equal(decideNavigation('HTTPS://example.com/a', APP_ORIGINS), 'external');
  });

  it('应用自身 origin（daemon / vite dev）原地导航', () => {
    assert.equal(decideNavigation('http://localhost:3100/knowledge?vault=v1', APP_ORIGINS), 'allow');
    assert.equal(decideNavigation('http://localhost:5173/settings', APP_ORIGINS), 'allow');
    // 端口不同即不同 origin
    assert.equal(decideNavigation('http://localhost:3101/knowledge', APP_ORIGINS), 'external');
  });

  it('file: 协议只拦截，不放行也不交给 OS', () => {
    // loadFile() 加载错误页不会触发 will-navigate；放行 file: 反而会让
    // 页面/拖拽发起的本地文件导航绕过兜底。
    assert.equal(decideNavigation('file:///C:/molio/error.html', APP_ORIGINS), 'block');
  });

  it('mailto / tel 交给系统邮件客户端与电话应用', () => {
    assert.equal(decideNavigation('mailto:hi@example.com', APP_ORIGINS), 'external');
    assert.equal(decideNavigation('tel:operator', APP_ORIGINS), 'external');
  });

  it('危险或未知协议只拦截，不交给 OS', () => {
    assert.equal(decideNavigation('javascript:alert(1)', APP_ORIGINS), 'block');
    assert.equal(decideNavigation('data:text/html,<h1>x</h1>', APP_ORIGINS), 'block');
    assert.equal(decideNavigation('molio://open/vault/v1/file/a.md', APP_ORIGINS), 'block');
  });

  it('无法解析的 URL 一律 block', () => {
    assert.equal(decideNavigation('not a url', APP_ORIGINS), 'block');
    assert.equal(decideNavigation('', APP_ORIGINS), 'block');
  });
});

describe('shouldClearReadiness（取消的导航不清 readiness）', () => {
  it('会被放行的主框架跨文档导航才清（仅应用 origin）', () => {
    assert.equal(
      shouldClearReadiness(
        { url: 'http://localhost:3100/knowledge', isMainFrame: true, isSameDocument: false },
        APP_ORIGINS,
      ),
      true,
    );
    assert.equal(
      shouldClearReadiness(
        { url: 'file:///C:/molio/error.html', isMainFrame: true, isSameDocument: false },
        APP_ORIGINS,
      ),
      false,
    );
  });

  it('外链导航会被 will-navigate 取消，不得清 readiness', () => {
    // 事件顺序 did-start-navigation → will-navigate；后者 cancel 后文档还在，
    // 清了就永远恢复不了，后续剪藏全部退化为整页重载。
    assert.equal(
      shouldClearReadiness(
        { url: 'https://example.com/', isMainFrame: true, isSameDocument: false },
        APP_ORIGINS,
      ),
      false,
    );
    assert.equal(
      shouldClearReadiness(
        { url: 'mailto:hi@example.com', isMainFrame: true, isSameDocument: false },
        APP_ORIGINS,
      ),
      false,
    );
  });

  it('同文档与子框架导航不清 readiness', () => {
    assert.equal(
      shouldClearReadiness(
        { url: 'http://localhost:3100/knowledge?vault=v1', isMainFrame: true, isSameDocument: true },
        APP_ORIGINS,
      ),
      false,
    );
    assert.equal(
      shouldClearReadiness(
        { url: 'https://example.com/frame', isMainFrame: false, isSameDocument: false },
        APP_ORIGINS,
      ),
      false,
    );
    assert.equal(shouldClearReadiness(undefined, APP_ORIGINS), false);
  });
});

describe('main.js will-navigate 接线', () => {
  function setup(openExternal, onError = assert.fail) {
    const webContents = new EventEmitter();
    webContents.setWindowOpenHandler = () => {};
    registerExternalLinkHandlers(webContents, {
      shell: { openExternal }, appOrigins: APP_ORIGINS, onError,
    });
    return webContents;
  }

  it('放行应用来源，阻止不支持的协议，兼容旧版 URL 参数', () => {
    const calls = [];
    const webContents = setup(async (url) => calls.push(url));
    const event = { preventDefault: () => calls.push('prevent') };
    webContents.emit('will-navigate', event, 'http://localhost:3100/knowledge');
    assert.deepEqual(calls, []);
    webContents.emit('will-navigate', event, 'file:///tmp/local');
    assert.deepEqual(calls, ['prevent']);
    webContents.emit('will-navigate', event, 'mailto:hello@example.org');
    assert.deepEqual(calls, ['prevent', 'prevent', 'mailto:hello@example.org']);
  });

  it('优先读取 event.url，先阻止原地导航，再交给系统并捕获失败', async () => {
    const calls = [];
    const failure = new Error('No browser available');
    const webContents = setup(async (url) => {
      calls.push(url);
      throw failure;
    }, (err) => calls.push(err));
    const url = 'https://example.org/article';
    webContents.emit('will-navigate', {
      url, preventDefault: () => calls.push('prevent'),
    }, 'http://localhost:3100/knowledge');
    assert.deepEqual(calls, ['prevent', url]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ['prevent', url, failure]);
  });

  it('did-start-navigation 清 readiness 前先过 shouldClearReadiness', () => {
    const body = mainSource.match(
      /did-start-navigation',\s*\(details\)\s*=>\s*\{([\s\S]*?)\n\s*\}\);/,
    )?.[1];
    assert.ok(body, 'did-start-navigation 处理器体必须可提取');
    assert.match(body, /shouldClearReadiness\(details,\s*APP_ORIGINS\)/);
    assert.ok(
      body.indexOf('shouldClearReadiness') < body.indexOf('onNavigationStarted'),
      '必须先判定再清 readiness',
    );
  });

  it('APP_ORIGINS 由 daemon origin 与 vite dev origin 组成', () => {
    // createWindow 的 body 禁止直接引用 DAEMON_BASE（test/daemon-startup.test.js），
    // 所以允许列表放在模块作用域。
    assert.match(
      mainSource,
      /APP_ORIGINS\s*=\s*new Set\(\[DAEMON_BASE,\s*'http:\/\/localhost:5173'\]\)/,
      'APP_ORIGINS 必须包含 daemon 与 vite dev origin',
    );
  });
});
