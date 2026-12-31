import { Link, Navigate } from 'react-router';
import { useRoles } from '../context/RolesContext';
import '../components/PlanOptions.css';
import './SubscriptionPages.css';

// Where Stripe sends the browser when checkout is left without paying.
function SubscriptionCancelledPage() {
  const { paywall, paywallReady } = useRoles();

  if (!paywallReady) return null;
  if (paywall?.enabled !== true) return <Navigate to="/" replace />;

  return (
    <div className="sub-page">
      <div className="sub-inner">
        <div className="sub-eyebrow">Subscription</div>
        <h1 className="sub-title">Checkout cancelled</h1>
        <p className="sub-text">Nothing was charged.</p>
        <div className="sub-actions">
          <Link to="/pricing" className="plan-btn">Back to pricing</Link>
          <Link to="/study" className="sub-link">Go to Study</Link>
        </div>
      </div>
    </div>
  );
}

export default SubscriptionCancelledPage;
