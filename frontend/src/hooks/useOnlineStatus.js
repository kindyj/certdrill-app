import { useSyncExternalStore } from 'react';

// Whether the browser reports a network connection. `navigator.onLine` false means no
// network at all; true does not promise the API is reachable, so this is used only to
// explain failures, never to block a request.

function subscribe(callback) {
  window.addEventListener('online', callback);
  window.addEventListener('offline', callback);
  return () => {
    window.removeEventListener('online', callback);
    window.removeEventListener('offline', callback);
  };
}

const getSnapshot = () => navigator.onLine !== false;
const getServerSnapshot = () => true;

export function useOnlineStatus() {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
