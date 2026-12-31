import { useEffect, useState } from 'react';
import { useAuthFetch } from './useAuthFetch';
import { requestCheckout, requestPortal } from '../api/subscription';

// Sends the browser to a Stripe page. `pending` is the plan key being opened, 'portal', or
// null; buttons are disabled while it is set. It stays set after a success, because the
// page is being left.
export function useStripeRedirect() {
  const { authFetch } = useAuthFetch();
  const [pending, setPending] = useState(null);
  const [error, setError] = useState(null);

  // The browser's Back button can restore this page exactly as it was left, with the
  // buttons still disabled.
  useEffect(() => {
    const handlePageShow = (e) => { if (e.persisted) setPending(null); };
    window.addEventListener('pageshow', handlePageShow);
    return () => window.removeEventListener('pageshow', handlePageShow);
  }, []);

  const open = async (name, request) => {
    setPending(name);
    setError(null);
    const result = await request;
    if (result.ok) {
      window.location.assign(result.url);
      return;
    }
    setPending(null);
    setError(result.message);
  };

  return {
    pending,
    error,
    clearError: () => setError(null),
    subscribe: (plan) => open(plan, requestCheckout(authFetch, plan)),
    manage: () => open('portal', requestPortal(authFetch)),
  };
}
