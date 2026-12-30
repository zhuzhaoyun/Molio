// The test switch is per tab and only available in the Vite dev server.
// Ordinary release builds must be able to tree-shake the renderer.
function enabledForDevelopment() {
  try {
    return sessionStorage.getItem('molio.openui') === '1';
  } catch {
    return false;
  }
}
export const openUIEnabled = import.meta.env?.VITE_MOLIO_OPENUI === '1'
  || (import.meta.env?.DEV && enabledForDevelopment());
