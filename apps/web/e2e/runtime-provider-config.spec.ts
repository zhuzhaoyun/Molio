import { getCodexPreset } from '@molio/contracts';
import { test, expect } from '@playwright/test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * daemon 直连地址：跟随 MOLIO_E2E_DAEMON_PORT 平移（见 playwright.config.ts 头注）。
 * 必须在 Node 作用域计算——page.evaluate 回调跑在浏览器里，那里没有 process。
 * 浏览器内的 fetch 通过 evaluate 参数把这个 base 传进去，不能内联 process.env。
 */
const DAEMON_API = `http://localhost:${process.env.MOLIO_E2E_DAEMON_PORT ?? '3100'}/api`;

/**
 * @area runtimes
 * @priority P1
 *
 * E2E: Claude Code one-click install + DeepSeek provider configuration.
 *
 * Prerequisites: daemon (:3100) + web (:5173) running via `pnpm dev`.
 *
 * Tests:
 *  1. Navigate to runtimes page
 *  2. Find Claude Code agent card (should be available if installed)
 *  3. Expand provider config panel
 *  4. Select DeepSeek as provider
 *  5. Enter API key
 *  6. Save and verify persistence
 *  7. Clean up (reset to Anthropic default)
 */

test.describe('Runtime provider config', () => {
  // The daemon and assertions share the isolated runtime home from config.
  const claudeSettingsJson = path.join(process.env.MOLIO_CLAUDE_HOME!, 'settings.json');
  let claudeSettingsBackup: string | null = null;

  test.beforeAll(() => {
    if (fs.existsSync(claudeSettingsJson) && fs.statSync(claudeSettingsJson).isFile()) {
      claudeSettingsBackup = fs.readFileSync(claudeSettingsJson, 'utf8');
    }
  });

  test.afterAll(() => {
    if (claudeSettingsBackup !== null) {
      fs.writeFileSync(claudeSettingsJson, claudeSettingsBackup);
    } else {
      fs.rmSync(claudeSettingsJson, { force: true });
    }
  });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    // Navigate to Settings → Runtimes tab (standalone /runtimes route was removed)
    await page.locator('[data-view="settings"]').click();
    await expect(page.locator('.settings-shell')).toBeVisible();
    const runtimesTab = page.locator('.settings-tab-btn').filter({ hasText: /Runtime|运行时/ });
    await runtimesTab.click({ timeout: 5_000 });
    await expect(page.locator('.rt-shell')).toBeVisible();

    // All tests in this suite require Claude Code to be installed and available.
    // Skip gracefully in CI environments where it isn't.
    const claudeCard = page.locator('.rt-agent-card').filter({ hasText: 'Claude Code' });
    // agent 列表是异步扫描渲染的，先等卡片出现再判断安装状态
    await claudeCard.first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
    const hasCard = await claudeCard.count();
    const isAvailable = hasCard > 0 && await claudeCard.locator('.rt-badge--ok').count() > 0;
    test.skip(!isAvailable, 'Claude Code not installed in this environment');
  });

  test('Claude Code card shows provider config button when installed', async ({ page }) => {
    // Find the Claude Code agent card — it should be in the "installed" section
    const claudeCard = page.locator('.rt-agent-card').filter({ hasText: 'Claude Code' });
    await expect(claudeCard).toBeVisible();

    // Should show "可用" badge
    await expect(claudeCard.locator('.rt-badge--ok')).toBeVisible();

    // Should have the provider config toggle button (⚙ 模型提供商)
    const providerToggle = claudeCard.locator('.rt-provider-toggle');
    await expect(providerToggle).toBeVisible();
  });

  test('expand provider config and select DeepSeek', async ({ page }) => {
    const claudeCard = page.locator('.rt-agent-card').filter({ hasText: 'Claude Code' });
    await expect(claudeCard).toBeVisible();

    // Click the provider toggle to expand
    const providerToggle = claudeCard.locator('.rt-provider-toggle');
    await providerToggle.click();

    // Provider config panel should appear
    const configPanel = claudeCard.locator('.rt-provider-config');
    await expect(configPanel).toBeVisible();

    // Provider selector dropdown should be present
    const providerSelect = configPanel.locator('.rt-provider-form__select');
    await expect(providerSelect).toBeVisible();

    // Select DeepSeek
    await providerSelect.selectOption('deepseek');

    // API key input should appear (not shown for Anthropic)
    const apiKeyInput = configPanel.locator('.rt-provider-form__input[type="password"]');
    await expect(apiKeyInput).toBeVisible();

    // Should show DeepSeek-specific hint
    await expect(configPanel.locator('.rt-provider-form__hint')).toContainText('sk-');

    // Should show link to get API key
    const apiKeyLink = configPanel.locator('.rt-provider-form__link').filter({ hasText: 'API Key' });
    await expect(apiKeyLink).toBeVisible();
    await expect(apiKeyLink).toHaveAttribute('href', 'https://platform.deepseek.com/api_keys');

    // DeepSeek model mapping is collapsed by default — expand and verify prefilled
    await configPanel.locator('.rt-provider-mapping-toggle').click();
    const mappingSection = configPanel.locator('.rt-provider-mapping');
    await expect(mappingSection).toBeVisible();
    await expect(mappingSection.locator('.rt-provider-mapping__input').first())
      .toHaveValue(/deepseek-v4-pro/);
  });

  test('save DeepSeek config and verify persistence', async ({ page }) => {
    const claudeCard = page.locator('.rt-agent-card').filter({ hasText: 'Claude Code' });

    // Expand provider config
    await claudeCard.locator('.rt-provider-toggle').click();
    const configPanel = claudeCard.locator('.rt-provider-config');
    await expect(configPanel).toBeVisible();

    // Select DeepSeek
    await configPanel.locator('.rt-provider-form__select').selectOption('deepseek');

    // Enter a test API key
    const apiKeyInput = configPanel.locator('.rt-provider-form__input[type="password"]');
    await apiKeyInput.fill('sk-test-e2e-deepseek-key');

    // Click save
    const saveBtn = configPanel.locator('.rt-provider-form__actions .rt-btn').first();
    await saveBtn.click();

    // Should show saved confirmation
    await expect(configPanel.locator('.rt-provider-form__status--ok')).toBeVisible({ timeout: 5000 });

    // Verify via API that config was persisted correctly
    const response = await page.evaluate(async (api) => {
      const res = await fetch(`${api}/config/agents/claude`);
      return res.json();
    }, DAEMON_API);

    expect(response.env).toBeDefined();
    expect(response.env.ANTHROPIC_BASE_URL).toBe('https://api.deepseek.com/anthropic');
    expect(response.env.ANTHROPIC_API_KEY).toBe('sk-test-e2e-deepseek-key');

    // Collapse and re-expand — should detect DeepSeek as current provider
    await claudeCard.locator('.rt-provider-config__header .rt-btn').click(); // close
    await claudeCard.locator('.rt-provider-toggle').click(); // reopen

    const reopenedSelect = claudeCard.locator('.rt-provider-config .rt-provider-form__select');
    await expect(reopenedSelect).toHaveValue('deepseek');
  });

  test('switch between providers clears API key', async ({ page }) => {
    const claudeCard = page.locator('.rt-agent-card').filter({ hasText: 'Claude Code' });

    // Expand
    await claudeCard.locator('.rt-provider-toggle').click();
    const configPanel = claudeCard.locator('.rt-provider-config');

    // Select DeepSeek and enter key
    await configPanel.locator('.rt-provider-form__select').selectOption('deepseek');
    await configPanel.locator('.rt-provider-form__input[type="password"]').fill('sk-some-key');

    // Switch to OpenRouter
    await configPanel.locator('.rt-provider-form__select').selectOption('openrouter');

    // API key should be cleared
    const apiKeyInput = configPanel.locator('.rt-provider-form__input[type="password"]');
    await expect(apiKeyInput).toHaveValue('');

    // Should show OpenRouter-specific hint
    await expect(configPanel.locator('.rt-provider-form__hint')).toContainText('sk-or-');
  });

  test('clean up: reset to Anthropic default', async ({ page }) => {
    // Reset via API
    await page.evaluate(async (api) => {
      await fetch(`${api}/config/agents/claude`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ env: { ANTHROPIC_BASE_URL: '', ANTHROPIC_API_KEY: '' } }),
      });
    }, DAEMON_API);

    // Verify. Since the Claude env → ~/.claude/settings.json migration, clearing
    // every managed key makes the GET drop the `env` object entirely (env is
    // undefined), so tolerate both "absent" and "empty string".
    const response = await page.evaluate(async (api) => {
      const res = await fetch(`${api}/config/agents/claude`);
      return res.json();
    }, DAEMON_API);
    expect(response.env?.ANTHROPIC_BASE_URL ?? '').toBe('');
    expect(response.env?.ANTHROPIC_API_KEY ?? '').toBe('');
  });
});

test.describe('Codex provider config', () => {
  const native = process.env.MOLIO_CODEX_HOME!;
  const files = ['config.toml', 'auth.json', 'models_cache.json'].map(name => path.join(native, name));
  const saved = new Map<string, Buffer | null>();
  const config = 'model = "gpt-6-test"\nmodel_reasoning_effort = "high"';
  const auth = '{"auth_mode":"chatgpt","tokens":{"access_token":"test-only"}}';
  const catalog = [
    { slug: 'gpt-6-test', display_name: 'GPT Test', visibility: 'list' },
    { slug: 'gpt-6-next', display_name: 'GPT Next', visibility: 'list', supported_reasoning_levels: [{ effort: 'medium' }] },
    { slug: 'hidden', visibility: 'hide' },
  ];
  const reset = async () => {
    const res = await fetch(DAEMON_API + '/agents/codex/provider', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ presetId: 'inherit' }),
    });
    expect(res.ok).toBeTruthy();
  };
  test.beforeAll(() => {
    expect(path.dirname(native)).toEqual(process.env.MOLIO_E2E_DATA_DIR);
    fs.mkdirSync(native, { recursive: true });
    for (const file of files) saved.set(file, fs.existsSync(file) ? fs.readFileSync(file) : null);
    fs.writeFileSync(files[0]!, config);
    fs.writeFileSync(files[1]!, auth);
  });
  test.afterAll(async () => {
    for (const [file, data] of saved) {
      if (data) fs.writeFileSync(file, data);
      else fs.rmSync(file, { force: true });
    }
    await reset();
  });
  test.beforeEach(async ({ page }) => {
    fs.writeFileSync(files[2]!, JSON.stringify({ models: catalog }));
    await reset();
    // Only the initial probe is stubbed. Use a synchronous fixture so
    // late background scans cannot race with browser teardown.
    const data = await (await fetch(DAEMON_API + '/agents')).json();
    const codex = data.agents.find((a: { id: string }) => a.id === 'codex');
    codex.available = true;
    await page.route(/\/api\/agents(?:\?.*)?$/, route => route.fulfill({ json: data }));
    await page.goto('/');
    await page.locator('[data-view="settings"]').click();
    await page.locator('.settings-tab-btn').filter({ hasText: /Runtime|运行时/ }).click();
    await expect(page.getByTestId('codex-summary')).toContainText('GPT Test');
    await expect(page.getByTestId('codex-summary')).toContainText('ChatGPT');
    await page.getByTestId('codex-expand').click();
    await expect(page.getByTestId('codex-model-field')).toBeEnabled();
  });

  test('refreshes visible models and saves the Molio default and effort', async ({ page }) => {
    const field = page.getByTestId('codex-model-field');
    await expect(field.locator('option[value="hidden"]')).toHaveCount(0);
    fs.writeFileSync(files[2]!, JSON.stringify({ models: [...catalog, { slug: 'new', visibility: 'list' }] }));
    await page.getByTestId('codex-refresh').click();
    await expect(field.locator('option[value="new"]')).toHaveCount(1);
    await field.selectOption('gpt-6-next');
    await page.getByTestId('codex-effort').selectOption('medium');
    await page.getByTestId('codex-save').click();
    await expect(page.getByTestId('codex-summary')).toContainText('GPT Next');
    const state = await (await fetch(DAEMON_API + '/agents/codex/provider')).json();
    expect(state.effort).toBe('medium');
    const data = await (await fetch(DAEMON_API + '/agents')).json();
    expect(data.agents.find((a: { id: string }) => a.id === 'codex').defaultModel.id).toBe('gpt-6-next');
    expect(fs.readFileSync(files[0]!, 'utf8')).toBe(config);
  });

  test('saves DeepSeek independently, never returns the key, restores native login', async ({ page }) => {
    const provider = page.getByTestId('codex-provider');
    await provider.selectOption('deepseek');
    await page.getByTestId('codex-model-field').selectOption('deepseek-v4-pro');
    await page.getByTestId('codex-key').fill('sk-e2e-saved');
    await page.getByTestId('codex-save').click();
    await expect(page.getByTestId('codex-key-saved-hint')).toBeVisible();
    await expect(page.getByTestId('codex-key')).toHaveValue('');
    expect(await (await fetch(DAEMON_API + '/agents/codex/provider')).text()).not.toContain('sk-e2e-saved');
    await page.getByTestId('codex-key').fill('sk-replacement');
    await expect(page.getByTestId('codex-key-saved-hint')).toHaveCount(0);
    await provider.selectOption('custom');
    await expect(page.getByTestId('codex-key')).toHaveValue('');
    await expect(page.getByTestId('codex-url')).toBeVisible();
    await expect(page.getByTestId('codex-key-change')).toBeVisible();
    await provider.selectOption('official');
    await page.getByTestId('codex-save').click();
    await expect(page.getByTestId('codex-summary')).toContainText('GPT Test');
    expect(fs.readFileSync(files[0]!, 'utf8')).toBe(config);
    expect(fs.readFileSync(files[1]!, 'utf8')).toBe(auth);
  });

  test('tests the selected draft only, clears old success and blocks offline Ollama', async ({ page }) => {
    const sent: Record<string, unknown>[] = [];
    await page.route('**/agents/codex/test', route => {
      sent.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, elapsed: 12 } });
    });
    await page.route('**/agents/codex/models/ollama', route => route.fulfill({ status: 503 }));
    const provider = page.getByTestId('codex-provider');
    const button = page.getByTestId('codex-test');
    const result = page.getByTestId('codex-test-result');
    await button.click({ timeout: 4000 });
    await expect(result).toContainText('gpt-6-test');
    await provider.selectOption('ollama');
    await expect(result).toHaveCount(0);
    await expect(page.getByTestId('codex-url')).toHaveValue(getCodexPreset('ollama')!.baseUrl);
    await expect(button).toBeDisabled();
    await expect(page.getByTestId('codex-save')).toBeDisabled();
    await provider.selectOption('dashscope');
    await page.getByTestId('codex-url').fill('https://demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
    await page.getByTestId('codex-key').fill('test-only');
    await page.getByTestId('codex-model-field').selectOption('qwen3.7-max');
    await button.click();
    await expect(result).toContainText('qwen3.7-max');
    expect(sent.map(o => o.presetId)).toEqual(['official', 'dashscope']);
    expect(sent[1]).toMatchObject({ model: 'qwen3.7-max', apiKey: 'test-only',
      baseUrl: 'https://demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' });
    await expect(page.getByTestId('codex-summary')).toContainText('GPT Test');
    await provider.selectOption('inherit');
    await expect(result).toHaveCount(0);
    await button.click();
    await expect(result).toBeVisible();
    expect(sent[2]?.presetId).toBe('inherit');
  });

  test('checks local connectivity before selecting a model and never invokes inference or saves', async ({ page }) => {
    const reads: Record<string, string>[] = [];
    const writes: string[] = [];
    await page.route('**/agents/codex/models/ollama', route => {
      reads.push(route.request().postDataJSON());
      if (reads.length <= 2) return route.fulfill({ status: 503 });
      return route.fulfill({ json: { models: reads.length === 3 ? [] : [{ id: 'qwen:8b', label: 'qwen:8b' }] } });
    });
    page.on('request', req => {
      if (req.url().endsWith('/agents/codex/test') || req.method() === 'PUT' && req.url().endsWith('/agents/codex/provider')) {
        writes.push(req.url());
      }
    });
    const connect = page.getByTestId('codex-connect');
    const result = page.getByTestId('codex-connection-result');
    const infer = page.getByTestId('codex-test');
    await page.getByTestId('codex-provider').selectOption('ollama');
    await expect(page.getByTestId('codex-editor')).toContainText(/无法连接|Could not reach/);
    await expect(connect).toBeEnabled({ timeout: 2500 });
    await expect(infer).toBeDisabled();
    await connect.click();
    await expect(result).toContainText(/无法连接|Could not reach/);
    const url = 'http://192.168.1.43:11434/v1';
    await page.getByTestId('codex-url').fill(url);
    await expect(result).toHaveCount(0);
    await connect.click();
    await expect(result).toContainText(/连接成功|Connected/);
    expect(reads.at(-1)?.baseUrl).toBe(url);
    await expect(page.getByTestId('codex-save')).toBeDisabled();
    await expect(infer).toBeDisabled();
    await page.getByTestId('codex-refresh').click();
    await page.getByTestId('codex-model-field').selectOption('qwen:8b');
    await expect(infer).toBeEnabled();
    await expect(infer).toHaveText(/测试推理|Test inference/);
    expect(writes).toEqual([]);
  });

  test('uses the LAN address and optional key only on refresh, rejects failed authentication', async ({ page }) => {
    const address = 'http://192.168.1.20:1234/v1';
    const reads: Record<string, string>[] = [];
    await page.route('**/agents/codex/models/lmstudio', route => {
      const body = route.request().postDataJSON();
      reads.push(body);
      if (body.apiKey !== 'valid-test-key') return route.fulfill({ status: 401 });
      return route.fulfill({ json: { models: [{ id: 'local-one', label: 'local-one', efforts: [] }] } });
    });
    await page.getByTestId('codex-provider').selectOption('lmstudio');
    const testBtn = page.getByTestId('codex-test');
    await expect(page.getByTestId('codex-refresh')).toBeEnabled();
    await page.getByTestId('codex-url').fill(address);
    await page.getByTestId('codex-auth').selectOption('apiKey');
    await page.getByTestId('codex-key').fill('invalid-test-key');
    expect(reads).toHaveLength(1);
    await page.getByTestId('codex-connect').click();
    await expect(page.getByTestId('codex-editor')).toContainText(/认证失败|API key and access/);
    await expect(testBtn).toBeDisabled();
    await page.getByTestId('codex-key').fill('valid-test-key');
    await page.getByTestId('codex-refresh').click();
    await page.getByTestId('codex-model-field').selectOption('local-one');
    expect(reads.at(-1)).toMatchObject({ baseUrl: address, auth: 'apiKey', apiKey: 'valid-test-key' });
    await expect(testBtn).toBeEnabled();
    await page.getByTestId('codex-save').click();
    await expect(page.getByTestId('codex-summary')).toContainText('local-one');
    await expect(page.getByTestId('codex-key-saved-hint')).toBeVisible();
    await page.getByTestId('codex-url').fill(getCodexPreset('lmstudio')!.baseUrl);
    await expect(page.getByTestId('codex-key-saved-hint')).toHaveCount(0);
    await expect(testBtn).toBeDisabled();
  });

  test('custom API test uses the edited model, ignores late responses and preserves saved settings', async ({ page }) => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/agents/codex/test', async route => {
      await gate;
      await route.fulfill({ json: { ok: true, elapsed: 5 } });
    });
    const provider = page.getByTestId('codex-provider');
    await provider.selectOption('custom');
    await page.getByTestId('codex-auth').selectOption('none');
    await page.getByTestId('codex-url').fill('https://models.example.org/v1');
    await page.getByTestId('codex-model-field').fill('my-model');
    const request = page.waitForRequest('**/agents/codex/test');
    await page.getByTestId('codex-test').click();
    expect((await request).postDataJSON()).toMatchObject({ presetId: 'custom', auth: 'none', model: 'my-model' });
    await provider.selectOption('deepseek');
    release();
    await page.getByTestId('codex-model-field').selectOption('deepseek-flash');
    await expect(page.getByTestId('codex-test')).toBeDisabled();
    await expect(page.getByTestId('codex-test-result')).toHaveCount(0);
    await expect(page.getByTestId('codex-summary')).toContainText('GPT Test');
  });

  test('detects local servers and does not switch models when unavailable', async ({ page }) => {
    await page.route('**/agents/codex/models/ollama', route => route.fulfill({ json: {
      models: [{ id: 'qwen:8b', label: 'qwen:8b', efforts: [] }],
    } }));
    await page.route('**/agents/codex/models/lmstudio', route => route.fulfill({ status: 503 }));
    await page.getByTestId('codex-provider').selectOption('ollama');
    await expect(page.getByTestId('codex-key')).toHaveCount(0);
    await page.getByTestId('codex-model-field').selectOption('qwen:8b');
    await page.getByTestId('codex-save').click();
    await expect(page.getByTestId('codex-summary')).toContainText('qwen:8b');
    await page.getByTestId('codex-provider').selectOption('lmstudio');
    await expect(page.getByTestId('codex-model-field')).toBeEnabled();
    await expect(page.getByTestId('codex-save')).toBeDisabled();
    await expect(page.getByTestId('codex-summary')).toContainText('qwen:8b');
  });
});

test.describe('Hermes provider config', () => {
  // Same resolution as daemon hermes-config.ts resolveHermesHome():
  // HERMES_HOME env → win %LOCALAPPDATA%\hermes → POSIX ~/.hermes
  const hermesHome = process.env.HERMES_HOME
    || (process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'hermes')
      : path.join(os.homedir(), '.hermes'));
  const configYaml = path.join(hermesHome, 'config.yaml');
  const dotEnv = path.join(hermesHome, '.env');
  let backupDir = '';
  const backups: { src: string; bak: string }[] = [];
  const suiteCreated: string[] = []; // 跑前不存在的文件，afterAll 删掉

  test.beforeAll(() => {
    backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-e2e-backup-'));
    for (const src of [configYaml, dotEnv]) {
      if (fs.existsSync(src) && fs.statSync(src).isFile()) {
        const bak = path.join(backupDir, path.basename(src));
        fs.copyFileSync(src, bak);
        backups.push({ src, bak });
      } else {
        suiteCreated.push(src);
      }
    }
  });

  test.afterAll(() => {
    for (const { src, bak } of backups) {
      fs.copyFileSync(bak, src);
    }
    for (const src of suiteCreated) {
      fs.rmSync(src, { force: true }); // 本来就不存在的，删掉而不是留下测试垃圾
    }
    fs.rmSync(backupDir, { recursive: true, force: true });
  });

  test.beforeEach(async ({ page }) => {
    // Seed the deterministic precondition via the daemon API BEFORE goto —
    // ProviderConfig loads live hermes state on mount, and seeding afterwards
    // would race the mount-load (same reasoning as the Codex suite).
    const title = test.info().title;
    const precondition = title.includes('saved-key hint')
      // apiKey so hasKey=true at mount — the hint under test reads it
      ? { presetId: 'anthropic', apiKey: 'sk-e2e-saved' }
      // anthropic ≠ the UI's deepseek default → observable "async load applied" marker
      : { presetId: 'anthropic' };
    const seedRes = await fetch(`${DAEMON_API}/agents/hermes/provider`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(precondition),
    });
    expect(seedRes.ok, `failed to seed hermes provider precondition: ${seedRes.status}`).toBeTruthy();

    await page.goto('/');
    await page.locator('[data-view="settings"]').click();
    await expect(page.locator('.settings-shell')).toBeVisible();
    await page.locator('.settings-tab-btn').filter({ hasText: /Runtime|运行时/ }).click({ timeout: 5_000 });
    await expect(page.locator('.rt-shell')).toBeVisible();

    const hermesCard = page.locator('.rt-agent-card').filter({ hasText: 'Hermes' });
    // agent 列表是异步扫描渲染的，先等卡片出现再判断安装状态
    await hermesCard.first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
    const installed = await hermesCard.count() > 0
      && await hermesCard.locator('.rt-badge--ok').count() > 0;
    test.skip(!installed, 'Hermes Agent not installed in this environment');
  });

  test('save zai provider and verify hermes native files', async ({ page }) => {
    const hermesCard = page.locator('.rt-agent-card').filter({ hasText: 'Hermes' });
    await hermesCard.locator('.rt-provider-toggle').click();
    const panel = hermesCard.locator('.rt-provider-config');
    await expect(panel).toBeVisible();

    // hermes native-config hint shown
    await expect(panel.locator('[data-testid="hermes-config-hint"]')).toContainText('config.yaml');

    // async state load applied (seeded anthropic ≠ deepseek default) — safe to interact
    await expect(panel.locator('.rt-provider-form__select').first()).toHaveValue('anthropic');

    await panel.locator('.rt-provider-form__select').first().selectOption('zai');

    // zai pre-fills the 国内 bigmodel.cn endpoint (its keys don't work on api.z.ai)
    await expect(panel.locator('[data-testid="hermes-baseurl-field"]'))
      .toHaveValue('https://open.bigmodel.cn/api/paas/v4');

    await panel.locator('[data-testid="hermes-model-field"]').fill('glm-4.6');
    await panel.locator('.rt-provider-form__input[type="password"]').fill('sk-e2e-hermes-test');
    await panel.locator('.rt-provider-form__actions .rt-btn').first().click();
    await expect(panel.locator('.rt-provider-form__status--ok')).toBeVisible({ timeout: 5_000 });

    // daemon wrote the live hermes-native files. yaml-regex 一律容忍可选引号：
    // daemon 用 yaml Document 合并编辑，set 到既有节点会**保留该节点原有的引号
    // 风格**——真实 hermes 安装器的模板标量全是带引号的（provider: "anthropic"），
    // 所以真机上写出来是 `provider: "zai"`；CI（无 hermes → skip） never exercises
    // this. 2026-10-09 首次真机全量 E2E 三个用例全挂在无引号正则上。
    const yaml = fs.readFileSync(configYaml, 'utf8');
    expect(yaml).toMatch(/provider:\s*"?zai"?/);
    expect(yaml).toMatch(/default:\s*"?glm-4\.6"?/);
    const env = fs.readFileSync(dotEnv, 'utf8');
    expect(env).toMatch(/^GLM_API_KEY=sk-e2e-hermes-test$/m);
    expect(env).toMatch(/^GLM_BASE_URL=https:\/\/open\.bigmodel\.cn\/api\/paas\/v4$/m);

    // GET provider reflects live state, never the key itself
    const state = await page.evaluate(async (api) => {
      const res = await fetch(`${api}/agents/hermes/provider`);
      return res.json();
    }, DAEMON_API);
    expect(state.presetHint).toBe('zai');
    expect(state.hasKey).toBe(true);
    expect(JSON.stringify(state)).not.toContain('sk-e2e-hermes-test');
  });

  test('save deepseek provider and verify hermes native files', async ({ page }) => {
    const hermesCard = page.locator('.rt-agent-card').filter({ hasText: 'Hermes' });
    await hermesCard.locator('.rt-provider-toggle').click();
    const panel = hermesCard.locator('.rt-provider-config');
    await expect(panel).toBeVisible();

    // async state load applied (seeded anthropic ≠ deepseek default) — safe to interact
    await expect(panel.locator('.rt-provider-form__select').first()).toHaveValue('anthropic');

    await panel.locator('.rt-provider-form__select').first().selectOption('deepseek');

    // deepseek supports a DEEPSEEK_BASE_URL override but pre-fills nothing —
    // hermes's built-in endpoint (api.deepseek.com/v1) applies while blank
    await expect(panel.locator('[data-testid="hermes-baseurl-field"]')).toHaveValue('');

    await panel.locator('[data-testid="hermes-model-field"]').fill('deepseek-chat');
    await panel.locator('.rt-provider-form__input[type="password"]').fill('sk-e2e-deepseek');
    await panel.locator('.rt-provider-form__actions .rt-btn').first().click();
    await expect(panel.locator('.rt-provider-form__status--ok')).toBeVisible({ timeout: 5_000 });

    // daemon wrote the live hermes-native files
    const yaml = fs.readFileSync(configYaml, 'utf8');
    expect(yaml).toMatch(/provider:\s*"?deepseek"?/);
    expect(yaml).toMatch(/default:\s*"?deepseek-chat"?/);
    const env = fs.readFileSync(dotEnv, 'utf8');
    expect(env).toMatch(/^DEEPSEEK_API_KEY=sk-e2e-deepseek$/m);

    // GET provider reflects live state, never the key itself
    const state = await page.evaluate(async (api) => {
      const res = await fetch(`${api}/agents/hermes/provider`);
      return res.json();
    }, DAEMON_API);
    expect(state.presetHint).toBe('deepseek');
    expect(state.hasKey).toBe(true);
    expect(JSON.stringify(state)).not.toContain('sk-e2e-deepseek');
  });

  test('shows saved-key hint when .env already has a key', async ({ page }) => {
    // beforeEach seeded anthropic + apiKey BEFORE mount → mount-load sees hasKey=true
    const hermesCard = page.locator('.rt-agent-card').filter({ hasText: 'Hermes' });
    await hermesCard.locator('.rt-provider-toggle').click();
    const panel = hermesCard.locator('.rt-provider-config');
    await expect(panel).toBeVisible();

    // Secrets never round-trip to the UI — the field stays empty…
    const keyInput = panel.locator('.rt-provider-form__input[type="password"]');
    await expect(keyInput).toHaveValue('');
    // …but the saved-key hint makes that explicit instead of looking "unsaved"
    await expect(panel.locator('[data-testid="hermes-key-saved-hint"]')).toBeVisible();

    // Typing a replacement key hides the hint
    await keyInput.fill('sk-replacement');
    await expect(panel.locator('[data-testid="hermes-key-saved-hint"]')).toHaveCount(0);
  });

  test('custom provider requires base url and writes config.yaml only', async ({ page }) => {
    const hermesCard = page.locator('.rt-agent-card').filter({ hasText: 'Hermes' });
    await hermesCard.locator('.rt-provider-toggle').click();
    const panel = hermesCard.locator('.rt-provider-config');
    await expect(panel.locator('.rt-provider-form__select').first()).toHaveValue('anthropic');

    await panel.locator('.rt-provider-form__select').first().selectOption('custom');
    const baseUrlField = panel.locator('[data-testid="hermes-baseurl-field"]');
    await expect(baseUrlField).toBeVisible();
    await expect(baseUrlField).toHaveValue(''); // custom starts empty

    // Save without base url → daemon 400 → error status, no success
    await panel.locator('[data-testid="hermes-model-field"]').fill('gpt-x');
    await panel.locator('.rt-provider-form__input[type="password"]').fill('sk-e2e-custom');
    await panel.locator('.rt-provider-form__actions .rt-btn').first().click();
    await expect(panel.locator('.rt-provider-form__status--err')).toBeVisible({ timeout: 5_000 });

    // Fill base url → save succeeds; everything lands in config.yaml (custom
    // has no envKey — key travels as model.api_key, endpoint as model.base_url)
    await baseUrlField.fill('https://relay.e2e.example/v1');
    await panel.locator('.rt-provider-form__actions .rt-btn').first().click();
    await expect(panel.locator('.rt-provider-form__status--ok')).toBeVisible({ timeout: 5_000 });

    const yaml = fs.readFileSync(configYaml, 'utf8');
    expect(yaml).toMatch(/provider:\s*"?custom"?/);
    expect(yaml).toMatch(/base_url:\s*"?https:\/\/relay\.e2e\.example\/v1"?/);
    expect(yaml).toMatch(/api_key:\s*"?sk-e2e-custom"?/);
    // the seeded anthropic key stays in .env, but no custom key is written there
    const env = fs.existsSync(dotEnv) ? fs.readFileSync(dotEnv, 'utf8') : '';
    expect(env).not.toContain('sk-e2e-custom');
  });
});

test.describe('dsh provider config', () => {
  // dsh credentials live in ~/.molio/config.json (agents.dsh.env) — dsh reads
  // DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL solely from env (no backing file).
  // Back the stored config up and restore it so the suite never clobbers a
  // real DeepSeek key.
  let originalDshConfig: { env?: Record<string, string> } | null = null;

  test.beforeAll(async ({ request }) => {
    const res = await request.get(`${DAEMON_API}/config/agents/dsh`);
    if (res.ok()) originalDshConfig = await res.json();
  });

  test.afterAll(async ({ request }) => {
    if (originalDshConfig === null) return; // daemon unreachable — don't wipe blindly
    await request.put(`${DAEMON_API}/config/agents/dsh`, {
      data: { env: originalDshConfig.env ?? {} },
    });
  });

  /** Navigate to Settings → Runtimes and return the dsh agent card. */
  async function openDshCard(page: import('@playwright/test').Page) {
    await page.goto('/');
    await page.locator('[data-view="settings"]').click();
    await expect(page.locator('.settings-shell')).toBeVisible();
    await page.locator('.settings-tab-btn').filter({ hasText: /Runtime|运行时/ }).click({ timeout: 5_000 });
    await expect(page.locator('.rt-shell')).toBeVisible();

    const dshCard = page.locator('.rt-agent-card').filter({ hasText: 'DeepSeek Harness' });
    // agent 列表是异步扫描渲染的，先等卡片出现再判断安装状态
    await dshCard.first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
    return dshCard;
  }

  test.beforeEach(async ({ page }) => {
    const dshCard = await openDshCard(page);
    // The provider config panel only renders for available agents; skip
    // gracefully where dsh isn't installed (CI).
    const installed = await dshCard.count() > 0
      && await dshCard.locator('.rt-badge--ok').count() > 0;
    test.skip(!installed, 'dsh not installed in this environment');
  });

  test('dsh provider form: env-only key field, custom base URL, no model mapping', async ({ page }) => {
    const dshCard = await openDshCard(page);
    await dshCard.locator('.rt-provider-toggle').click();
    const panel = dshCard.locator('.rt-provider-config');
    await expect(panel).toBeVisible();

    // Provider select offers exactly the two dsh presets
    const select = panel.locator('.rt-provider-form__select');
    await expect(select).toBeVisible();
    const optionValues = await select.locator('option').evaluateAll((els) => els.map((e) => (e as HTMLOptionElement).value));
    expect(optionValues).toEqual(['deepseek', 'custom']);

    // The API key field shows even for the official preset — dsh reads
    // DEEPSEEK_API_KEY solely from env, so a key is always required.
    await expect(panel.locator('.rt-provider-form__input[type="password"]')).toBeVisible();
    const apiKeyLink = panel.locator('.rt-provider-form__link').filter({ hasText: 'API Key' });
    await expect(apiKeyLink).toHaveAttribute('href', 'https://platform.deepseek.com/api_keys');

    // dsh models arrive at runtime via ACP configOptions → no model-mapping UI
    await expect(panel.locator('.rt-provider-mapping-toggle')).toHaveCount(0);
    // Official preset → no base URL override field
    await expect(panel.locator('[data-testid="dsh-base-url-field"]')).toHaveCount(0);

    // Switching to custom reveals the Messages-compatible base URL field
    await select.selectOption('custom');
    const baseUrl = panel.locator('[data-testid="dsh-base-url-field"]');
    await expect(baseUrl).toBeVisible();
    await expect(baseUrl).toHaveAttribute('placeholder', 'https://api.deepseek.com/anthropic');
  });

  test('save dsh custom config, verify persistence + detection after reload', async ({ page }) => {
    const dshCard = await openDshCard(page);
    await dshCard.locator('.rt-provider-toggle').click();
    const panel = dshCard.locator('.rt-provider-config');
    await expect(panel).toBeVisible();

    await panel.locator('.rt-provider-form__select').selectOption('custom');
    await panel.locator('[data-testid="dsh-base-url-field"]').fill('https://api.example.com/anthropic');
    await panel.locator('.rt-provider-form__input[type="password"]').fill('sk-e2e-dsh-test');
    await panel.locator('.rt-provider-form__actions .rt-btn').first().click();
    await expect(panel.locator('.rt-provider-form__status--ok')).toBeVisible({ timeout: 5_000 });

    // Daemon persisted env into ~/.molio/config.json (agents.dsh.env)
    const response = await page.evaluate(async (api) => {
      const res = await fetch(`${api}/config/agents/dsh`);
      return res.json();
    }, DAEMON_API);
    expect(response.env?.['DEEPSEEK_API_KEY']).toBe('sk-e2e-dsh-test');
    expect(response.env?.['DEEPSEEK_BASE_URL']).toBe('https://api.example.com/anthropic');

    // Full reload — the mount-time load must detect the custom provider from
    // the persisted env (detectDshProvider keys off DEEPSEEK_BASE_URL).
    const reloadedCard = await openDshCard(page);
    await expect(reloadedCard.locator('.rt-provider-toggle__current')).toHaveText(/Custom/i, { timeout: 10_000 });
    await reloadedCard.locator('.rt-provider-toggle').click();
    const reopened = reloadedCard.locator('.rt-provider-config');
    await expect(reopened.locator('.rt-provider-form__select')).toHaveValue('custom');
    await expect(reopened.locator('[data-testid="dsh-base-url-field"]'))
      .toHaveValue('https://api.example.com/anthropic');
  });

  // Error-driven regression (2026-10-05): saving the OFFICIAL preset used to
  // persist DEEPSEEK_BASE_URL: '' — dsh resolves the endpoint with `??`, an
  // empty string is not nullish, `new URL('')` throws TypeError: Invalid URL,
  // both llm-deepseek entries fail to activate and ACP initialize dies with
  // -32603 ("at file:///…/.dsh/profiles/acp/#include"). The official preset
  // must OMIT the key entirely.
  test('save dsh official config omits DEEPSEEK_BASE_URL entirely', async ({ page }) => {
    const dshCard = await openDshCard(page);
    await dshCard.locator('.rt-provider-toggle').click();
    const panel = dshCard.locator('.rt-provider-config');
    await expect(panel).toBeVisible();

    // Start from custom with a URL, then switch back to official — the saved
    // env must drop the key, not blank it.
    await panel.locator('.rt-provider-form__select').selectOption('custom');
    await panel.locator('[data-testid="dsh-base-url-field"]').fill('https://api.example.com/anthropic');
    await panel.locator('.rt-provider-form__select').selectOption('deepseek');
    await panel.locator('.rt-provider-form__input[type="password"]').fill('sk-e2e-official');
    await panel.locator('.rt-provider-form__actions .rt-btn').first().click();
    await expect(panel.locator('.rt-provider-form__status--ok')).toBeVisible({ timeout: 5_000 });

    const response = await page.evaluate(async (api) => {
      const res = await fetch(`${api}/config/agents/dsh`);
      return res.json();
    }, DAEMON_API);
    expect(response.env?.['DEEPSEEK_API_KEY']).toBe('sk-e2e-official');
    expect(response.env).toBeDefined();
    expect(Object.keys(response.env ?? {})).not.toContain('DEEPSEEK_BASE_URL');

    // Reload → provider detection reads back as official.
    const reloadedCard = await openDshCard(page);
    await expect(reloadedCard.locator('.rt-provider-toggle__current')).toHaveText(/DeepSeek/i, { timeout: 10_000 });
  });

  test('clean up: reset dsh env via API', async ({ page }) => {
    await page.evaluate(async (api) => {
      await fetch(`${api}/config/agents/dsh`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ env: {} }),
      });
    }, DAEMON_API);

    const response = await page.evaluate(async (api) => {
      const res = await fetch(`${api}/config/agents/dsh`);
      return res.json();
    }, DAEMON_API);
    expect(response.env?.['DEEPSEEK_API_KEY'] ?? '').toBe('');
    expect(response.env?.['DEEPSEEK_BASE_URL'] ?? '').toBe('');
  });
});
