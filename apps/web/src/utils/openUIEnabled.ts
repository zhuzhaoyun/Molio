import { useSyncExternalStore } from 'react';

// This is a client capability, like the theme it belongs to this browser /
// desktop profile, not to a vault or every user of the same daemon.
export const openUIAvailable = (import.meta.env?.VITE_MOLIO_OPENUI ?? '1') === '1';
const key = 'molio.dynamicInteraction';
const listeners = new Set<() => void>();

function readPreference() {
  try {
    return { enabled: openUIAvailable && window.localStorage.getItem(key) !== '0', temporary: false };
  } catch {
    return { enabled: openUIAvailable, temporary: true };
  }
}

let current = readPreference();
function publish(next: typeof current) {
  if (current.enabled === next.enabled && current.temporary === next.temporary) return;
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getOpenUIPreference() { return current; }

export function useOpenUIPreference() {
  return useSyncExternalStore(subscribe, getOpenUIPreference, getOpenUIPreference);
}

export function setOpenUIEnabled(enabled: boolean) {
  if (!openUIAvailable) return;
  let temporary = false;
  try {
    window.localStorage.setItem(key, enabled ? '1' : '0');
  } catch {
    temporary = true;
  }
  // A storage event is only sent to the other windows.
  publish({ enabled, temporary });
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) publish(readPreference());
  });
}
