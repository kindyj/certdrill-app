function points(n) {
  return `${n} ${Math.abs(n) === 1 ? 'point' : 'points'}`;
}

function changeText(delta) {
  if (delta === 0) return 'unchanged';
  return `${delta > 0 ? 'up' : 'down'} ${points(Math.abs(delta))}`;
}

export function windowText(days) {
  return days === 1 ? 'today' : `over the last ${days} days`;
}

// The sentence a screen reader is given in place of the lines. Both series are cumulative
// (see ProfilePage's fillGaps and fillAccuracy): each point is where the topic stood at the
// end of that day, and the first day's point already holds all history before the window
// plus that day's own answers. So last minus first is the change since the first day, not
// over the whole window, and the sentence names that day. One point shows no change.
export function summarize(formatted) {
  const days = formatted.length;
  if (days === 0) return 'No history in this period.';

  // Accuracy is null until the topic's first answer; once set it stays set.
  const answered = formatted.filter(d => d.accuracy !== null);
  let accuracy;
  if (answered.length === 0) {
    accuracy = 'No answers yet, so no accuracy.';
  } else {
    const first = answered[0];
    const last = answered[answered.length - 1];
    if (answered.length > 1) {
      accuracy = `Accuracy ${last.accuracy}%, ${changeText(last.accuracy - first.accuracy)} since ${first.label}.`;
    } else if (first !== formatted[0]) {
      // Null on the window's first day means no history before it either, so this day
      // holds the topic's first answers ever.
      accuracy = `Accuracy ${last.accuracy}%, from the first answers on ${first.label}.`;
    } else {
      accuracy = `Accuracy ${last.accuracy}%.`;
    }
  }

  const start = formatted[0];
  const end = formatted[days - 1].confidence;
  const confidence = days > 1
    ? `Confidence ${points(end)}, ${changeText(end - start.confidence)} since ${start.label}.`
    : `Confidence ${points(end)}.`;
  return `${accuracy} ${confidence}`;
}
