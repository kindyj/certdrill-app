import { summarize } from './progressSummary';

// A 30-day window, Nov 21 to Dec 20, shaped like ProfilePage's series: each value is the
// running total at the END of that day, and the first day's value already includes all
// history before the window plus that day's own answers.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function windowOf(length) {
  return Array.from({ length }, (_, i) => {
    const date = new Date(Date.UTC(2026, 10, 21 + i));
    return { day: date.toISOString().slice(0, 10), label: `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}` };
  });
}

// steps maps a day index to the value from that day on; before the first step the value
// is `before` (0 for confidence, null for accuracy, which has no value until an answer).
function stepped(length, steps, before) {
  let value = before;
  return Array.from({ length }, (_, i) => {
    if (i in steps) value = steps[i];
    return value;
  });
}

function series({ length = 30, confidence = {}, accuracy = {} }) {
  const conf = stepped(length, confidence, 0);
  const acc = stepped(length, accuracy, null);
  return windowOf(length).map((d, i) => ({ ...d, confidence: conf[i], accuracy: acc[i] }));
}

test('gains made only on the first day are not reported as a change', () => {
  expect(summarize(series({ confidence: { 0: 9 }, accuracy: { 0: 67 } })))
    .toBe('Accuracy 67%, unchanged since Nov 21. Confidence 9 points, unchanged since Nov 21.');
});

test('gains on the first day and later: the change is counted from the first day', () => {
  expect(summarize(series({ confidence: { 0: 12, 19: 18 }, accuracy: { 0: 75, 19: 83 } })))
    .toBe('Accuracy 83%, up 8 points since Nov 21. Confidence 18 points, up 6 points since Nov 21.');
});

test('history before the window is part of the first day', () => {
  expect(summarize(series({ confidence: { 0: 840, 14: 860 }, accuracy: { 0: 60, 14: 64 } })))
    .toBe('Accuracy 64%, up 4 points since Nov 21. Confidence 860 points, up 20 points since Nov 21.');
});

test('falling values read as down', () => {
  expect(summarize(series({ confidence: { 0: 40 }, accuracy: { 0: 80, 10: 70, 20: 65 } })))
    .toBe('Accuracy 65%, down 15 points since Nov 21. Confidence 40 points, unchanged since Nov 21.');
});

test('a one-point value and change are singular', () => {
  expect(summarize(series({ confidence: { 29: 1 }, accuracy: { 0: 50, 29: 51 } })))
    .toBe('Accuracy 51%, up 1 point since Nov 21. Confidence 1 point, up 1 point since Nov 21.');
});

test('accuracy that starts partway through is measured from its first day', () => {
  expect(summarize(series({ confidence: { 12: 3, 20: 8 }, accuracy: { 12: 70, 20: 87 } })))
    .toBe('Accuracy 87%, up 17 points since Dec 3. Confidence 8 points, up 8 points since Nov 21.');
});

test('first answers on the last day give no accuracy change', () => {
  expect(summarize(series({ confidence: { 29: 5 }, accuracy: { 29: 50 } })))
    .toBe('Accuracy 50%, from the first answers on Dec 20. Confidence 5 points, up 5 points since Nov 21.');
});

test('no answers', () => {
  expect(summarize(series({})))
    .toBe('No answers yet, so no accuracy. Confidence 0 points, unchanged since Nov 21.');
});

test('a one-day window states values without a change', () => {
  expect(summarize(series({ length: 1, confidence: { 0: 9 }, accuracy: { 0: 67 } })))
    .toBe('Accuracy 67%. Confidence 9 points.');
  expect(summarize(series({ length: 1 })))
    .toBe('No answers yet, so no accuracy. Confidence 0 points.');
});

test('confidence that fell is reported as down', () => {
  expect(summarize(series({ confidence: { 0: 12, 10: 15, 20: 9 }, accuracy: { 0: 80 } })))
    .toBe('Accuracy 80%, unchanged since Nov 21. Confidence 9 points, down 3 points since Nov 21.');
});

test('an empty series', () => {
  expect(summarize([])).toBe('No history in this period.');
});

test('an accuracy of 0% is an answer, not the lack of one', () => {
  expect(summarize(series({ accuracy: { 0: 0 } })))
    .toBe('Accuracy 0%, unchanged since Nov 21. Confidence 0 points, unchanged since Nov 21.');
});
