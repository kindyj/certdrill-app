import { Link } from 'react-router';
import { useStripeRedirect } from '../hooks/useStripeRedirect';
import { FREE_DAILY_LIMIT } from '../constants/pricing';
import PlanOptions from './PlanOptions';
import './UpgradePrompt.css';

// When the allowance resets, on the reader's own clock: "today at 7:00 PM, your local time".
// The day is named because midnight UTC falls on a different local day by time zone.
export function describeReset(resetsAt, now = new Date()) {
  const reset = new Date(resetsAt ?? NaN);
  if (Number.isNaN(reset.getTime())) return 'at midnight UTC';
  const time = reset.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = reset.toDateString() === now.toDateString() ? 'today' : 'tomorrow';
  return `${day} at ${time}, your local time`;
}

// Shown on Study in place of a question once the server says none is left today.
export default function UpgradePrompt({ limit = FREE_DAILY_LIMIT, resetsAt }) {
  const { pending, error, subscribe } = useStripeRedirect();
  return (
    <section className="upgrade-prompt" aria-labelledby="upgrade-prompt-title">
      <h1 id="upgrade-prompt-title" className="upgrade-prompt-title">
        You have used today's {limit} free questions
      </h1>
      <p className="upgrade-prompt-text">
        You get {limit} more {describeReset(resetsAt)}. A paid plan has no daily question limit.
      </p>
      <PlanOptions onChoose={subscribe} pending={pending} error={error} />
      <p className="upgrade-prompt-more">
        <Link to="/pricing">Compare free and paid</Link>
      </p>
    </section>
  );
}
