import { createVoiceEngine } from './engine.js';
import { createVoiceModels } from './models.js';

function sameOrigin(url, origin) {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

// Only the app's own main frame can claim a recording. A request id keeps
// delayed cleanup from releasing a newer recording in the same window.
export function registerVoice({
  ipcMain,
  session,
  origin,
  isApp,
  dir,
  windows = [],
  entry,
  // Use Chromium's system proxy settings without sending the user's cookies.
  models = createVoiceModels(dir, undefined, (url, options) =>
    session.fetch(url, { ...options, credentials: 'omit', cache: 'no-store' }),
  ),
  engine = createVoiceEngine({ dir, entry }),
}) {
  let owner;
  function trusted(wc, url) {
    return (
      wc && !wc.isDestroyed() && isApp(wc) && sameOrigin(wc.getURL(), origin) && sameOrigin(url, origin)
    );
  }
  function allowed(wc, url, details) {
    return !!(details.isMainFrame && trusted(wc, url) && owner?.wc === wc && owner.verified && !owner.sent);
  }
  session.setPermissionCheckHandler((wc, permission, url, details) => {
    if (permission === 'media') return details.mediaType === 'audio' && allowed(wc, url, details);
    return permission === 'clipboard-sanitized-write' && !!trusted(wc, url);
  });
  session.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (permission === 'media') {
      callback(
        details.mediaTypes?.length === 1 &&
          details.mediaTypes[0] === 'audio' &&
          allowed(wc, details.requestingUrl, details),
      );
    } else {
      callback(permission === 'clipboard-sanitized-write' && !!trusted(wc, details.requestingUrl));
    }
  });

  function release(wcId, id) {
    if (!owner || owner.wcId !== wcId || (id !== undefined && owner.id !== id)) return;
    if (owner.running) engine.close();
    owner = undefined;
  }

  const unsubscribe = models.subscribe((status) => {
    for (const win of windows) {
      if (win.isDestroyed()) continue;
      const wc = win.webContents;
      if (trusted(wc, origin)) wc.send('voice:modelChanged', status);
    }
  });

  const actions = {
    status: () => models.status(),
    download: () => models.download(),
    pauseDownload: () => models.pause(),
    remove: () => {
      if (owner) throw new Error('BUSY');
      engine.close();
      return models.remove();
    },
    acquire: async (wc, id) => {
      if (typeof id !== 'string' || !id || id.length > 64) throw new Error('INVALID');
      if (owner || wc.isDestroyed()) return 'busy';
      // Reserve before awaiting disk I/O. Navigation/close can then invalidate
      // this exact claim even before verification resolves.
      const claim = { wc, wcId: wc.id, id, verified: false };
      owner = claim;
      try {
        const status = await models.status();
        if (owner !== claim || wc.isDestroyed()) return 'busy';
        if (status.state !== 'ready') return 'missing';
        claim.verified = true;
        return 'ready';
      } finally {
        if (owner === claim && !claim.verified) owner = undefined;
      }
    },
    release: (wc, id) => release(wc.id, id),
    transcribe: async (wc, id, pcm) => {
      const task = owner;
      if (!task?.verified || task.wc !== wc || task.id !== id || task.sent) throw new Error('INVALID');
      task.sent = task.running = true;
      try {
        return await engine.run(pcm);
      } finally {
        task.running = false;
      }
    },
  };
  for (const [name, run] of Object.entries(actions)) {
    ipcMain.handle('voice:' + name, (event, ...args) => {
      if (
        !event.senderFrame ||
        event.senderFrame !== event.sender.mainFrame ||
        !trusted(event.sender, event.senderFrame.url)
      )
        throw new Error('FORBIDDEN');
      return run(event.sender, ...args);
    });
  }
  return {
    release,
    close() {
      owner = undefined;
      engine.close();
      unsubscribe();
      void models.shutdown().catch(() => {});
    },
  };
}
