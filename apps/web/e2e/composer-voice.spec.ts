/**
 * @area chat
 * @priority P1
 */
import { test, expect, type Page } from '@playwright/test';
import { mockAgent, mockChatRun, mockUnavailableAgents, unmockAll } from './helpers/mock-sse';
import { gotoHome } from './helpers/navigation';

import { createTempVault, cleanupTempVault } from './helpers/cleanup';

type Mode = 'terms' | 'ok' | 'denied' | 'late' | 'silent' | 'missing';
async function installVoice(page: Page, mode: Mode) {
  await page.addInitScript((mode) => {
    const w = window as any;
    let ready = mode !== 'missing';
    w.__electron__ = {
      platform: 'darwin',
      appInfo: { version: '1', os: 'darwin' },
      notifyReady() {},
      onNavigate() {
        return () => {};
      },
      voice: {
        status: async () => ({ state: ready ? 'ready' : 'missing', progress: 100 }),
        download: async () => {
          ready = true;
        },
        acquire: async () => 'ready',
        release: async () => {
          w.released = true;
        },
        transcribe: async (_id: string, pcm: ArrayBuffer) => {
          w.bytes = pcm.byteLength;
          if (mode === 'late')
            await new Promise<void>((resolve) => {
              w.respond = resolve;
            });
          return { text: mode === 'silent' ? '' : mode === 'terms' ? '用codeex整理代办事项。' : '语音' };
        },
      },
    };
    navigator.mediaDevices.getUserMedia = async () => {
      w.requested = true;
      if (mode === 'denied') throw new DOMException('denied', 'NotAllowedError');
      const context = new AudioContext();
      const output = context.createMediaStreamDestination();
      const oscillator = context.createOscillator();
      oscillator.connect(output);
      oscillator.start();
      w.track = output.stream.getAudioTracks()[0];
      if (w.startMuted) w.track.enabled = false;
      return output.stream;
    };
  }, mode);
}

async function open(page: Page, mode: Mode = 'ok') {
  await installVoice(page, mode);
  await gotoHome(page);
  await page.getByTestId('composer-input').fill('测试');
  await page.getByTestId('composer-voice').click();
}

async function finish(page: Page) {
  await expect
    .poll(() => page.locator('.voice-panel meter').evaluate((m: HTMLMeterElement) => m.value))
    .toBeGreaterThan(0);
  await page.getByTestId('voice-finish').click();
}

// The landing composer depends on an available default runtime. CI has no CLI installed.
test.beforeEach(async ({ page }) => {
  await mockAgent(page);
});

test('no usable runtime keeps the microphone unavailable', async ({ page }) => {
  await mockUnavailableAgents(page);
  await installVoice(page, 'ok');
  await gotoHome(page);
  await expect(page.getByTestId('no-runtime-card')).toBeVisible();
  await expect(page.getByTestId('composer-voice')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).requested)).toBeUndefined();
});

test('real worklet, append and no implicit send', async ({ page }) => {
  await open(page);
  await expect(page.getByTestId('composer-send')).toBeDisabled();
  await page.getByTestId('composer-input').press('Enter');
  await finish(page);
  await expect(page.getByTestId('composer-input')).toHaveValue('测试语音');
  await expect(page.getByTestId('user-message')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).track.readyState)).toBe('ended');
  expect(await page.evaluate(() => (window as any).bytes)).toBeGreaterThan(0);
});

test('late transcription cannot overwrite edits or a cancelled draft', async ({ page }) => {
  await open(page, 'late');
  await finish(page);
  await page.waitForFunction(() => !!(window as any).respond);
  const input = page.getByTestId('composer-input');
  await input.fill('修改');
  await page.evaluate(() => (window as any).respond());
  await expect(input).toHaveValue('修改');
  await page.getByTestId('voice-insert').click();
  await expect(input).toHaveValue('修改语音');
  await page.evaluate(() => {
    delete (window as any).respond;
  });
  await page.getByTestId('composer-voice').click();
  await finish(page);
  await page.waitForFunction(() => !!(window as any).respond);
  await page.keyboard.press('Escape');
  await page.evaluate(() => (window as any).respond());
  await expect(page.getByTestId('voice-panel')).toHaveCount(0);
  await expect(input).toHaveValue('修改语音');
});

for (const mode of ['silent', 'denied'] as const)
  test(mode + ' keeps keyboard and draft', async ({ page }) => {
    await open(page, mode);
    if (mode === 'silent') await finish(page);
    await expect(page.getByTestId('composer-send')).toBeEnabled();
    await expect(page.getByTestId('composer-input')).toHaveValue('测试');
    await expect(page.getByTestId('voice-panel')).toBeVisible();
  });

test('voice suggestions are optional and apply to the new dictation only', async ({ page }) => {
  await installVoice(page, 'terms');
  await gotoHome(page);
  const input = page.getByTestId('composer-input');
  await input.fill('codeex 旧内容');
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(7, 8));
  await page.getByTestId('composer-voice').click();
  await finish(page);
  const suggestions = page.getByTestId('voice-suggestion');
  await expect(input).toHaveValue('codeex 用codeex整理代办事项。内容');
  await expect(suggestions).toHaveCount(2);
  await expect(suggestions.first()).toContainText('Codex');
  await suggestions.first().click();
  await expect(input).toHaveValue('codeex 用Codex整理代办事项。内容');
  await suggestions.last().click();
  await expect(input).toHaveValue('codeex 用Codex整理待办事项。内容');
  await expect(suggestions).toHaveCount(0);
  await expect(page.getByTestId('user-message')).toHaveCount(0);
});

test('voice suggestions disappear on a draft edit or Escape without changing the text', async ({ page }) => {
  await open(page, 'terms');
  const input = page.getByTestId('composer-input');
  const suggestions = page.getByTestId('voice-suggestion');
  await finish(page);
  await expect(suggestions).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(suggestions).toHaveCount(0);
  await expect(input).toHaveValue('测试用codeex整理代办事项。');
  await page.getByTestId('composer-voice').click();
  await finish(page);
  await expect(suggestions).toHaveCount(2);
  await input.fill('手动更改');
  await expect(suggestions).toHaveCount(0);
  await expect(input).toHaveValue('手动更改');
});

test('selecting the draft immediately after dictation keeps the selection for typing', async ({ page }) => {
  await open(page, 'terms');
  const input = page.getByTestId('composer-input');
  // Select after React commits the transcript but before the browser paints it.
  await input.evaluate((el: HTMLTextAreaElement) => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector('[data-testid="voice-suggestion"]')) return;
      observer.disconnect();
      el.focus();
      el.select();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await finish(page);
  await expect(page.getByTestId('voice-suggestion')).toHaveCount(2);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  // Unlike fill(), insertText uses the current selection without reselecting.
  await page.keyboard.insertText('手动更改');
  await expect(input).toHaveValue('手动更改');
  await expect(page.getByTestId('voice-suggestion')).toHaveCount(0);
});

test('model download requires consent and never starts the microphone', async ({ page }) => {
  await open(page, 'missing');
  await expect(page.getByTestId('voice-model')).toContainText('Beta');
  await page.getByTestId('voice-download').click();
  await expect(page.getByTestId('voice-download')).toHaveCount(0);
  await expect(page.getByTestId('composer-voice')).toBeEnabled();
  expect(await page.evaluate(() => (window as any).requested)).toBeUndefined();
});

test('microphone granted after cancellation releases tracks without recording', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as any;
    w.__electron__ = {
      platform: 'darwin',
      appInfo: { version: '1', os: 'darwin' },
      onNavigate() {
        return () => {};
      },
      notifyReady() {},
      voice: {
        status: async () => ({ state: 'ready' }),
        acquire: async () => 'ready',
        release: async () => {
          w.released = true;
        },
        transcribe: async () => {
          w.transcribed = true;
        },
      },
    };
    navigator.mediaDevices.getUserMedia = () =>
      new Promise((resolve) => {
        w.grant = () => {
          const stream = new AudioContext().createMediaStreamDestination().stream;
          w.lateTrack = stream.getAudioTracks()[0];
          resolve(stream);
        };
      });
  });
  await gotoHome(page);
  await page.getByTestId('composer-voice').click();
  await page.waitForFunction(() => !!(window as any).grant);
  await page.getByTestId('voice-cancel').click();
  await page.evaluate(() => (window as any).grant());
  await expect.poll(() => page.evaluate(() => (window as any).lateTrack.readyState)).toBe('ended');
  expect(await page.evaluate(() => (window as any).transcribed)).toBeUndefined();
});

test('changing knowledge tabs stops the hidden recorder and preserves its file reference', async ({
  page,
}) => {
  const vault = await createTempVault('e2e-voice');
  try {
    await installVoice(page, 'ok');
    await page.addInitScript(() => localStorage.setItem('molio.kb.chatPanelWidth', '320'));
    await page.goto('/knowledge?vault=' + vault.id + '&file=test.md');
    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible();
    await page.getByTestId('kb-btn-ask-tab').click();
    const session = page.locator('.file-chat-session:visible');
    await expect(session.getByTestId('composer-file-ref')).toHaveCount(1);
    const chip = session.getByTestId('composer-file-ref');
    await expect(chip.locator('.composer-file-ref-name')).toBeVisible();
    await expect(session.getByTestId('composer-file-ref-remove')).toBeInViewport();
    expect(await chip.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await session.getByTestId('composer-input').fill('保留草稿');
    await session.getByTestId('composer-voice').click();
    await expect(session.getByTestId('voice-finish')).toBeVisible();
    await page.getByTestId('kb-chat-session-new').click();
    await expect.poll(() => page.evaluate(() => (window as any).track.readyState)).toBe('ended');
    await expect(page.getByTestId('voice-panel')).toHaveCount(0);
    await page.getByTestId('kb-chat-session-tab').first().click();
    await expect(session.getByTestId('composer-file-ref')).toHaveCount(1);
    await expect(session.getByTestId('composer-input')).toHaveValue('保留草稿');
  } finally {
    await cleanupTempVault(vault);
  }
});
test('dictation replaces only the original selection and restores the caret', async ({ page }) => {
  await installVoice(page, 'ok');
  await gotoHome(page);
  const input = page.getByTestId('composer-input');
  await input.fill('正文错字保留');
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 4));
  await page.getByTestId('composer-voice').click();
  await finish(page);
  await expect(input).toHaveValue('正文语音保留');
  await expect.poll(() => input.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(4);
});

test('receiving a reply does not hide dictation or bypass manual queue confirmation', async ({ page }) => {
  await mockChatRun(page, { frameDelay: 1000 });
  try {
    await installVoice(page, 'ok');
    await gotoHome(page);
    const input = page.locator('.home-page [data-testid="composer-input"]');
    await input.fill('第一条');
    await input.press('Enter');
    await expect(page.getByTestId('composer-stop')).toBeVisible();
    await page.locator('.home-page [data-testid="composer-voice"]').click();
    await finish(page);
    await expect(input).toHaveValue('语音');
    await expect(page.getByTestId('user-message')).toHaveCount(1);
    await input.press('Enter');
    await expect(page.getByTestId('msg-queued-badge')).toHaveCount(1);
  } finally {
    await unmockAll(page);
  }
});

test('waveform follows live input and clears between recordings', async ({ page }) => {
  await open(page);
  const wave = page.getByTestId('voice-wave');
  const path = wave.locator('svg path');
  await expect(page.getByTestId('voice-time')).toHaveText(/^00:\d\d \/ 00:30$/);
  await expect(path).toHaveAttribute('d', /M-2 /);
  await expect.poll(() => path.evaluate((el: SVGPathElement) => el.getBBox().width)).toBeGreaterThan(8);
  await page.evaluate(() => { (window as any).track.enabled = false; });
  await expect.poll(() => wave.locator('meter').evaluate((m: HTMLMeterElement) => m.value)).toBe(0);
  await expect(path).toHaveAttribute('d', '', { timeout: 1000 });
  await page.getByTestId('voice-cancel').click();
  await expect(wave).toHaveCount(0);
  await page.evaluate(() => {
    (window as any).startMuted = true;
  });
  await page.getByTestId('composer-voice').click();
  await expect(page.getByTestId('voice-time')).toHaveText(/^00:0[1-9] /);
  await expect(path).toHaveAttribute('d', '');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('composer-input')).toHaveValue('测试');
});

test('narrow dark recorder keeps actions usable with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page);
  const panel = page.getByTestId('voice-panel');
  await panel.evaluate((el) => {
    document.documentElement.dataset.theme = 'dark';
    el.style.width = '246px';
  });
  await expect(page.getByTestId('voice-wave').locator('svg')).toBeHidden();
  await expect.poll(() => panel.locator('meter').evaluate((el) => el.clientWidth)).toBeGreaterThan(32);
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  for (const id of ['voice-cancel', 'voice-finish']) {
    const button = panel.getByTestId(id);
    await expect(button).toHaveAccessibleName(/.+/);
    await expect(button).toBeInViewport();
    expect((await button.boundingBox())!.width).toBeGreaterThanOrEqual(32);
  }
  await finish(page);
  await expect(page.getByTestId('composer-input')).toHaveValue('测试语音');
});

test('recording uses the light accent palette and respects a theme change mid-session', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await open(page);
  const wave = page.getByTestId('voice-wave');
  await expect(wave).toBeVisible();
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  const recorder = page.getByTestId('voice-panel').locator('.voice-recorder');
  const finishButton = page.getByTestId('voice-finish');
  const token = (name: string) => recorder.evaluate((el, name) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(' + name + ')';
    el.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, name);
  await expect(recorder).toHaveCSS('background-color', await token('--accent-tint'));
  await expect(wave).toHaveCSS('color', await token('--accent'));
  await expect(finishButton).toHaveCSS('background-color', await token('--accent-strong'));
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  await expect(recorder).toHaveCSS('background-color', 'rgb(33, 33, 35)');
  await expect(wave).toHaveCSS('color', 'rgb(255, 149, 121)');
  await page.getByTestId('voice-cancel').click();
});

async function mockTransfer(page: Page, initial = 'missing') {
  await installVoice(page, 'missing');
  await page.addInitScript((initial) => {
    const w = window as any;
    const listeners = new Set<(status: any) => void>();
    let status = { state: initial, bytes: 0, total: 242000000, progress: 0, error: null };
    w.actions = [];
    w.update = (state: string, progress = 32, error = null) => {
      status = { state, bytes: 2420000 * progress, progress, total: 242000000, error };
      listeners.forEach(cb => cb(status));
    };
    // Initial scripts have no guaranteed order. Attach after the bridge exists.
    const attach = () => {
      if (!w.__electron__?.voice) return;
      Object.assign(w.__electron__.voice, {
        onModelChanged: (cb: any) => { listeners.add(cb); return () => listeners.delete(cb); },
        status: async () => status,
        download: async () => { w.actions.push('download'); w.update('downloading'); },
        pauseDownload: async () => { w.actions.push('pause'); w.update('paused'); },
        remove: async () => { w.actions.push('remove'); w.update('missing', 0); },
      });
    };
    attach();
    document.addEventListener('readystatechange', attach, { once: true });
  }, initial);
}

test('background, escape and delayed completion never interrupt the transfer or start recording', async ({ page }) => {
  await mockTransfer(page);
  await gotoHome(page);
  await page.getByTestId('composer-input').fill('保留');
  await page.getByTestId('composer-voice').click();
  await page.getByTestId('voice-download').click();
  const model = page.getByTestId('voice-model');
  await expect(model).toHaveAttribute('data-state', 'downloading');
  await page.getByTestId('voice-cancel').click();
  await expect(model).toHaveCount(0);
  await expect(page.getByTestId('voice-badge')).toHaveText('32%');
  await page.getByTestId('composer-voice').click();
  await expect(model).toHaveAttribute('data-state', 'downloading');
  await page.keyboard.press('Escape');
  await expect(model).toHaveCount(0);
  await page.evaluate(() => (window as any).update('ready', 100));
  await expect(page.getByTestId('voice-model-toast')).toBeVisible();
  await expect(page.getByTestId('voice-badge')).toHaveCount(0);
  await expect(page.getByTestId('composer-input')).toHaveValue('保留');
  expect(await page.evaluate(() => (window as any).actions)).toEqual(['download']);
  expect(await page.evaluate(() => (window as any).requested)).toBeUndefined();
});

test('settings pause, resume, error, retry and confirmed cleanup share one model', async ({ page }) => {
  await mockTransfer(page, 'downloading');
  await page.goto('/settings');
  const box = page.getByTestId('voice-settings');
  const model = box.getByTestId('voice-model');
  await box.locator('summary').click();
  await expect(box).toContainText('SenseVoice');
  await expect(box).toContainText('Silero VAD');
  await box.getByTestId('voice-pause').click();
  await expect(model).toHaveAttribute('data-state', 'paused');
  await expect(model.locator('progress')).toHaveJSProperty('value', 32);
  await box.getByTestId('voice-download').click();
  await expect(model).toHaveAttribute('data-state', 'downloading');
  await page.evaluate(() => (window as any).update('failed', 46, 'space'));
  await expect(model.getByRole('alert')).toBeVisible();
  await box.getByTestId('voice-download').click();
  await box.getByTestId('voice-pause').click();
  await box.getByTestId('voice-remove').click();
  await box.getByTestId('voice-keep').click();
  await expect(model).toHaveAttribute('data-state', 'paused');
  await box.getByTestId('voice-remove').click();
  await box.getByTestId('voice-confirm-remove').click();
  await expect(model).toHaveAttribute('data-state', 'missing');
  expect(await page.evaluate(() => (window as any).actions)).toEqual(['pause', 'download', 'download', 'pause', 'remove']);
});

test('reopening a knowledge chat restores the latest running transfer, without a second request', async ({ page }) => {
  const vault = await createTempVault('e2e-voice-transfer');
  try {
    await mockTransfer(page, 'downloading');
    await page.goto('/knowledge?vault=' + vault.id + '&file=test.md');
    await expect(page.locator('.kb-header-filename-center').first()).toBeVisible();
    await page.getByTestId('kb-btn-ask-tab').click();
    const model = page.locator('.file-chat-session:visible').getByTestId('voice-model');
    await expect(model).toHaveAttribute('data-state', 'downloading');
    await page.getByTestId('kb-chat-close').click();
    await page.evaluate(() => (window as any).update('downloading', 68));
    await page.getByTestId('kb-btn-ask-tab').click();
    await expect(model.locator('progress')).toHaveJSProperty('value', 68);
    expect(await page.evaluate(() => (window as any).actions)).toEqual([]);
  } finally {
    await cleanupTempVault(vault);
  }
});

test('composer tools share icon sizing and dictation sits next to send at both widths', async ({ page }) => {
  await installVoice(page, 'ok');
  await gotoHome(page);
  const shell = page.locator('.home-page .composer-shell');
  await expect(shell.getByTestId('composer-model-pill')).toBeVisible();
  for (const width of [592, 320]) {
    await shell.evaluate((el, w) => { el.style.width = w + 'px'; }, width);
    const buttons = ['upload-btn', 'history-btn', 'voice'];
    for (const name of buttons) {
      const button = shell.getByTestId('composer-' + name);
      const hit = await button.boundingBox();
      const icon = await button.locator('svg').boundingBox();
      expect([hit?.width, hit?.height], name).toEqual([36, 36]);
      expect([icon?.width, icon?.height], name).toEqual([18, 18]);
    }
    const model = (await shell.getByTestId('composer-model-pill').boundingBox())!;
    const mic = (await shell.getByTestId('composer-voice').boundingBox())!;
    const send = (await shell.getByTestId('composer-send').boundingBox())!;
    expect(model.x + model.width).toBeLessThanOrEqual(mic.x);
    expect(send.x - mic.x - mic.width).toBeCloseTo(6);
    expect(Math.abs(mic.y + mic.height / 2 - send.y - send.height / 2)).toBeLessThan(1);
    expect(await shell.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
});
