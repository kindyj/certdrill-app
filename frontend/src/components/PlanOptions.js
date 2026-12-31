import { PLANS } from '../constants/pricing';
import './PlanOptions.css';

// The paid plans, each with one button. `pending` is the key of the plan being opened.
export default function PlanOptions({ onChoose, pending, error, buttonLabel = 'Subscribe' }) {
  return (
    <>
      <div className="plan-options">
        {PLANS.map((plan) => (
          <div key={plan.key} className="plan-card">
            <h2 className="plan-name">{plan.name}</h2>
            <p className="plan-price">
              {plan.price} <span className="plan-period">{plan.period}</span>
            </p>
            <p className="plan-detail">No daily question limit. {plan.renewal}</p>
            <button
              type="button"
              className="plan-btn"
              onClick={() => onChoose(plan.key)}
              disabled={pending !== null}
              aria-label={`${buttonLabel}: ${plan.name}, ${plan.price} ${plan.period}`}
            >
              {pending === plan.key ? 'Opening…' : buttonLabel}
            </button>
          </div>
        ))}
      </div>
      {error && <p className="plan-error" role="alert">{error}</p>}
    </>
  );
}
