import { useOnlineStatus } from '../hooks/useOnlineStatus';
import './OfflineBanner.css';

// Shown under the navigation bar while the browser has no network, so a page that cannot
// load its questions reads as "offline" rather than broken. Nothing is cached or queued:
// studying needs the server, which grades every answer.
//
// The status region is always rendered and only its text comes and goes, because screen
// readers announce a change inside a live region but not a region that appears with its
// text already in it.
export default function OfflineBanner() {
  const online = useOnlineStatus();
  return (
    <div className="offline-status" role="status">
      {!online && (
        <p className="offline-banner">
          You're offline. Studying needs a connection.
        </p>
      )}
    </div>
  );
}
