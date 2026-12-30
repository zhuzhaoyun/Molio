import { decideNavigation } from './navigation-policy.js';

/** Keep the app window intact even when the OS cannot open a link. */
export function registerExternalLinkHandlers(webContents, { shell, appOrigins, onError }) {
  async function openExternal(url) {
    try {
      await shell.openExternal(url);
    } catch (err) {
      onError(err);
    }
  }

  // The same-origin COSE bridge also needs the real browser where its extension runs.
  // Electron expects a synchronous decision, independent of the OS result.
  webContents.setWindowOpenHandler(({ url }) => {
    void openExternal(url);
    return { action: 'deny' };
  });

  // Catch in-place navigations missed by the web layer (e.g. location.assign).
  // loadFile() for the error page does not emit will-navigate.
  webContents.on('will-navigate', (event, legacyUrl) => {
    const url = event?.url ?? legacyUrl;
    const decision = decideNavigation(url, appOrigins);
    if (decision === 'allow') return;
    event.preventDefault();
    if (decision === 'external') void openExternal(url);
  });
}
