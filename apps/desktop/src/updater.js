/**
 * Auto-update module for Molio desktop.
 *
 * Uses electron-updater to check for updates from GitHub Releases,
 * download them in the background, and notify the renderer when ready.
 *
 * Key design:
 * - Main process owns the updater state; renderer queries/subscribes to it
 * - Downloads are started explicitly after an update is found
 * - Errors are logged to file AND surfaced to the renderer UI
 * - Failed background checks/downloads retry with exponential backoff
 * - Installation avoids electron-updater quitAndInstall() because it races
 *   with Windows file locks held by Electron/daemon processes
 */

import pkg from 'electron-updater';
import { app, ipcMain } from 'electron';
import { spawn } from 'node:child_process';
import { writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { log, getLogPath } from './logger.js';
import { createRetryState } from './retry.js';

const { autoUpdater } = pkg;

/** Convenience: format any error to a log-safe string. */
const errMsg = (err) => (err?.message || String(err));

// We start downloads ourselves after update-available. Keeping one explicit
// download path avoids relying on electron-updater's implicit autoDownload flow.
autoUpdater.autoDownload = false;
// IMPORTANT: Disabled to prevent electron-updater from spawning the NSIS installer
// before the app has fully exited. The built-in quitAndInstall() has a race condition
// where it spawns the installer via setImmediate while the Electron main process still
// holds file locks on the exe. We handle installation manually in the updater:install
// handler with correct sequencing: kill daemon -> spawn installer -> app.quit().
autoUpdater.autoInstallOnAppQuit = false;

const STARTUP_DELAY = 5_000;          // check 5s after launch
const POLL_INTERVAL = 60 * 60 * 1000; // check every hour

const retry = createRetryState();
let retryTimer = null;
let pollTimer = null;
let inFlightCheck = null;
let inFlightDownload = null;
let installing = false;

// Reference to getMainWindow — set by setupAutoUpdater
let getMainWindowRef = null;

const updaterState = {
  status: 'idle',
  currentVersion: 'unknown',
  latestVersion: null,
  percent: 0,
  downloadedFile: null,
  message: null,
  devMode: false,
};

function publicState() {
  return {
    ok: true,
    status: updaterState.status,
    currentVersion: updaterState.currentVersion,
    latestVersion: updaterState.latestVersion ?? updaterState.currentVersion,
    available: updaterState.status === 'available' ||
      updaterState.status === 'downloading' ||
      updaterState.status === 'downloaded' ||
      updaterState.status === 'installing',
    downloading: updaterState.status === 'downloading',
    downloaded: updaterState.status === 'downloaded' || updaterState.status === 'installing',
    percent: updaterState.percent,
    message: updaterState.message,
    devMode: updaterState.devMode,
  };
}

function setState(patch, { broadcast = true } = {}) {
  Object.assign(updaterState, patch);
  if (broadcast) broadcastState();
}

function getMainWindow() {
  return getMainWindowRef?.() ?? null;
}

function send(channel, payload) {
  const win = getMainWindow();
  if (win?.webContents && !win.webContents.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

function broadcastState() {
  send('updater:state-changed', publicState());
}

function notifyError(message) {
  setState({ status: 'error', message, downloadedFile: null });
  send('updater:error', { message });
}

function hasInstaller() {
  return updaterState.status === 'downloaded' || updaterState.status === 'installing';
}

function resetRetry() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  retry.reset();
}

function scheduleRetry() {
  if (retryTimer) return; // already scheduled
  if (hasInstaller()) return;

  const delay = retry.next();
  const attempt = retry.attempt;

  log('info', 'updater', `retry scheduled in ${delay / 1000}s (attempt ${attempt})`);

  retryTimer = setTimeout(() => {
    retryTimer = null;
    checkForUpdatesOnce({ background: true }).catch((err) => {
      log('error', 'updater', `retry failed: ${errMsg(err)}`);
    });
  }, delay);
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (hasInstaller()) return;
    checkForUpdatesOnce({ background: true }).catch((err) => {
      log('error', 'updater', `poll failed: ${errMsg(err)}`);
    });
  }, POLL_INTERVAL);
}

function startDownload(cancellationToken) {
  if (inFlightDownload) return inFlightDownload;
  if (hasInstaller()) {
    return Promise.resolve([]);
  }

  log('info', 'updater', 'starting update download...');
  setState({
    status: 'downloading',
    percent: Math.max(updaterState.percent || 0, 0),
    message: null,
    downloadedFile: null,
  });

  try {
    inFlightDownload = autoUpdater
      .downloadUpdate(cancellationToken)
      .catch((err) => {
        if (hasInstaller()) return [];
        const msg = errMsg(err);
        log('error', 'updater', `download failed: ${msg}`);
        notifyError(msg);
        scheduleRetry();
        return [];
      })
      .finally(() => {
        inFlightDownload = null;
      });
  } catch (err) {
    const msg = errMsg(err);
    log('error', 'updater', `failed to start download: ${msg}`);
    notifyError(msg);
    scheduleRetry();
    inFlightDownload = null;
    return Promise.resolve([]);
  }

  return inFlightDownload;
}

async function checkForUpdatesOnce({ background = false } = {}) {
  if (hasInstaller()) {
    return publicState();
  }
  if (inFlightCheck) return inFlightCheck;
  if (inFlightDownload) return publicState();

  log('info', 'updater', 'checking for updates...');
  setState({ status: 'checking', message: null });

  inFlightCheck = autoUpdater
    .checkForUpdates()
    .then((result) => {
      if (hasInstaller()) return publicState();
      // A successful check does not recover a failing download.
      if (!result?.isUpdateAvailable) {
        resetRetry();
        log('info', 'updater', 'no update available');
        setState({
          status: 'up-to-date',
          latestVersion: result?.updateInfo?.version ?? updaterState.currentVersion,
          percent: 0,
          message: null,
          downloadedFile: null,
        });
        return publicState();
      }

      const latestVersion = result.updateInfo?.version ?? updaterState.currentVersion;
      log('info', 'updater', `update available: v${latestVersion}`);
      setState({
        status: 'available',
        latestVersion,
        percent: 0,
        message: null,
        downloadedFile: null,
      });

      void startDownload(result.cancellationToken);
      return publicState();
    })
    .catch((err) => {
      if (hasInstaller()) return publicState();
      const msg = errMsg(err);
      log('error', 'updater', `check failed: ${msg}`);
      notifyError(msg);
      if (background) scheduleRetry();
      return publicState();
    })
    .finally(() => {
      inFlightCheck = null;
    });

  return inFlightCheck;
}

async function installDownloadedUpdate(killDaemon) {
  if (installing) return publicState();
  if (!updaterState.downloadedFile) {
    const msg = 'No downloaded installer found — cannot install update';
    log('error', 'updater', msg);
    notifyError(msg);
    return publicState();
  }

  installing = true;
  setState({ status: 'installing', message: null });
  log('info', 'updater', 'installing update...');

  // Always kill daemon first — releases file handles on all platforms
  if (killDaemon) {
    log('info', 'updater', 'killing daemon before install...');
    try {
      await killDaemon();
    } catch (err) {
      installing = false;
      notifyError(errMsg(err));
      return publicState();
    }
  }

  if (process.platform === 'win32') {
    // Windows: manual NSIS spawn to avoid file-lock race condition.
    // The daemon is already dead — we spawn the installer, confirm it
    // started, then quit Electron.
    return spawnInstaller(updaterState.downloadedFile);
  }

  if (process.platform === 'darwin') {
    // macOS: manual ZIP extraction to bypass ShipIt code-signature validation.
    // ShipIt (electron-updater's install helper) requires a valid Developer ID
    // signature, which we can't provide without Apple Developer Program ($99/yr).
    let appBundlePath = dirname(dirname(dirname(app.getPath('exe'))));

    // Detect App Translocation — when a user downloads a ZIP, extracts it,
    // and runs the .app directly from ~/Downloads, macOS moves it to a
    // read-only "AppTranslocation" temp path. We must find the ORIGINAL
    // writable location to update it.
    if (appBundlePath.includes('AppTranslocation')) {
      log('info', 'updater', 'app is translocated, searching for original path');
      const home = app.getPath('home');
      const candidates = [
        `${home}/Downloads/Molio.app`,
        `${home}/Desktop/Molio.app`,
        '/Applications/Molio.app',
      ];
      const found = candidates.find((p) => existsSync(p));
      if (found) {
        log('info', 'updater', `resolved original app: ${found}`);
        appBundlePath = found;
      } else {
        log('warn', 'updater',
          'could not find original app path — falling back to translocation path');
      }
    }

    return spawnMacOSUpdater(updaterState.downloadedFile, appBundlePath);
  }

  // Linux: delegate to electron-updater's built-in install (AppImage/deb)
  log('info', 'updater', `delegating install to quitAndInstall (platform=${process.platform})`);
  autoUpdater.quitAndInstall(true, true);
  return publicState();
}

/**
 * Spawn the Windows NSIS installer and quit the app.
 * Extracted from installDownloadedUpdate() so the platform dispatch is explicit
 * and each platform's install strategy is independently testable.
 *
 * @param {string} installerPath — path to the NSIS installer .exe
 * @returns {Promise<object>} publicState after spawn
 */
function spawnInstaller(installerPath) {
  log('info', 'updater', `spawning Windows installer: ${installerPath}`);

  // --updated: tells NSIS this is an update (skip some prompts)
  // /S: silent install (no user interaction)
  // --force-run: restart app after install completes
  const args = ['--updated', '/S', '--force-run'];

  return new Promise((resolve) => {
    let resolved = false;
    const finish = (nextState) => {
      if (!resolved) {
        resolved = true;
        resolve(nextState ?? publicState());
      }
    };

    try {
      const installer = spawn(installerPath, args, {
        detached: true,
        stdio: 'ignore',
      });
      installer.unref();

      installer.once('error', (err) => {
        installing = false;
        const msg = errMsg(err);
        log('error', 'updater', `failed to spawn installer: ${msg}`);
        notifyError(msg);
        finish(publicState());
      });

      installer.once('spawn', () => {
        log('info', 'updater', `installer started (pid=${installer.pid}), quitting app...`);
        finish(publicState());
        app.quit();
      });
    } catch (err) {
      installing = false;
      const msg = errMsg(err);
      log('error', 'updater', `failed to spawn installer: ${msg}`);
      notifyError(msg);
      finish(publicState());
    }
  });
}

/**
 * macOS manual update install: write a shell script that waits for the app
 * to quit (polling the app PID — a normal quit takes 5–9s: daemon graceful
 * shutdown + settle; the old blind 3-second sleep regularly swapped files under a
 * still-alive app), extracts the ZIP, replaces the .app, removes quarantine
 * xattr, and relaunches. Bypasses ShipIt (which requires Developer ID
 * signing).
 *
 * @param {string} zipPath — path to the downloaded update ZIP
 * @param {string} appBundlePath — path to the installed .app bundle
 * @returns {Promise<object>} publicState
 */
function spawnMacOSUpdater(zipPath, appBundlePath) {
  log('info', 'updater', `macOS manual install: zip=${zipPath} app=${appBundlePath}`);

  const logDir = join(app.getPath('home'), 'Library', 'Application Support', 'Molio', 'logs');
  const scriptPath = join(tmpdir(), 'molio-update.sh');
  const logPath = join(logDir, 'update.log');
  const script = `#!/bin/bash
LOG="${logPath}"
echo "$(date): [update] ========== START ==========" >> "$LOG"
echo "$(date): [update] ZIP: $1" >> "$LOG"
echo "$(date): [update] APP: $2" >> "$LOG"

echo "$(date): [update] Waiting for app (pid=$3) to quit..." >> "$LOG"
for i in $(seq 1 60); do
  if ! kill -0 "$3" 2>/dev/null; then
    echo "$(date): [update] App exited (waited ~$((i / 2))s)" >> "$LOG"
    break
  fi
  sleep 0.5
done
if kill -0 "$3" 2>/dev/null; then
  echo "$(date): [update] App still alive after 30s — sending SIGKILL" >> "$LOG"
  kill -9 "$3" 2>/dev/null || true
  sleep 1
fi

# Stage alongside the installed bundle so both moves stay on the same filesystem.
STAGE=$(mktemp -d "$(dirname "$2")/.molio-update-XXXXXX" 2>> "$LOG") || exit 1
BACKUP="$STAGE/previous.app"
cleanup() {
  if [ -d "$BACKUP" ] && [ "$COMMITTED" != yes ]; then
    echo "$(date): [update] Restoring previous app from $BACKUP" >> "$LOG"
    if [ -e "$1" ]; then
      mv "$1" "$STAGE/failed.app" 2>> "$LOG" || return 1
    fi
    mv "$BACKUP" "$1" 2>> "$LOG" || return 1
  fi
  rm -rf "$STAGE" 2>> "$LOG"
}
COMMITTED=no
trap 'cleanup "$2"' EXIT
trap 'exit 1' INT TERM HUP

echo "$(date): [update] Extracting update..." >> "$LOG"
if ! unzip -qo "$1" -d "$STAGE/unpacked" 2>> "$LOG"; then
  echo "$(date): [update] ERROR: unzip failed" >> "$LOG"
  exit 1
fi
NEW_APP="$STAGE/unpacked/Molio.app"
if [ ! -f "$NEW_APP/Contents/Info.plist" ] || [ ! -x "$NEW_APP/Contents/MacOS/Molio" ]; then
  echo "$(date): [update] ERROR: incomplete Molio.app" >> "$LOG"
  exit 1
fi
xattr -rd com.apple.quarantine "$NEW_APP" 2>> "$LOG" || true

echo "$(date): [update] Replacing app: $2" >> "$LOG"
mv "$2" "$BACKUP" 2>> "$LOG" || exit 1
mv "$NEW_APP" "$2" 2>> "$LOG" || exit 1
# -n requests a fresh instance even if LaunchServices still sees the old one.
open -n "$2" 2>> "$LOG" || exit 1
COMMITTED=yes
rm -f "$1" 2>> "$LOG"
echo "$(date): [update] ========== DONE ==========" >> "$LOG"
`;

  try {
    writeFileSync(scriptPath, script);
    chmodSync(scriptPath, 0o755);

    const child = spawn('bash', [scriptPath, zipPath, appBundlePath, String(process.pid)], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    return new Promise((resolve) => {
      child.once('error', (err) => {
        installing = false;
        log('error', 'updater', `macOS updater spawn failed: ${errMsg(err)}`);
        notifyError(errMsg(err));
        resolve(publicState());
      });
      child.once('spawn', () => {
        log('info', 'updater', `macOS update script spawned (pid=${child.pid}), quitting app...`);
        resolve(publicState());
        app.quit();
      });
    });
  } catch (err) {
    installing = false;
    const msg = errMsg(err);
    log('error', 'updater', `failed to spawn macOS updater: ${msg}`);
    notifyError(msg);
    return publicState();
  }
}

/**
 * Set up auto-updater events and IPC handlers.
 * IPC handlers are always registered so the renderer never gets a
 * "no handler" error. In dev mode they return a friendly state.
 *
 * @param {() => import('electron').BrowserWindow | null} getMainWindowRefFn
 * @param {() => Promise<void>} [killDaemon] - Kill daemon before install
 *   to release file locks. Without this, the NSIS installer fails with
 *   "Failed to uninstall old application files" because the daemon holds
 *   locks on files in the installation directory.
 */
export function setupAutoUpdater(getMainWindowRefFn, killDaemon) {
  getMainWindowRef = getMainWindowRefFn;
  const isPackaged = app.isPackaged;

  setState({
    currentVersion: app.getVersion(),
    latestVersion: app.getVersion(),
    devMode: !isPackaged,
  }, { broadcast: false });

  ipcMain.handle('updater:get-state', () => publicState());

  ipcMain.handle('updater:check', async () => {
    if (!isPackaged) {
      setState({
        status: 'up-to-date',
        currentVersion: app.getVersion(),
        latestVersion: app.getVersion(),
        devMode: true,
      });
      return publicState();
    }
    return checkForUpdatesOnce({ background: false });
  });

  ipcMain.handle('updater:install', async () => {
    if (!isPackaged) return publicState();
    return installDownloadedUpdate(killDaemon);
  });

  ipcMain.handle('updater:log-path', () => getLogPath());

  if (!isPackaged) {
    log('info', 'updater', 'dev mode — auto-update disabled, IPC handlers registered');
    return;
  }

  autoUpdater.on('update-available', (info) => {
    if (hasInstaller()) return;
    log('info', 'updater', `v${info.version} available`);
    setState({
      status: updaterState.status === 'downloading' ? 'downloading' : 'available',
      latestVersion: info.version,
      percent: updaterState.status === 'downloading' ? updaterState.percent : 0,
      message: null,
      downloadedFile: null,
    });
    send('updater:update-available', { version: info.version });
  });

  autoUpdater.on('download-progress', (progress) => {
    if (hasInstaller()) return;
    const percent = Math.max(updaterState.percent || 0, progress.percent || 0);
    setState({ status: 'downloading', percent, message: null });
    send('updater:download-progress', { percent });
  });

  autoUpdater.on('update-downloaded', (info) => {
    if (hasInstaller()) return;
    resetRetry();
    const version = info.version ?? updaterState.latestVersion ?? updaterState.currentVersion;
    setState({
      status: 'downloaded',
      latestVersion: version,
      percent: 100,
      downloadedFile: info.downloadedFile,
      message: null,
    });
    log('info', 'updater', `v${version} downloaded and ready: ${info.downloadedFile}`);
    send('updater:update-downloaded', { version });
  });

  autoUpdater.on('error', (err) => {
    if (hasInstaller()) return;
    const msg = errMsg(err);
    log('error', 'updater', `autoUpdater error: ${msg}`);
    notifyError(msg);
    scheduleRetry();
  });

  setTimeout(() => {
    checkForUpdatesOnce({ background: true }).catch((err) => {
      log('error', 'updater', `initial check failed: ${errMsg(err)}`);
    });
  }, STARTUP_DELAY);

  startPolling();

  log('info', 'updater', `initialized (v${app.getVersion()}, startup delay ${STARTUP_DELAY / 1000}s, poll every ${POLL_INTERVAL / 60_000}min)`);
}
