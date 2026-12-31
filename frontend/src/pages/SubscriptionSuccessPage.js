import { useEffect, useState } from 'react';
import { Link, Navigate } from 'react-router';
import { useRoles } from '../context/RolesContext';
import '../components/PlanOptions.css';
import './SubscriptionPages.css';

export const POLL_INTERVAL_MS = 2000;
export const POLL_LIMIT = 15;

// Where Stripe sends the browser after checkout. Arriving here proves nothing: the page says
// the account is subscribed only once GET /api/me does, which follows Stripe's own message
// to the server.
function SubscriptionSuccessPage() {
  const { paywall, paywallReady, plan, refresh } = useRoles();
  const [gaveUp, setGaveUp] = useState(false);

  const confirmed = plan === 'subscribed';
  // Only a definite "off" leaves: a lookup that failed must not hide the result of a payment.
  const off = paywallReady && paywall?.enabled === false;
  const polling = paywallReady && !off && !confirmed && !gaveUp;

  useEffect(() => {
    if (!polling) return undefined;
    let current = true;
    let timer;
    let reads = 0;
    const readAgain = async () => {
      await refresh();
      reads += 1;
      if (!current) return;
      if (reads >= POLL_LIMIT) setGaveUp(true);
      else timer = setTimeout(readAgain, POLL_INTERVAL_MS);
    };
    timer = setTimeout(readAgain, POLL_INTERVAL_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [polling, refresh]);

  if (off) return <Navigate to="/" replace />;

  return (
    <div className="sub-page">
      <div className="sub-inner" role="status">
        <div className="sub-eyebrow">Subscription</div>
        {confirmed && (
          <>
            <h1 className="sub-title">You are subscribed</h1>
            <p className="sub-text">Your payment is confirmed. Your plan has no daily question limit.</p>
            <div className="sub-actions">
              <Link to="/study" className="plan-btn">Go to Study</Link>
              <Link to="/pricing" className="sub-link">See your plan</Link>
            </div>
          </>
        )}
        {!confirmed && !gaveUp && (
          <>
            <h1 className="sub-title">Confirming your payment…</h1>
            <p className="sub-text">We are waiting for Stripe to confirm it. This page updates by itself.</p>
          </>
        )}
        {!confirmed && gaveUp && (
          <>
            <h1 className="sub-title">Not confirmed yet</h1>
            <p className="sub-text">
              We have not been able to confirm your payment so far. If you finished paying, do not subscribe again.
              Check again here, or look at the pricing page later: it shows your plan once the payment is confirmed.
            </p>
            <div className="sub-actions">
              <button type="button" className="plan-btn" onClick={() => setGaveUp(false)}>Check again</button>
              <Link to="/study" className="sub-link">Go to Study</Link>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default SubscriptionSuccessPage;
