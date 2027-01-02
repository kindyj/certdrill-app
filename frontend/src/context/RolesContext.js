import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useIsAuthenticated } from '@azure/msal-react';
import { useAuthFetch } from '../hooks/useAuthFetch';
import { readJson } from '../api/readJson';
import { parsePaywall } from '../api/subscription';

const PAYWALL_OFF = { enabled: false };
const REFRESH_TIMEOUT_MS = 10000;

const RolesContext = createContext({
  roles: [], isAdmin: false, isBetaTester: false, generationPaused: false, loading: true,
  paywall: PAYWALL_OFF, plan: null, paywallReady: false, refresh: () => Promise.resolve(),
});

// The Profile page counts days in the time zone saved on the user. GET /api/me
// returns the saved zone (null until one is saved); save the browser's zone when
// it differs. A response without the field (a backend that predates it) saves nothing.
// If the save fails, the next signed-in page load tries again.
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
  // leaves the UI as it is today rather than falsely claiming a pause. Study's Replace
  // button, which deletes before it generates, stays hidden after a failed fetch all the
  // same: it also needs the admin role, and that comes from the same response.
  const [generationPaused, setGenerationPaused] = useState(false);
  const [loading, setLoading] = useState(true);
  // From GET /api/me: the paywall state (parsePaywall describes it) and the user's plan,
  // 'subscribed', 'free' or null when the server could not look it up. For display only;
  // the server decides what a user may do.
  const [paywall, setPaywall] = useState(PAYWALL_OFF);
  const [plan, setPlan] = useState(null);
  // False until the signed-in user's first read has ended, so a page that leaves when the
  // paywall is off does not leave before the answer is in.
  const [meRead, setMeRead] = useState(false);

  const authFetchRef = useRef(authFetch);
  useEffect(() => { authFetchRef.current = authFetch; });
  // Goes up with each read of GET /api/me, so an answer that a newer read has overtaken
  // does not replace the newer one.
  const readRef = useRef(0);

  useEffect(() => {
    if (!isAuthenticated) {
      setRoles([]);
      setGenerationPaused(false);
      setPaywall(PAYWALL_OFF);
      setPlan(null);
      setMeRead(false);
      setLoading(false);
      return;
    }
    setLoading(true);
    const read = ++readRef.current;
    readJson(authFetch(`${process.env.REACT_APP_API_URL}/api/me`))
      .then((d) => {
        setRoles(d.roles || []);
        setGenerationPaused(!!d.generationPaused);
        if (read === readRef.current) {
          setPaywall(parsePaywall(d));
          setPlan(d.plan ?? null);
          setMeRead(true);
        }
        setLoading(false);
        saveTimeZoneIfChanged(authFetch, d);
      })
      .catch(() => {
        // No role is granted: roles stay empty, as they were before the read.
        if (read === readRef.current) {
          setPaywall(null);
          setMeRead(true);
        }
        setLoading(false);
      });
  }, [isAuthenticated]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reads the paywall state and the plan again. Never rejects. A value the server could not
  // look up, or a read that failed, leaves what is already known in place.
  const refresh = useCallback(async () => {
    const read = ++readRef.current;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);
    try {
      const res = await authFetchRef.current(`${process.env.REACT_APP_API_URL}/api/me`, { signal: controller.signal });
      if (!res.ok) return;
      const me = await res.json();
      if (read !== readRef.current) return;
      const next = parsePaywall(me);
      if (next) setPaywall(next);
      if (me.plan) setPlan(me.plan);
    } catch (err) {
      console.error('Failed to read the plan:', err);
    } finally {
      clearTimeout(timeoutId);
    }
  }, []);

  return (
    <RolesContext.Provider value={{
      roles,
      isAdmin: roles.includes('admin'),
      isBetaTester: roles.includes('beta_tester'),
      generationPaused,
      loading,
      paywall,
      plan,
      paywallReady: !isAuthenticated || meRead,
      refresh,
    }}>
      {children}
    </RolesContext.Provider>
  );
}

export const useRoles = () => useContext(RolesContext);
