import { useEffect, useRef } from 'react';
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

// Shown on Study in place of a question once the server says none is left today, and under
// the last question of the day. `takeFocus` moves focus to the heading, for the first case:
// the button that had focus is gone, and a screen reader would otherwise say nothing.
export default function UpgradePrompt({ limit = FREE_DAILY_LIMIT, resetsAt, takeFocus = false }) {
  const { pending, error, subscribe } = useStripeRedirect();
  const titleRef = useRef(null);
  useEffect(() => {
    if (takeFocus) titleRef.current.focus();
  }, [takeFocus]);
  return (
    <section className="upgrade-prompt" aria-labelledby="upgrade-prompt-title">
      <h1 id="upgrade-prompt-title" className="upgrade-prompt-title" ref={titleRef} tabIndex={-1}>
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
