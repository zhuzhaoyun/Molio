/**
 * Regression test for Issue #18 — publish opens in Electron instead of system browser.
 *
 * Verifies that main.js registers a setWindowOpenHandler that calls
 * shell.openExternal() and denies the window action. This prevents
 * window.open() from creating Electron child windows — instead the URL
 * is opened in the user's system browser where the COSE extension lives.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerExternalLinkHandlers } from '../src/external-links.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainSource = readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf-8');

function setup(openExternal) {
  let handler;
  const errors = [];
  const webContents = {
    setWindowOpenHandler(fn) { handler = fn; },
    on() {},
  };
  registerExternalLinkHandlers(webContents, {
    shell: { openExternal },
    appOrigins: new Set(['http://localhost:3100']),
    onError: (err) => errors.push(err),
  });
  return { handler, errors };
}

describe('main.js window.open handler (regression #18)', () => {
  it('registers external link handlers on the app window', () => {
    assert.match(mainSource, /registerExternalLinkHandlers\(win\.webContents,/);
  });

  it('forwards even a same-origin COSE bridge once and denies the child window synchronously', () => {
    const urls = [];
    const { handler, errors } = setup(async (url) => urls.push(url));
    const url = 'http://localhost:3100/cose/bridge';
    assert.deepEqual(handler({ url }), { action: 'deny' });
    assert.deepEqual(urls, [url]);
    assert.deepEqual(errors, []);
  });

  for (const mode of ['reject', 'throw']) {
    it(`still denies the child window and reports an OS failure once (${mode})`, async () => {
      const failure = new Error('No browser available');
      const { handler, errors } = setup(() => {
        if (mode === 'throw') throw failure;
        return Promise.reject(failure);
      });
      assert.deepEqual(handler({ url: 'https://example.org' }), { action: 'deny' });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(errors, [failure]);
    });
  }
});
