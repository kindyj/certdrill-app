import { useEffect, useState } from 'react';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import './OfflineBanner.css';

// Screen readers announce text added to a live region they already know about, not a
// region that arrives with its text in it, so the text waits this long after the page
// first renders. There is no standard figure; a second or two is the usual advice.
export const FIRST_MESSAGE_DELAY_MS = 1000;

// Shown under the navigation bar while the browser has no network, so a page that cannot
// load its questions reads as "offline" rather than broken. Nothing is cached or queued:
// studying needs the server, which grades every answer.
//
// The status region is always rendered and only its text comes and goes, so that going
// offline, and a page opened while offline, can both be announced.
export default function OfflineBanner() {
  const online = useOnlineStatus();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setReady(true), FIRST_MESSAGE_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);

  return (
    <div className="offline-status" role="status">
      {ready && !online && (
        <p className="offline-banner">
          You're offline. Studying needs a connection.
        </p>
      )}
    </div>
  );
}
