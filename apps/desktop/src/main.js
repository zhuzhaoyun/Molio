import { registerDatabaseMove, registerStorageActions, scheduleMaintenance } from './storage.js';
import { registerVoice } from './voice/ipc.js';
import { app, session, BrowserWindow, dialog, ipcMain, safeStorage, shell, Menu } from 'electron';
import { createDraftSetting } from './file-review-setting.js';
import { registerFileReview } from './file-review-ipc.js';
import { spawn, execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupAutoUpdater } from './updater.js';
import { log, getLogPath, getLogDir } from './logger.js';
import { startFetchServer } from './wiki-fetcher.js';
import { openFeishuLogin, getFeishuLoginStatus } from './wiki-fetcher-login.js';
import { startCryptoServer, stopCryptoServer } from './crypto-server.js';
import { startAuthStatusPolling } from './auth-status-watch.js';
import { CappedBuffer } from './capped-buffer.js';
import { createVaultRecency } from './vault-recency.js';
import { createRendererReadiness } from './renderer-readiness.js';
import { createRevealGate, createLoadWatchdog, APP_LOAD_REVEAL_TIMEOUT_MS, APP_LOAD_TIMEOUT_MS } from './window-reveal.js';
import { decideNavigation, shouldClearReadiness } from './navigation-policy.js';

const errMsg = (err) => (err instanceof Error ? err.message : String(err));

// Dynamic import: monitoring-bundle.mjs is an esbuild-generated artifact
// (gitignored, produced by scripts/prepare-resources.mjs). In dev mode the
// file may not exist on a clean checkout before `prepare` runs, and a static
// import would throw at module evaluation — before the Electron ready event — crashing
// the app. This contradicts monitoring.js's design that "SDK init failure
// must never block app startup". try/catch keeps monitoring optional.
let initMonitoring = async () => null;
try {
  const mod = await import('./monitoring-bundle.mjs');
  if (typeof mod.initMonitoring === 'function') initMonitoring = mod.initMonitoring;
} catch (err) {
  log('warn', 'monitoring', `monitoring bundle not loaded: ${errMsg(err)}`);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** App icon for the window/dock in dev mode; packaged apps embed their own (build/icon.*). */
const DEV_APP_ICON = path.join(__dirname, '..', 'build', 'icon.png');

const PROTOCOL = 'molio';

/** Local daemon port (dev and production both bind :3100). Single source — no magic copies.
 *  MOLIO_PORT overrides it (E2E runs a second instance beside the installed app). */
const DAEMON_PORT = Number(process.env.MOLIO_PORT) || 3100;

/** Base URL of the local daemon. */
const DAEMON_BASE = `http://localhost:${DAEMON_PORT}`;

/**
 * Origins allowed to navigate in place inside an app window: the daemon
 * (production app) and the vite dev server (dev mode). Anything else is an
 * external site and is redirected to the system browser by the will-navigate
 * handler in createWindow. Kept at module scope so createWindow's body stays
 * free of daemon-URL references (guarded by test/daemon-startup.test.js).
 */
const APP_ORIGINS = new Set([DAEMON_BASE, 'http://localhost:5173']);

/**
 * Official cloud auth endpoint (用户模块). Built-in default for packaged builds
 * so end users can sign in with zero configuration. An explicit MOLIO_AUTH_URL
 * env var (私有化部署 / Docker / 测试) always takes precedence.
 */
const DEFAULT_AUTH_URL = 'https://auth.molio.cn';

/** Rebuild the macOS dock menu at most this often (vault list changes live in the web layer). */
const DOCK_REFRESH_THROTTLE_MS = 3000;

/**
 * Bounded wait for ARMS SDK init before creating the first window (ms).
 * autoInject requires init to precede window creation, but a hung init
 * (weak network / SDK issue) must never hold startup hostage — after the
 * timeout we create the window anyway and accept losing renderer-side
 * collectors for it (main-process collectors are unaffected).
 */
const MONITORING_INIT_TIMEOUT_MS = 2000;

// Set app name before any other app API calls — this controls the display name
// shown in Windows protocol association dialogs ("要打开 Molio 吗?").
app.name = 'Molio';

// Windows: the AppUserModelID must equal build.appId in package.json. The NSIS
// installer stamps that ID onto its shortcuts; without it, windows get an
// auto-generated AUMID matching no shortcut, so the taskbar Jump List name,
// pinning and toast notifications fall back to the exe's FileDescription
// (which older unpatched builds show as "Electron").
// The trailing marker comment is load-bearing: packaging tests assert on it.
app.setAppUserModelId('com.molio.desktop'); // molio:aumid-call

/** All open application windows (feishu login windows are NOT tracked here). */
const appWindows = new Set();
const draftSetting = createDraftSetting({ userData: app.getPath('userData'), dialog, base: DAEMON_BASE });
let pruneHistory;
const showFileHistory = registerFileReview({
  onMaintenanceReady: prune => { pruneHistory = prune; },
  isReadOnly: draftSetting.isBlocked,
  ipcMain, dialog, BrowserWindow, appWindows, base: DAEMON_BASE, shell, Menu,
  origin: () => isDevMode() ? 'http://localhost:5173' : DAEMON_BASE,
  storage: path.join(app.getPath('userData'), 'file-history'),
});
/** Most recently focused application window — target for second-instance/activate. */
let lastFocusedAppWindow = null;
/**
 * Per-webContents renderer readiness — decides whether a molio://open can be
 * delivered in-page (IPC) or must fall back to a full loadURL. The clearing
 * rules live in renderer-readiness.js; they are what makes the difference
 * between "the clip opens the file" and "the clip reloads the window and wipes
 * the reply the user is watching".
 */
const rendererStates = createRendererReadiness();
let daemonProcess = null;
let stopAuthStatusPolling = null;

// 当前登录的 Molio userId（ULID，未登录为 null）。由 auth-status-watch 轮询
// daemon /api/auth/status 维护，经 initMonitoring 的 getUserId 注入 ARMS
// beforeReport → bundle.user.id。SDK 无 setUser API，这是唯一注入点。
// 刻意只存 id 不存邮箱——监控归因不带 PII。
let molioUserId = null;

let daemonReady = false;
let voice;
/** Recently-opened vault LRU (macOS dock 「最近使用的知识库」). Created on ready. */
let vaultRecency = null;
/** Last epoch-ms the dock menu was rebuilt — throttle guard for focus-refresh. */
let lastDockRefresh = 0;

// On macOS, closing the window hides it instead of destroying it, so the
// user can reopen instantly from the dock. When the app is force-quitting
// (Cmd+Q / dock-quit), this flag is set to true so the close handler lets
// the window actually close.
let forceQuit = false;

/** Whether the app is running in development mode (not packaged) */
function isDevMode() {
  return !app.isPackaged;
}

/** Start the daemon in production mode using Electron's embedded Node.js */
async function startDaemonProduction() {
  const daemonEntry = path.join(process.resourcesPath, 'daemon', 'daemon.mjs');
  const webStaticDir = path.join(process.resourcesPath, 'web');

  log('info', 'main', `Starting daemon: ${daemonEntry}`);
  log('info', 'main', `Using Electron binary: ${process.execPath}`);

  // Start both helper servers IN PARALLEL — they are independent (wiki/docx
  // fetcher for feishu pre-fetch; safeStorage crypto RPC for auth tokens) and
  // each is just a random-port listen. Sequential awaits here added latency
  // to the cold-start serial chain for no reason.
  //
  // - wiki fetcher: Port 0 → OS assigns a free port; passed to the daemon via
  //   env so the feishu service can pre-fetch wiki content before dispatching
  //   to the agent. Failure is non-fatal — daemon skips the pre-fetch step and
  //   the agent sees the bare URL (with a "未启用桌面端抓取" note).
  // - crypto server: daemon (ELECTRON_RUN_AS_NODE) has no Electron API, so it
  //   RPC's us to encrypt/decrypt the auth token file (Win=DPAPI / mac=Keychain).
  //   Only started when encryption is actually available — on Linux without a
  //   keychain we deliberately fall back to the plaintext baseline (设计 §八 D3)
  //   by NOT setting the port env, instead of advertising crypto that 503s
  //   every call (which would leave tokens unpersisted).
  const [wikiFetchPort, cryptoInfo] = await Promise.all([
    startFetchServer().catch((err) => {
      log('warn', 'main', `wiki fetch server failed to start: ${err?.message ?? err}`);
      return null;
    }),
    (async () => {
      try {
        if (!safeStorage.isEncryptionAvailable()) {
          log('info', 'main', 'safeStorage encryption unavailable — auth tokens use plaintext baseline (D3)');
          return null;
        }
        // Per-launch fresh shared secret: injected into daemon env alongside the
        // port; crypto-server validates the Bearer on every call. The random port
        // alone is not a security boundary (local processes can scan for it) —
        // the secret is what stops other local processes using encrypt/decrypt.
        const token = randomBytes(24).toString('base64url');
        const port = await startCryptoServer(
          {
            isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
            encryptString: (plaintext) => safeStorage.encryptString(plaintext),
            decryptString: (data) => safeStorage.decryptString(data),
          },
          { token },
        );
        return { port, token };
      } catch (err) {
        log('warn', 'main', `crypto server failed to start: ${err?.message ?? err}`);
        return null;
      }
    })(),
  ]);

  return new Promise((resolve, reject) => {
    // Use Electron's embedded Node.js to run the daemon.
    // ELECTRON_RUN_AS_NODE=1 makes the Electron binary behave as a standard Node.js process,
    // eliminating the need for users to install Node.js separately.
    const daemonEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      MOLIO_PORT: String(DAEMON_PORT),
      MOLIO_STATIC_DIR: webStaticDir,
      MOLIO_DOCUMENTS_DIR: app.getPath('documents'),
      // 自助诊断用：真实应用版本 + 主进程日志目录（后台服务异常退出的唯一可靠记录）
      MOLIO_APP_VERSION: app.getVersion(),
      MOLIO_MAIN_LOG_DIR: getLogDir(),
    };
    // 云端认证地址：显式设置的 MOLIO_AUTH_URL（私有化/Docker/测试）优先；
    // 缺省或纯空白（与 daemon auth-client 的 trim 语义一致）时注入内置官方地址，
    // 否则打包客户端 isConfigured()=false，登录表单直接隐藏。
    if (!String(daemonEnv.MOLIO_AUTH_URL ?? '').trim()) {
      daemonEnv.MOLIO_AUTH_URL = DEFAULT_AUTH_URL;
    }
    if (wikiFetchPort) daemonEnv.MOLIO_DESKTOP_FETCH_PORT = String(wikiFetchPort);
    if (cryptoInfo) {
      daemonEnv.MOLIO_DESKTOP_CRYPTO_PORT = String(cryptoInfo.port);
      daemonEnv.MOLIO_DESKTOP_CRYPTO_TOKEN = cryptoInfo.token;
    }
    daemonProcess = spawn(process.execPath, [daemonEntry], {
      env: daemonEnv,
      stdio: 'pipe',
    });

    // Collect stderr/stdout for diagnostics if daemon fails to start.
    // Capped buffers: the previous plain arrays pushed every line forever,
    // so a day of runtime left a day of daemon output sitting in main
    // process memory. The tail (200 lines) is all exit diagnostics need.
    const stderrChunks = new CappedBuffer(200);
    const stdoutChunks = new CappedBuffer(200);
    let started = false;
    let startupTimer = null;

    daemonProcess.stdout?.on('data', (data) => {
      const msg = data.toString().trim();
      stdoutChunks.push(msg);
      log('info', 'daemon', msg);
      if (msg.includes('listening on')) {
        started = true;
        clearTimeout(startupTimer);
        resolve();
      }
    });

    // Line-buffer daemon stderr: stderr 'data' events arrive as arbitrary chunks
    // (not aligned to newlines), so we accumulate and split on \n.
    //
    // Tiered forwarding to reduce ARMS noise:
    // - Lines containing real error indicators → console.error → ARMS
    //   consoleError collector → 异常统计. '[daemon]' prefix for filtering.
    // - Everything else (Node.js deprecation warnings, experimental API
    //   notices, debug output) → console.log → local log only, NOT
    //   captured by ARMS. This prevents non-actionable noise from
    //   flooding 异常统计 and filling the offline queue.
    // try/catch guards against any SDK throw breaking daemon log handling.
    const ERROR_LINE_RE = /\b(Error|FATAL|Exception|panic|ECONNREFUSED|ECONNRESET|ENOMEM)\b/;
    let stderrBuf = '';
    const flushDaemonLine = (line) => {
      if (!line) return;
      stderrChunks.push(line);
      if (ERROR_LINE_RE.test(line)) {
        log('error', 'daemon', line);
        try { console.error('[daemon] ' + line); } catch {}
      } else {
        log('info', 'daemon', line);
        try { console.log('[daemon] ' + line); } catch {}
      }
    };
    daemonProcess.stderr?.on('data', (data) => {
      stderrBuf += data.toString();
      let idx;
      while ((idx = stderrBuf.indexOf('\n')) >= 0) {
        const line = stderrBuf.slice(0, idx).trim();
        stderrBuf = stderrBuf.slice(idx + 1);
        flushDaemonLine(line);
      }
    });

    daemonProcess.on('exit', (code, signal) => {
      // Flush any trailing partial line left in the buffer.
      flushDaemonLine(stderrBuf.trim());
      stderrBuf = '';
      clearTimeout(startupTimer);
      log('error', 'main', `daemon exited with code=${code} signal=${signal}`);
      if (!started) {
        // The daemon died before printing "listening on". Reject right away:
        // without this the startup promise would sit out the full 30s timer
        // before failing, leaving the window blank/spinning for half a minute
        // with zero feedback. (A post-ready exit is killDaemon's territory —
        // the promise is long settled, so this only affects the startup race.)
        reject(new Error(`daemon exited early (code=${code}, signal=${signal})`));
      }
      if (code !== 0 && code !== null) {
        if (stdoutChunks.length > 0) {
          log('error', 'main', `daemon stdout tail:\n${stdoutChunks.toArray().join('\n')}`);
        }
        if (stderrChunks.length > 0) {
          log('error', 'main', `daemon stderr tail:\n${stderrChunks.toArray().join('\n')}`);
        }
      }
      daemonProcess = null;
    });

    daemonProcess.on('error', (err) => {
      clearTimeout(startupTimer);
      log('error', 'main', `daemon spawn error: ${err?.message ?? err}`);
      reject(err);
    });

    // Timeout fallback — reject so caller can skip loadApp().
    // 30s (was 10s): on a first launch after packaging, cold-cache startup work
    // (port-occupant kill, Node bundle load, DB init) can legitimately take
    // several seconds before the daemon prints "listening on". 10s produced
    // false "后端服务启动失败" error pages that a restart "fixed".
    startupTimer = setTimeout(() => {
      if (!started) {
        log('warn', 'main', 'daemon startup timeout (30s) — rejecting');
        reject(new Error('Daemon startup timeout'));
      }
    }, 30000);
  });
}

/**
 * Build the application menu. Multi-window replaces the default menu, so the
 * standard Edit/View/Window roles are kept (copy/paste/DevTools depend on
 * them). 「文件 → 新窗口」 is a click-only menu item — deliberately NO ⌘N/Ctrl+N
 * accelerator, so a bare one-key press on any page can't open a window.
 * Contextual new-window entries remain (KB dropdown, tab context menu, macOS
 * Dock, Windows Jump List); page-specific shortcuts come later.
 */
function buildAppMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      // role:fileMenu → the label follows the system language (File/文件), so it
      // stays consistent with the role-based Edit/View/Window menus (hardcoding
      // label:'文件' would leave a lone Chinese item on English systems).
      role: 'fileMenu',
      submenu: [
        { label: '新窗口', click: () => openNewWindowFromFocused() },
        draftSetting.menuItem(),
        { label: 'AI 文件历史与恢复', click: () => void showFileHistory(BrowserWindow.getFocusedWindow()) },
        ...(isMac ? [] : [{ role: 'quit', label: '退出' }]),
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Open a new window loading the given SPA path ('' = the app landing view). */
function openNewWindowAt(path = '') {
  const newWin = createWindow({ url: path });
  if (!isDevMode() && daemonReady) loadAppWindow(newWin, path);
  return newWin;
}

/** Open a new window that clones the focused window's current path+query. */
function openNewWindowFromFocused() {
  const win = lastFocusedAppWindow ?? appWindows.values().next().value;
  // Before the daemon is up there is nothing useful to clone and the window
  // would stay blank — focus the first window instead.
  if (!isDevMode() && !daemonReady) {
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
    return;
  }
  let url = '';
  if (win && !win.isDestroyed()) {
    try {
      const current = win.webContents.getURL();
      if (current) {
        const u = new URL(current);
        url = u.pathname + u.search;
      }
    } catch { url = ''; }
  }
  openNewWindowAt(url);
}

/** Open a new window directly into a vault (dock 「最近使用的知识库」 click). */
function openVaultInNewWindow(vaultId) {
  if (typeof vaultId !== 'string' || vaultId.length === 0) return;
  vaultRecency?.touch(vaultId);
  openNewWindowAt(`/knowledge?vault=${encodeURIComponent(vaultId)}`);
}

/** Build the macOS dock menu template: New Window + recently-used vaults. */
function buildDockMenu(vaults) {
  const vaultItems = vaults.length > 0
    ? vaults.map((v) => ({ label: v.name || v.id, click: () => openVaultInNewWindow(v.id) }))
    : [{ label: '暂无知识库', enabled: false }];
  return Menu.buildFromTemplate([
    { label: '新窗口', click: () => openNewWindowFromFocused() },
    { type: 'separator' },
    { label: '最近使用的知识库', submenu: vaultItems },
  ]);
}

/**
 * Fetch the vault list from the daemon and (re)build the dock menu.
 * Best-effort: daemon not up yet / fetch failure leaves the current menu in
 * place (the initial build keeps 「新窗口」 usable even with no vaults).
 */
async function refreshDockMenu() {
  if (process.platform !== 'darwin' || !app.dock || !vaultRecency) return;
  let vaults = [];
  try {
    const res = await fetch(`${DAEMON_BASE}/api/knowledge/vaults`, {
      headers: { Prefer: 'return=minimal' },
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const body = await res.json();
      vaults = Array.isArray(body.vaults) ? body.vaults : [];
    }
  } catch {
    // Daemon unreachable — keep whatever menu is already set.
  }
  // Rank by recency: vaults the user actually opened first, then the rest.
  const recent = new Set(vaultRecency.orderedIds());
  const ranked = [
    ...vaults.filter((v) => recent.has(v.id)),
    ...vaults.filter((v) => !recent.has(v.id)),
  ];
  app.dock.setMenu(buildDockMenu(ranked));
}

/**
 * Vault id → display name cache for per-window titles. Fetched lazily from the
 * daemon; a cache miss (vault created/renamed after the first fetch) triggers
 * one refetch. Stays null while the daemon is unreachable so the next
 * navigation retries.
 */
let vaultNameCache = null;

async function resolveVaultName(vaultId) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!vaultNameCache) {
      try {
        const res = await fetch(`${DAEMON_BASE}/api/knowledge/vaults`, {
      headers: { Prefer: 'return=minimal' },
      signal: AbortSignal.timeout(2500),
    });
        const body = res.ok ? await res.json() : {};
        const vaults = Array.isArray(body.vaults) ? body.vaults : [];
        vaultNameCache = new Map(vaults.map((v) => [v.id, v.name || v.id]));
      } catch {
        return null;
      }
    }
    if (vaultNameCache.has(vaultId)) return vaultNameCache.get(vaultId);
    vaultNameCache = null;
  }
  return null;
}

/**
 * Windows taskbar hover previews and Alt+Tab show the per-window title — with
 * N windows all titled "Molio" there is no way to tell them apart. Lead with
 * the vault name; non-vault pages (home/chat) keep the plain app name. The
 * sequence number drops stale async results when navigations arrive faster
 * than the daemon answers.
 */
const windowTitleSeq = new WeakMap();

async function updateWindowTitle(win, vaultId) {
  const seq = (windowTitleSeq.get(win) || 0) + 1;
  windowTitleSeq.set(win, seq);
  const name = vaultId ? await resolveVaultName(vaultId) : null;
  if (win.isDestroyed() || windowTitleSeq.get(win) !== seq) return;
  win.setTitle(name ? `${name} — Molio` : 'Molio');
}

/** Throttled refresh — vault list changes happen inside web windows we can't observe. */
function throttleRefreshDockMenu() {
  const now = Date.now();
  if (now - lastDockRefresh < DOCK_REFRESH_THROTTLE_MS) return;
  lastDockRefresh = now;
  void refreshDockMenu();
}

/** Windows taskbar Jump List: a "New Window" task (launcher-style, Windows only). */
function buildJumpList() {
  // Dev mode: process.execPath is node_modules/electron/dist/electron.exe, NOT the
  // packaged Molio.exe. A task whose program points at it launches bare Electron
  // (no app path) → the Electron default page, and the primary instance never sees
  // a second-instance event. The task only makes sense against the packaged exe.
  if (isDevMode()) return;
  if (process.platform !== 'win32' || typeof app.setUserTasks !== 'function') return;
  app.setUserTasks([
    {
      program: process.execPath,
      arguments: '--new-window',
      title: '新窗口',
      description: '打开一个新窗口',
      iconPath: process.execPath,
      iconIndex: 0,
    },
  ]);
}

/** Wire the recency LRU to a small JSON file under userData (best-effort IO). */
function initVaultRecency() {
  const recencyFile = path.join(app.getPath('userData'), 'vault-recency.json');
  vaultRecency = createVaultRecency({
    read: () => {
      try { return JSON.parse(readFileSync(recencyFile, 'utf-8')); } catch { return null; }
    },
    write: (entries) => {
      try {
        mkdirSync(path.dirname(recencyFile), { recursive: true });
        writeFileSync(recencyFile, JSON.stringify(entries), 'utf-8');
      } catch (err) {
        log('warn', 'main', `vault-recency persist failed: ${errMsg(err)}`);
      }
    },
  });
}

/**
 * Create an application window.
 *
 * In production the window stays hidden (show: false) until the daemon is
 * ready and the real app URL has finished loading — then `loadAppWindow()`
 * shows it. We deliberately do NOT load splash.html first: the ARMS Browser
 * SDK auto-injection uses a per-webContents WeakSet, so a splash → app
 * navigation would inject the SDK into the splash page (whose JS context is
 * destroyed on navigation) and skip the real app, leaving API monitoring,
 * renderer JS errors, and interaction tracking all empty in the ARMS
 * console. One navigation = one injection = correct behaviour.
 *
 * The `backgroundColor` matches the app's dark theme so the brief blank
 * window (visible in the taskbar) doesn't flash white.
 *
 * `url` is the SPA path to load (e.g. "/knowledge?vault=abc"); dev mode
 * appends it to the Vite dev server, production passes it to loadAppWindow().
 */
function createWindow({ url = '' } = {}) {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'Molio',
    show: false,
    backgroundColor: '#0d1117',
    // Dev mode (non-packaged) has no exe/bundle icon — set the window/taskbar
    // icon explicitly so it isn't Electron's default. Packaged apps embed the
    // icon in the exe/.app, so this file may not exist there.
    ...(existsSync(DEV_APP_ICON) ? { icon: DEV_APP_ICON } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  appWindows.add(win);
  // webContents.id is stable for the life of this window; capture it once so the
  // closed/navigation handlers below don't touch win.webContents after
  // destruction (reading webContents.id post-destroy is unreliable).
  const wcId = win.webContents.id;
  win.on('focus', () => { lastFocusedAppWindow = win; });
  win.on('closed', () => {
    voice?.release(wcId);
    appWindows.delete(win);
    if (lastFocusedAppWindow === win) lastFocusedAppWindow = null;
    rendererStates.forget(wcId);
  });

  // Readiness is cleared ONLY when the renderer really goes away. Deliberately
  // NOT `did-start-loading`: that also fires for same-document SPA navigation
  // (pushState / hash) and subframe loads, which leave the React tree — and its
  // molio:navigate listener — perfectly alive. Clearing there made every clip
  // after one in-app route change reload the window and kill the in-flight
  // reply. See renderer-readiness.js.
  win.webContents.on('did-start-navigation', (details) => {
    /* did-start-navigation 先于 will-navigate 触发（Electron 事件顺序），而
       will-navigate 会把外链导航 cancel 掉。被 cancel 的导航不销毁文档，不能
       清 readiness——否则取消后没有任何事件能恢复它，之后每次剪藏都退化成
       整页重载、打断流式输出。只有会被放行的主框架跨文档导航才清。 */
    if (!shouldClearReadiness(details, APP_ORIGINS)) return;
    if (rendererStates.onNavigationStarted(wcId, details)) {
      voice?.release(wcId);
      log('info', 'main', `renderer state cleared — document navigating to ${details.url}`);
    }
  });
  // A dead renderer keeps no listener: without this the stale `ready` flag would
  // send molio:navigate into a corpse and the clip would silently never open.
  win.webContents.on('render-process-gone', (_event, details) => {
    voice?.release(wcId);
    rendererStates.forget(wcId);
    log('warn', 'main', `renderer process gone (${details?.reason ?? 'unknown'}) — readiness cleared`);
  });

  // Intercept window.open() — open in system browser instead of Electron
  // This is critical for the COSE publish flow: the bridge page must run
  // in the user's real Chrome (where the COSE extension is installed),
  // not in Electron's embedded Chromium.
  win.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    shell.openExternal(targetUrl);
    return { action: 'deny' };
  });

  // Intercept in-place navigation to external sites. The web layer already
  // routes external link clicks through window.open(), but anything it misses
  // (a plain <a href> without target=_blank, a programmatic location.assign)
  // would otherwise replace the app window with the external page and leave
  // the user stranded outside Molio. Only the app origins (APP_ORIGINS) may
  // navigate in place; http(s) and mailto/tel go to the system (browser / mail
  // client); other schemes (including file:) are blocked without being handed
  // to the OS (see navigation-policy.js). loadFile() for the error page does
  // not emit will-navigate, so blocking file: does not affect it.
  win.webContents.on('will-navigate', (event, legacyUrl) => {
    const targetUrl = event?.url ?? legacyUrl;
    const decision = decideNavigation(targetUrl, APP_ORIGINS);
    if (decision === 'allow') return;
    event.preventDefault();
    if (decision === 'external') {
      shell.openExternal(targetUrl).catch((err) => {
        log('warn', 'main', `openExternal failed for ${targetUrl}: ${errMsg(err)}`);
      });
    }
  });

  // Record the vault in the URL on ANY navigation: full loads (did-navigate —
  // initial open, molio://, cloned windows) and SPA vault switches
  // (did-navigate-in-page — pushState). Drives two consumers: the macOS dock
  // 「最近使用的知识库」 menu (recency) and the per-window title (taskbar hover
  // previews distinguish windows by vault name).
  const recordVaultNavigation = (_event, url, isMainFrame) => {
    if (!isMainFrame) return;
    let vaultId = null;
    try { vaultId = new URL(url).searchParams.get('vault'); } catch { /* fall through — still resets the title below */ }
    if (vaultId && vaultRecency) vaultRecency.touch(vaultId);
    void updateWindowTitle(win, vaultId);
  };
  win.webContents.on('did-navigate', recordVaultNavigation);
  win.webContents.on('did-navigate-in-page', recordVaultNavigation);

  // The page's static <title>Molio</title> fires page-title-updated after every
  // full load and would clobber the per-vault title set above. The web layer
  // never sets document.title dynamically, so the main process owns the title.
  win.on('page-title-updated', (event) => event.preventDefault());

  // F12 / Ctrl+Shift+I toggles DevTools in production builds for debugging.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const isDevtoolsToggle =
      (input.key === 'F12') ||
      (input.key === 'I' && (input.control || input.meta) && input.shift);
    if (!isDevtoolsToggle) return;
    event.preventDefault();
    const wc = win.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (wc.isDevToolsOpened()) wc.closeDevTools();
    else wc.openDevTools({ mode: 'detach' });
  });

  // macOS: hide instead of close to preserve renderer state.
  win.on('close', (event) => {
    if (process.platform === 'darwin' && !forceQuit) {
      event.preventDefault();
      win.hide();
    }
  });

  if (isDevMode()) {
    // Dev-only show path (ARMS injection only matters in prod — see original
    // comment). Without this the window stays hidden forever in dev.
    win.once('ready-to-show', () => win.show());
    win.webContents.openDevTools();
    win.loadURL('http://localhost:5173' + url);
  }
  // Production: first window is loaded by loadAppWindow() once daemon is ready;
  // additional windows load the same way (daemon already up → show immediately).
  return win;
}

/**
 * Show a window that was created with show:false — with a warning when the
 * fallback timer beat the page load (the daemon is busy / unresponsive).
 */
function revealAppWindow(win, reason) {
  if (!win || win.isDestroyed()) return;
  if (reason === 'timeout' && !win.isVisible()) {
    log('warn', 'main',
      `app window revealed by ${APP_LOAD_REVEAL_TIMEOUT_MS}ms fallback — page load still in flight (daemon busy?)`);
  }
  win.show();
}

/** Load the real app URL after daemon is ready (production only). */
function loadAppWindow(win, url = '') {
  if (!win || win.isDestroyed()) return;
  log('info', 'main', `daemon ready — loading app window url=${url}`);
  win.loadURL(DAEMON_BASE + url);
  const wc = win.webContents;
  // Show the window once the app has rendered. This is the first (and
  // only) navigation for this webContents in production, so the ARMS
  // Browser SDK injection fires on the real app — not a throwaway splash.
  //
  // ...but "once it has rendered" cannot be the ONLY path to visibility: while
  // the daemon's single thread is busy (a whole-vault cold index blocks it for
  // seconds — see core/vault-search.ts), even the SPA's own assets are stuck
  // behind it, so did-finish-load can be many seconds late. A window that stays
  // show:false until then is invisible AND absent from the taskbar — the user
  // just sees nothing happen (2026-10-16 Windows report: "切库不弹新窗口").
  // The gate reveals it on a timeout as well, so slow always beats invisible.
  const gate = createRevealGate({ onReveal: (reason) => revealAppWindow(win, reason) });
  // 加载看门狗：导航卡住（Chromium 的 HTTP/1.1 连接池被常驻 SSE 占满等）时，
  // 窗口会被显示兜底露出来，但屏幕上还是那张深色启动页——用户只看到「黑屏 +
  // 转圈」。超时就换成错误页，给出可读提示与「重启 Molio」。
  const watchdog = createLoadWatchdog({
    onTimeout: () => {
      if (win.isDestroyed()) return;
      log('error', 'main', `app load timed out after ${APP_LOAD_TIMEOUT_MS}ms — showing error page`);
      showDaemonErrorPage(win, 'load-timeout');
    },
  });
  const onFinish = () => {
    wc.removeListener('did-fail-load', onFail);
    watchdog.loaded();
    gate.loaded();
  };
  // If the load fails — e.g. the daemon crashes between the readiness check
  // and the page actually loading, or a transient network error — Electron
  // fires did-fail-load instead of did-finish-load. Without this handler the
  // window would stay hidden forever with no feedback (the app looks dead).
  const onFail = (_event, code, desc) => {
    wc.removeListener('did-finish-load', onFinish);
    watchdog.loaded();
    log('error', 'main', `app load failed: code=${code} desc=${desc}`);
    // The error page shows the window itself; we deliberately leave the gate
    // armed as a second line of defence — if even daemon-error.html fails to
    // load, the timeout still puts a (blank, but present) window on screen.
    showDaemonErrorPage(win);
  };
  wc.once('did-finish-load', onFinish);
  wc.once('did-fail-load', onFail);
  win.once('closed', () => {
    watchdog.cancel();
    gate.cancel();
  });
}

/**
 * Show a static error page when the daemon fails to start.
 *
 * Replaces the splash screen (which would otherwise spin forever) with a clear
 * message, the log file path, and actions to open the log folder or relaunch.
 * The log path is passed via query string so the page can display it without
 * needing Node integration.
 *
 * `reason` 决定文案：
 * - 'daemon-failed'（默认）：daemon 没起来
 * - 'load-timeout'：daemon 在跑，但这次导航卡住了（连接池占满等）
 */
function showDaemonErrorPage(win, reason = 'daemon-failed') {
  if (!win || win.isDestroyed()) return;
  let logPath = null;
  try {
    logPath = getLogPath();
  } catch (err) {
    log('warn', 'main', `unable to resolve log path: ${err?.message ?? err}`);
  }
  log('error', 'main', `showing daemon error page (reason=${reason}, log=${logPath})`);
  const errorPage = path.join(__dirname, 'daemon-error.html');
  const query = { reason, ...(logPath ? { log: logPath } : {}) };
  win.loadFile(errorPage, { query });
  // Same visibility gate as loadAppWindow: a failed error-page load must not
  // leave the window hidden (that is precisely the "app looks dead" state this
  // page exists to prevent).
  const gate = createRevealGate({ onReveal: (reason) => revealAppWindow(win, reason) });
  win.webContents.once('did-finish-load', () => {
    gate.loaded();
  });
}

/**
 * Whether the app URL has not been loaded yet (window is blank / waiting
 * for daemon). Formerly checked for splash.html; the splash page was
 * removed to fix ARMS Browser SDK injection (see createWindow comment).
 */
function isWaitingForApp(win) {
  if (!win || win.isDestroyed()) return false;
  const currentUrl = win.webContents.getURL();
  return currentUrl === '' || currentUrl === 'about:blank';
}

function parseMolioProtocolUrl(protocolUrl) {
  const vaultFileMatch = protocolUrl.match(/^molio:\/\/open\/vault\/([^/]+)\/file\/(.+)$/);
  if (vaultFileMatch) {
    return {
      action: 'open-file',
      vaultId: decodeURIComponent(vaultFileMatch[1]),
      filePath: decodeURIComponent(vaultFileMatch[2]),
    };
  }

  const fileOnlyMatch = protocolUrl.match(/^molio:\/\/open\/file\/(.+)$/);
  if (fileOnlyMatch) {
    return {
      action: 'open-file',
      vaultId: null,
      filePath: decodeURIComponent(fileOnlyMatch[1]),
    };
  }

  if (protocolUrl.startsWith('molio://launch')) {
    return { action: 'launch' };
  }

  return null;
}

function buildKnowledgeUrlFromProtocolTarget(target) {
  const params = new URLSearchParams();
  if (target.vaultId) params.set('vault', target.vaultId);
  params.set('file', target.filePath);
  return `${DAEMON_BASE}/knowledge?${params.toString()}`;
}

/**
 * Deliver an open-file navigation to the renderer (warm-start path).
 *
 * If the renderer has mounted and registered its `molio:navigate` listener,
 * send the IPC for in-page routing (no reload, no state loss).
 *
 * If it hasn't yet — e.g. a clip just cold-launched Molio and the SPA is still
 * booting after loadApp() — queue the navigation. The renderer flushes it via
 * `molio:renderer-ready` once its listener is wired up. Without this queue,
 * the IPC would be delivered before the listener exists and the just-saved
 * file would never open.
 */
function deliverNavigation(win, target) {
  if (!win || win.isDestroyed()) return;
  if (rendererStates.isReady(win.webContents.id)) {
    log('info', 'main', `in-page navigate: vault=${target.vaultId ?? '(active)'} file=${target.filePath}`);
    win.webContents.send('molio:navigate', {
      vaultId: target.vaultId,
      filePath: target.filePath,
    });
  } else {
    rendererStates.queue(win.webContents.id, target);
    log('info', 'main', `renderer not ready — queued navigate: vault=${target.vaultId ?? '(active)'} file=${target.filePath}`);
  }
}

/**
 * Parse a molio:// protocol URL and navigate the Electron window accordingly.
 *
 * Uses path-style URLs (not query params) because Windows shell mangles `?` and
 * `&` when passing protocol URLs as command-line arguments.
 *
 * Supported formats:
 *   molio://open/vault/<vaultId>/file/<filePath> — navigate to KB page and open file
 *   molio://open/file/<filePath> — navigate using the active/default vault
 *   molio://launch — load app if still waiting for daemon; otherwise just bring window to front
 */
function navigateFromProtocolUrl(protocolUrl, win) {
  const targetWin = win && !win.isDestroyed() ? win : lastFocusedAppWindow ?? appWindows.values().next().value;
  if (!targetWin || targetWin.isDestroyed()) return;

  try {
    const target = parseMolioProtocolUrl(protocolUrl);
    if (target?.action === 'open-file') {
      const ready = rendererStates.isReady(targetWin.webContents.id);
      // App not yet loaded, or renderer not yet ready: the in-page IPC path
      // can't deliver (no SPA listener, or a non-SPA page like the daemon
      // error page that never sends molio:renderer-ready, so a queued nav
      // would be dropped and the just-saved file never opens). Fall back to
      // a full loadURL of the knowledge route — the SPA reads ?vault=&file=
      // and opens the file. Reload is fine here since the renderer is already
      // in a broken/transient state; the warm healthy path uses IPC below.
      //
      // "Not ready" now means exactly that: the React tree is gone (cold start,
      // real reload, error page, dead renderer). Same-document SPA navigation
      // and iframe loads no longer clear it, so a clip during an in-flight reply
      // takes the IPC path and the reply keeps streaming.
      if (isWaitingForApp(targetWin) || !ready) {
        const appUrl = buildKnowledgeUrlFromProtocolTarget(target);
        log('info', 'main', `navigating to ${appUrl} (renderer ${ready ? 'waiting for app' : 'not ready'})`);
        rendererStates.forget(targetWin.webContents.id); // loadURL supersedes any queued nav
        targetWin.loadURL(appUrl);
      } else {
        deliverNavigation(targetWin, target);
      }
      return;
    }

    // molio://launch — if the app hasn't loaded yet (daemon still starting),
    // trigger loadAppWindow(). For second-instance launches, keep existing state.
    if (target?.action === 'launch') {
      if (isWaitingForApp(targetWin)) {
        loadAppWindow(targetWin);
      }
      return;
    }

    log('warn', 'main', `Unrecognized protocol URL: ${protocolUrl}`);
  } catch (e) {
    log('error', 'main', `Failed to parse protocol URL: ${protocolUrl}`);
  }
}

// ─── App info IPC (sync, used by preload) ───

ipcMain.on('app:get-info', (event) => {
  const platform = process.platform;
  const os = platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : 'linux';
  event.returnValue = {
    version: app.getVersion(),
    packaged: app.isPackaged,
    os,
  };
});

// ─── Global crash protection ───
// These handlers prevent unhandled exceptions in non-critical subsystems
// (daemon, UI) from killing the main process and taking the auto-updater with it.
// The updater is the lifeline for pushing fixes, so it must survive all other failures.

process.on('uncaughtException', (err) => {
  log('error', 'main', `uncaughtException: ${err?.message ?? err}`);
  if (err?.stack) log('error', 'main', err.stack);
  // Keep the updater running so we can push fixes, but if the error is
  // unrecoverable (e.g. ENOMEM), exit gracefully after a short delay
  // rather than leaving the app in a corrupted state.
  if (err?.code === 'ENOMEM' || err?.code === 'ERR_IPC_CHANNEL_CLOSED') {
    log('error', 'main', 'fatal error — scheduling exit in 5s');
    setTimeout(() => app.quit(), 5000);
  }
});

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  log('error', 'main', `unhandledRejection: ${msg}`);
  // Do NOT exit — keep the updater running
});

// ─── Single-instance lock + custom protocol ───
// molio:// custom protocol allows external apps (Chrome extension) to launch Molio
// when daemon is not running. On Windows, setAsDefaultProtocolClient writes to registry;
// on macOS, it registers via Launch Services.

const singleLock = app.requestSingleInstanceLock();

if (!singleLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    // Windows taskbar Jump List "New Window" relaunches the exe with a flag;
    // the single-instance lock funnels it here — open a window, don't navigate.
    if (commandLine.includes('--new-window')) {
      log('info', 'main', 'second-instance triggered via --new-window');
      openNewWindowFromFocused();
      return;
    }
    // Someone tried to launch via molio:// or double-click while app is running
    // Restore the existing (last-focused) window
    const win = lastFocusedAppWindow ?? appWindows.values().next().value;
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      win.focus();
    }
    // Handle molio:// protocol URL for navigation (path-style — see
    // parseMolioProtocolUrl; query-param form was abandoned due to Windows
    // mangling '?' and '&').
    const protocolUrl = commandLine.find(arg => arg.startsWith('molio://'));
    if (protocolUrl) {
      log('info', 'main', `second-instance triggered via ${protocolUrl}`);
      navigateFromProtocolUrl(protocolUrl, win);
    }
  });
}

// Register the custom protocol handler (idempotent — only writes if not already set)
// Must be called after app.whenReady() on Windows for registry writes to work.
// On macOS, setAsDefaultProtocolClient must be called before ready.
if (process.platform === 'darwin') {
  if (!app.isDefaultProtocolClient(PROTOCOL)) {
    app.setAsDefaultProtocolClient(PROTOCOL);
  }
}

// ─── App lifecycle ───

app.whenReady().then(async () => {
  // Guard: requestSingleInstanceLock() returned false on a second instance,
  // but on some Electron versions whenReady still fires after app.quit().
  // If we proceed, the daemon startup below would spawn a second backend
  // whose port-conflict check kills the first instance's daemon — leaving
  // the running app with no backend. Bail out instead.
  if (!singleLock) {
    log('warn', 'main', 'whenReady fired without single-instance lock — second instance, quitting');
    app.quit();
    return;
  }
  // Dev mode: the running binary is Electron.app, whose dock icon is Electron's
  // default — override it with the Molio logo. Packaged apps use the bundle icon.
  if (process.platform === 'darwin' && !app.isPackaged && existsSync(DEV_APP_ICON)) {
    app.dock?.setIcon(DEV_APP_ICON);
  }
  voice = registerVoice({
    ipcMain, session: session.defaultSession,
    origin: isDevMode() ? 'http://localhost:5173' : DAEMON_BASE,
    windows: appWindows,
    isApp: wc => appWindows.has(BrowserWindow.fromWebContents(wc)),
    dir: path.join(app.getPath('home'), '.molio', 'models', 'voice', 'sensevoice-20240717-v1'),
    entry: app.isPackaged ? path.join(process.resourcesPath, 'voice', 'worker.cjs') : undefined,
  });

  // Register protocol on Windows (must be inside whenReady)
  if (process.platform !== 'darwin') {
    if (!app.isDefaultProtocolClient(PROTOCOL)) {
      const ok = app.setAsDefaultProtocolClient(PROTOCOL);
      if (ok) {
        log('info', 'main', `Protocol '${PROTOCOL}://' registered successfully`);
      } else {
        log('error', 'main', `Failed to register protocol '${PROTOCOL}://'`);
      }
    }
  }

  // 监控初始化必须**完成于 createWindow 之前**——SDK autoInject 监听
  // web-contents-created 注入 Browser SDK，init 之前创建的窗口会错过注入。
  // 但它与 daemon 启动互不依赖：两者并行发起，ARMS 用有界等待（见下），
  // daemon（最长的一段）在窗口创建期间继续跑——串行改并行后 ARMS 耗时
  // 从启动关键路径上消失。
  let armsRum = null;
  const monitoringReady = initMonitoring({
    isDev: isDevMode(),
    version: app.getVersion(),
    log,
    // 闭包读模块级 molioUserId（由下方 auth-status-watch 轮询维护）。
    getUserId: () => molioUserId,
  }).then(
    (r) => { armsRum = r; return 'ok'; },
    () => null, // initMonitoring 内部已吞错并写日志；双保险防 unhandled rejection
  );

  // ⑤' Daemon 提前并行启动（原第⑤步在窗口创建之后才 spawn——冷启动最重的
  //     一段被白白排在 ARMS/菜单/建窗后面）。失败不抛出：置 null，由下方
  //     daemonReady 判定走错误页；updater 不受影响。
  const daemonStartPromise = isDevMode()
    ? null
    : startDaemonProduction()
      .then(() => true)
      .catch((err) => {
        log('error', 'main', `daemon startup failed: ${err?.message ?? err}`);
        return false;
      });

  // 有界等待 ARMS init：正常是本地 SDK 装配（数百 ms）；弱网/SDK 异常时
  // 最多等 MONITORING_INIT_TIMEOUT_MS 就建窗——错过注入只损失该窗口的
  // 渲染端采集（主进程 collectors 不受影响），监控降级可接受、启动卡死不可接受。
  const monitoringT0 = Date.now();
  const monitorOutcome = await Promise.race([
    monitoringReady,
    new Promise((resolve) => setTimeout(() => resolve('timeout'), MONITORING_INIT_TIMEOUT_MS)),
  ]);
  if (monitorOutcome === 'timeout') {
    log('warn', 'main', `ARMS init exceeded ${MONITORING_INIT_TIMEOUT_MS}ms — creating window without it (renderer-side collectors may miss this window)`);
  } else {
    log('info', 'main', `monitoring init settled in ${Date.now() - monitoringT0}ms`);
  }

  // ② Build the app menu (文件 → 新窗口, click-only — no ⌘N accelerator)
  //    before creating windows.
  buildAppMenu();

  // macOS dock menu + Windows taskbar Jump List — OS-level "New Window" entries.
  buildJumpList();
  initVaultRecency();
  if (process.platform === 'darwin' && app.dock) {
    // Set a 新窗口-only menu synchronously so right-click works even before the
    // daemon is reachable (production spawns it later in this handler); the
    // immediate refresh fills in the vaults submenu once the daemon answers.
    app.dock.setMenu(buildDockMenu([]));
    void refreshDockMenu(); // first build may race the daemon — not throttled
    // Vault list changes happen inside web windows we can't observe; refresh
    // the dock menu when a window gains focus (throttled to one fetch/3s).
    app.on('browser-window-focus', throttleRefreshDockMenu);
  }

  // ③ Create window first (updater IPC needs a window reference).
  //    In production the window stays hidden until the daemon is ready.
  const firstWindow = createWindow();

  // ④ Set up auto-updater IMMEDIATELY — before awaiting the daemon result.
  // Even if daemon fails to start, the updater must be operational
  // so we can push fixes to users.
  // Pass killDaemon so the updater can release file locks before install.
  setupAutoUpdater(() => lastFocusedAppWindow ?? (appWindows.values().next().value ?? null), killDaemon);

  // ⑤ Await the daemon start that was kicked off IN PARALLEL with monitoring
  //    init (see daemonStartPromise above) — failure here must not affect the
  //    updater, which is already wired by now.
  if (!isDevMode()) {
    daemonReady = (await daemonStartPromise) === true;
    if (daemonReady) {
      const auditRoot = path.resolve(process.env.MOLIO_DATA_DIR?.trim() || path.join(app.getPath('home'), '.molio'));
      scheduleMaintenance({auditRoot, base: DAEMON_BASE, prune: pruneHistory, version: app.getVersion(), session: session.defaultSession, log});
      registerStorageActions({
        auditRoot, version: app.getVersion(),
        ipcMain, BrowserWindow, appWindows, base: DAEMON_BASE,
        session: session.defaultSession, showHistory: showFileHistory,
      });
      registerDatabaseMove({app, ipcMain, dialog, BrowserWindow, appWindows, base: DAEMON_BASE,
        root: auditRoot,
        stop: async () => {
          const proc = daemonProcess;
          await killDaemon();
          if (!proc || proc.exitCode !== 0) throw Error('后台服务未正常退出，已停止迁移。');
        },
      });
    }

    // ⑥ Poll login state so ARMS events carry the Molio userId.
    //    Gated on daemonReady && armsRum: no daemon → nothing to poll;
    //    no ARMS (dev mode) → nothing to inject into.
    //    （原第⑥步的 daemon 内存 sendCustom 上报已移除：ARMS memory 采集器已按
    //    30min 窗口覆盖主进程 + 子进程（含 daemon）的 working_set，那个每 60s 一次的
    //    自定义上报重复且是持续的额度消耗源。见 monitoring.js 降本注释。）
    if (daemonReady && armsRum) {
      stopAuthStatusPolling = startAuthStatusPolling({
        daemonPort: DAEMON_PORT,
        log,
        onUser: (userId) => {
          molioUserId = userId;
        },
      });
    }

    // ⑦ Only load the real app URL if daemon started successfully.
    // If launched via molio:// protocol, navigate to the target instead.
    if (daemonReady) {
      log('info', 'main', `process.argv: ${JSON.stringify(process.argv)}`);
      const protocolUrl = process.argv.find(arg => typeof arg === 'string' && arg.startsWith('molio://'));
      if (protocolUrl) {
        log('info', 'main', `detected protocol URL in argv: ${protocolUrl}`);
        // Defer navigation slightly to ensure daemon is fully ready
        setTimeout(() => navigateFromProtocolUrl(protocolUrl, firstWindow), 500);
      } else {
        loadAppWindow(firstWindow);
      }
    } else {
      showDaemonErrorPage(firstWindow);
    }
  }

  // macOS: handle open-url when app is not running
  app.on('open-url', (event, url) => {
    event.preventDefault();
    log('info', 'main', `open-url: ${url}`);
    navigateFromProtocolUrl(url);
  });

  app.on('activate', () => {
    if (appWindows.size === 0) {
      const win = createWindow();
      if (!isDevMode() && daemonReady) loadAppWindow(win);
      return;
    }
    const win = lastFocusedAppWindow ?? appWindows.values().next().value;
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

/** Delay after daemon exit for Windows to release file handles (ms). */
const DAEMON_KILL_SETTLE_MS = 2000;

/**
 * Force-kill the daemon child process and wait for it to fully exit.
 *
 * Used before update install and on normal app quit to release file locks
 * in the installation directory. Without this, the NSIS installer fails with
 * "Failed to uninstall old application files" because the daemon holds
 * locks on files it needs to replace.
 *
 * On Windows, uses `taskkill /F /T` to reliably kill the entire process tree.
 * Node's proc.kill('SIGKILL') is unreliable on Windows — it may not kill
 * grandchild processes or release all handles promptly.
 *
 * @returns {Promise<void>}
 */
function killDaemon() {
  return new Promise((resolve) => {
    if (!daemonProcess) { resolve(); return; }
    const proc = daemonProcess;
    const pid = proc.pid;

    // Prevent double-resolve: exit event may fire after taskkill succeeds,
    // and the catch block may also fire if process is already dead.
    let resolved = false;
    const done = () => {
      if (!resolved) {
        resolved = true;
        if (forceTimer) {
          clearTimeout(forceTimer);
          forceTimer = null;
        }
        log('info', 'main', `daemon exited, waiting ${DAEMON_KILL_SETTLE_MS}ms for OS to release file handles`);
        setTimeout(resolve, DAEMON_KILL_SETTLE_MS);
      }
    };

    proc.once('exit', done);

    // Try a graceful shutdown first: ask the daemon to flush in-flight
    // assistant replies and exit on its own. Fall back to a force kill
    // if it does not exit within the timeout.
    requestDaemonShutdown();

    // Hard timeout: ensure we never block app quit indefinitely.
    let forceTimer = setTimeout(() => {
      forceKillDaemon(pid);
      // The exit event may never fire (daemon ignores SIGKILL / already a
      // zombie) — resolve anyway so quit can't hang forever.
      done();
    }, 5000);
  });
}

function requestDaemonShutdown() {
  fetch(`${DAEMON_BASE}/api/shutdown`, { method: 'POST' }).catch((err) => {
    // Network errors are expected once the daemon is already shutting down.
    log('warn', 'main', `Graceful shutdown request failed: ${err instanceof Error ? err.message : String(err)}`);
  });
}

function forceKillDaemon(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      // taskkill /F = force, /T = kill child processes too
      execSync(`taskkill /F /T /PID ${pid}`, { timeout: 5000 });
      log('info', 'main', `force taskkill sent for daemon pid=${pid}`);
    } else {
      daemonProcess?.kill('SIGKILL');
    }
  } catch (err) {
    // Process may already be dead — that's fine
    log('warn', 'main', `forceKillDaemon: ${err instanceof Error ? err.message : String(err)}`);
  }
}

app.on('before-quit', (event) => {
  voice?.close();
  // Signal the window close handler to actually close the window instead
  // of hiding it (macOS hide-on-close behavior).
  forceQuit = true;
  if (stopAuthStatusPolling) { stopAuthStatusPolling(); stopAuthStatusPolling = null; }
  if (daemonProcess) {
    // Prevent the default quit until daemon is fully terminated.
    // Without this, Electron may exit before the daemon releases its
    // file handles, leaving locks in the installation directory that
    // cause the NSIS installer to fail on the next update.
    event.preventDefault();
    killDaemon().then(async () => {
      // crypto-server 服务 daemon 的 token 加解密，必须等 daemon 完全退出后再关：
      // 优雅关闭窗口内 daemon 仍可能落盘 token（加密失败会降级明文基线）。
      await stopCryptoServer();
      app.quit();
    }).catch((err) => {
      // 关闭链里任何一环抛错（如 stopCryptoServer）都不能让 app 永远活着：
      // 上游更新脚本只等有限时间就开始换文件，挂死的 app 会被脚下换包。
      log('error', 'main', `before-quit shutdown chain failed: ${err instanceof Error ? err.message : String(err)}`);
      app.quit();
    });
  } else {
    // daemon 未起（如启动即失败）也要收掉自己起的 server，退出路径对称。
    void stopCryptoServer();
  }
});

// ─── IPC handlers ───

// Relaunch the app (used by the daemon-error page's "重启" button).
ipcMain.handle('app:restart', () => {
  log('info', 'main', 'app:restart requested — relaunching');
  app.relaunch();
  app.exit(0);
});

// 渲染进程请求新开窗口（KB 标签「在新窗口打开」经 preload 到达）。
ipcMain.handle('app:new-window', (_event, payload) => {
  const url = typeof payload?.url === 'string' ? payload.url : '';
  // Mirror the menu path's guard (openNewWindowFromFocused): before the daemon
  // is up a new window would stay blank (show:false, never loaded) — an
  // invisible taskbar window with no feedback. Focus an existing window instead.
  if (!isDevMode() && !daemonReady) {
    const win = lastFocusedAppWindow ?? appWindows.values().next().value;
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
    return { ok: true };
  }
  const win = createWindow({ url });
  if (!isDevMode() && daemonReady) loadAppWindow(win, url);
  return { ok: true };
});

// Renderer signals it has mounted and registered its `molio:navigate`
// listener. Flush any navigation that was queued during cold start (before the
// listener existed), so a molio://open/... fired right after launch still
// opens the just-saved file instead of being dropped.
ipcMain.on('molio:renderer-ready', (event) => {
  const wc = event.sender;
  const id = wc.id;
  const nav = rendererStates.markReady(id);
  if (nav && !wc.isDestroyed()) {
    log('info', 'main', `renderer ready — flushing queued navigate: vault=${nav.vaultId ?? '(active)'} file=${nav.filePath}`);
    wc.send('molio:navigate', nav);
  } else {
    log('info', 'main', 'renderer ready (no queued navigation to flush)');
  }
});

ipcMain.handle('show-directory-picker', async () => {
  const focusedWindow = BrowserWindow.getFocusedWindow();
  if (!focusedWindow) return null;
  const result = await dialog.showOpenDialog(focusedWindow, {
    properties: ['openDirectory'],
    title: '选择本地仓库文件夹',
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

// 技能导入：选择一个 SKILL.md 文件（区别于上面的目录选择）。文件夹导入复用
// show-directory-picker；这里专门挑单个 .md 文件，过滤其它类型。
ipcMain.handle('show-skill-file-picker', async () => {
  const focusedWindow = BrowserWindow.getFocusedWindow();
  if (!focusedWindow) return null;
  const result = await dialog.showOpenDialog(focusedWindow, {
    properties: ['openFile'],
    title: '选择 SKILL.md',
    filters: [{ name: 'SKILL.md', extensions: ['md'] }],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('open-path', async (_, filePath) => {
  return shell.openPath(filePath);
});

// 在系统资源管理器中显示文件/文件夹
ipcMain.handle('show-item-in-folder', async (_, filePath) => {
  return shell.showItemInFolder(filePath);
});

// 用户在 FeishuChannelPanel 点击「登录飞书账号」 → 打开可见 BrowserWindow
// （feishu partition 跟 wiki-fetcher 共用），用户登录后 cookies 落到磁盘，
// 跨重启复用。targetUrl 可指定具体租户域名（如 geekbang.feishu.cn），
// 省略时打开 feishu.cn 让用户自行切换租户。
ipcMain.handle('molio:open-feishu-login', async (_, targetUrl) => {
  openFeishuLogin(typeof targetUrl === 'string' ? targetUrl : undefined);
  return { ok: true };
});

// 读取 feishu partition 的登录态（cookie 判定），供 FeishuChannelPanel 展示
// 「已登录 / 尚未登录」。跨重启准确（cookie 持久化在磁盘）。
ipcMain.handle('molio:get-feishu-login-status', async () => {
  return getFeishuLoginStatus();
});

// 重命名本地文件
ipcMain.handle('rename-file', async (_, oldPath, newPath) => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  if (!fs.existsSync(oldPath)) {
    throw new Error('Source file not found');
  }
  if (fs.existsSync(newPath)) {
    throw new Error('Target already exists');
  }
  fs.mkdirSync(path.dirname(newPath), { recursive: true });
  fs.renameSync(oldPath, newPath);
  return newPath;
});
