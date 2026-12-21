import { createContext, useContext, useState, useEffect } from 'react';
import { useIsAuthenticated } from '@azure/msal-react';
import { useAuthFetch } from '../hooks/useAuthFetch';

const RolesContext = createContext({
  roles: [], isAdmin: false, isBetaTester: false, generationPaused: false, loading: true,
});

// The Profile page counts days in the time zone saved on the user. GET /api/me
// returns the saved zone (null until one is saved); save the browser's zone when
// it differs. A response without the field (an error, or a backend that predates
// it) saves nothing. If the save fails, the next signed-in page load tries again.
function saveTimeZoneIfChanged(authFetch, me) {
  if (me.timeZone === undefined) return;
  const browserTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!browserTimeZone || browserTimeZone === me.timeZone) return;
  authFetch(`${process.env.REACT_APP_API_URL}/api/me/time-zone`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeZone: browserTimeZone }),
  }).catch(err => console.error('Failed to save time zone:', err));
}

export function RolesProvider({ children }) {
  const { authFetch } = useAuthFetch();
  const isAuthenticated = useIsAuthenticated();
  const [roles, setRoles] = useState([]);
  // Site-wide kill switch, from GET /api/me. Defaults to false so a failed fetch
  // leaves the UI as it is today rather than falsely claiming a pause.
  const [generationPaused, setGenerationPaused] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!isAuthenticated) {
      setRoles([]);
      setGenerationPaused(false);
      setLoading(false);
      return;
    }
    setLoading(true);
    authFetch(`${process.env.REACT_APP_API_URL}/api/me`)
      .then(r => r.json())
      .then(d => {
        setRoles(d.roles || []);
        setGenerationPaused(!!d.generationPaused);
        setLoading(false);
        saveTimeZoneIfChanged(authFetch, d);
      })
      .catch(() => setLoading(false));
  }, [isAuthenticated]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <RolesContext.Provider value={{
      roles,
      isAdmin: roles.includes('admin'),
      isBetaTester: roles.includes('beta_tester'),
      generationPaused,
      loading,
    }}>
      {children}
    </RolesContext.Provider>
  );
}

export const useRoles = () => useContext(RolesContext);
