import { useInstallPrompt } from '../hooks/useInstallPrompt';

// "Install app" entry for the navigation menu. Renders nothing unless the browser has
// offered to install the site; NavBar.css shows it only in the phone and tablet menu.
export default function InstallAppItem({ store, onSelect }) {
  const { canInstall, promptInstall } = useInstallPrompt(store);
  if (!canInstall) return null;
  return (
    <li className="navbar-install-item">
      <button
        type="button"
        className="navbar-link navbar-install-btn"
        onClick={() => {
          if (onSelect) onSelect();
          promptInstall();
        }}
      >
        Install app
      </button>
    </li>
  );
}
