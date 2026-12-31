import { useEffect, useState } from 'react';
import { Link, Navigate } from 'react-router';
import { useIsAuthenticated, useMsal } from '@azure/msal-react';
import { loginRequest } from '../authconfig';
import { useRoles } from '../context/RolesContext';
import { useStripeRedirect } from '../hooks/useStripeRedirect';
import { fetchPaywallOnForVisitor } from '../api/subscription';
import { FREE_DAILY_LIMIT } from '../constants/pricing';
import PlanOptions from '../components/PlanOptions';
import './SubscriptionPages.css';

// true, false, or null while it is not known yet.
function usePaywallOn(isAuthenticated) {
  const { paywall, paywallReady } = useRoles();
  const [onForVisitor, setOnForVisitor] = useState(null);

  useEffect(() => {
    if (isAuthenticated) return undefined;
    let current = true;
    fetchPaywallOnForVisitor().then((on) => { if (current) setOnForVisitor(on); });
    return () => { current = false; };
  }, [isAuthenticated]);

  if (!isAuthenticated) return onForVisitor;
  return paywallReady ? paywall?.enabled === true : null;
}

function PricingPage() {
  const isAuthenticated = useIsAuthenticated();
  const { instance } = useMsal();
  const { paywall, plan } = useRoles();
  const paywallOn = usePaywallOn(isAuthenticated);
  const { pending, error, subscribe, manage } = useStripeRedirect();
  const [signingIn, setSigningIn] = useState(null);
  const [signInError, setSignInError] = useState(null);

  if (paywallOn === null) return null;
  if (!paywallOn) return <Navigate to="/" replace />;

  // MSAL returns the browser to the page that started the sign-in, so this comes back here.
  const signIn = (planKey) => {
    setSigningIn(planKey);
    setSignInError(null);
    instance.loginRedirect(loginRequest).catch((err) => {
      console.error('Login failed:', err);
      setSigningIn(null);
      setSignInError('Sign-in did not open. Please try again.');
    });
  };

  const subscribed = isAuthenticated && plan === 'subscribed';
  const limit = paywall?.limit ?? FREE_DAILY_LIMIT;

  return (
    <div className="sub-page">
      <div className="sub-inner">
        <div className="sub-eyebrow">Pricing</div>

        {subscribed ? (
          <>
            <h1 className="sub-title">You are subscribed</h1>
            <p className="sub-text">Your plan has no daily question limit.</p>
            <button type="button" className="plan-btn" onClick={manage} disabled={pending !== null}>
              {pending === 'portal' ? 'Opening…' : 'Manage subscription'}
            </button>
            {error && <p className="plan-error" role="alert">{error}</p>}
          </>
        ) : (
          <>
            <h1 className="sub-title">Free and paid plans</h1>
            <p className="sub-text">
              <strong>Free:</strong> {limit} questions a day, on any topic. The count starts again at midnight UTC.
            </p>
            <p className="sub-text">
              <strong>Paid:</strong> no daily question limit. Choose monthly or annual billing.
            </p>
            {isAuthenticated && paywall.unlimited && (
              <p className="sub-note">Your account already has no daily question limit, so it does not need a plan.</p>
            )}
            {isAuthenticated ? (
              <PlanOptions onChoose={subscribe} pending={pending} error={error} />
            ) : (
              <PlanOptions
                onChoose={signIn}
                pending={signingIn}
                error={signInError}
                buttonLabel="Sign in to subscribe"
              />
            )}
          </>
        )}

        <div className="sub-back">
          <Link to={isAuthenticated ? '/study' : '/'} className="sub-back-link">
            {isAuthenticated ? '← Back to Study' : '← Back to home'}
          </Link>
        </div>
      </div>
    </div>
  );
}

export default PricingPage;
