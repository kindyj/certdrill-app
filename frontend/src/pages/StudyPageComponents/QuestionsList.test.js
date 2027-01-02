import React, { act } from 'react';
import QuestionsList from './QuestionsList';
import {
  render, settle, click, changeValue, button, find, text, alerts, reply, deferred, networkError,
} from '../../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));
jest.mock('react-router', () => ({
  Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a>,
}));
const mockUseRoles = jest.fn();
jest.mock('../../context/RolesContext', () => ({
  useRoles: () => mockUseRoles(),
}));

const QUESTION = {
  id: 7,
  topic_id: 3,
  question_text: 'Which port does HTTPS use by default?',
  correct_answer: '443',
  options: ['443', '80', '22', '25'],
  explanation: 'HTTPS listens on port 443.',
  incorrect_explanations: [],
  key_terms: [],
  youtube_link: 'https://www.youtube.com/watch?v=abc',
  last_confidence: 1,
  last_answered_at: '1970-01-01T00:00:00Z',
};

const OTHER_QUESTION = { ...QUESTION, id: 8, question_text: 'Which port does SSH use by default?', correct_answer: '22' };

const READS = {
  'GET /api/questions/3': () => reply(200, [QUESTION]),
};
// Further Learning's reads, for both questions.
for (const id of [7, 8]) {
  READS[`GET /api/video-ratings/${id}`] = () => reply(200, { short: { score: 0, userVote: null }, top: { score: 0, userVote: null } });
  READS[`GET /api/comments/${id}`] = () => reply(200, { comments: [], viewer_user_id: 1 });
  READS[`GET /api/resource-completions/${id}`] = () => reply(200, { completions: [] });
}

let unexpected;
let calls;

// Answers each request from `writes` (or the reads above). A handler may be a list, used
// one reply per call, so a test can fail a request and then let the retry succeed. A
// handler is given the request's options.
function serve(writes = {}) {
  const queues = Object.fromEntries(Object.entries(writes).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]));
  mockAuthFetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${url.replace(/^.*?(\/api\/)/, '$1')}`;
    calls.push({ key, options, body: options.body ? JSON.parse(options.body) : undefined });
    const handler = queues[key];
    if (Array.isArray(handler)) {
      if (handler.length === 0) throw new Error(`no reply left for ${key}`);
      return handler.shift()(options);
    }
    if (handler) return handler(options);
    if (READS[key]) return READS[key]();
    unexpected.push(key);
    return networkError();
  });
}

function props(overrides = {}) {
  return {
    questions: [QUESTION],
    selectedTopic: '3',
    selectedDomain: '1',
    isRandomMode: false,
    onGenerateQuestion: jest.fn(),
    generatingQuestion: false,
    isAdmin: false,
    onBatchGenerate: jest.fn(),
    batchGenerating: false,
    batchProgress: 0,
    goalPace: null,
    questionsLoading: false,
    ...overrides,
  };
}

let view;

// StudyPage mounts the list with no questions and passes them in once they load; the
// list clears its question when the domain is first set, so render in that order.
async function show(overrides) {
  view = await render(<QuestionsList {...props({ ...overrides, questions: [] })} />);
  await view.rerender(<QuestionsList {...props(overrides)} />);
  return view.container;
}

async function chooseAnswer(container, option) {
  await click(button(container, 'Skip'));
  await click(find(container, `input[type="radio"][value="${option}"]`));
}

function isRevealed(container) {
  return find(container, '.study-answer-reveal') !== null;
}

function radio(container, option) {
  return find(container, `input[type="radio"][value="${option}"]`);
}

function count(key) {
  return calls.filter((call) => call.key === key).length;
}

function sent(key) {
  return calls.filter((call) => call.key === key);
}

const JSON_BODY = { 'Content-Type': 'application/json' };

// A save the server never answers: it ends only when the request is aborted.
function untilAborted(options) {
  return new Promise((resolve, reject) => {
    options.signal?.addEventListener('abort', () => {
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      reject(err);
    });
  });
}

// settle() waits on a timer, which never fires while timers are faked. This lets pending
// promises, and the updates they cause, finish without one.
async function flushPromises() {
  await act(async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
}

async function clickNow(element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await flushPromises();
}

// Study Everything: every question in the list has been answered before, so the card
// offers Load More Questions.
const ANSWERED = { ...QUESTION, last_answered_at: '2026-12-01T00:00:00Z' };
const ANSWERED_OTHER = { ...OTHER_QUESTION, last_answered_at: '2026-12-01T00:00:00Z' };

const realConfirm = window.confirm;

beforeEach(() => {
  unexpected = [];
  calls = [];
  mockAuthFetch.mockReset();
  mockUseRoles.mockReturnValue({ generationPaused: false, isAdmin: false });
  window.alert = jest.fn();
});

afterEach(() => {
  jest.useRealTimers();
  window.confirm = realConfirm;
  if (view) view.unmount();
  view = null;
  expect(unexpected).toEqual([]);
});

describe('submitting an answer', () => {
  test('a 500 is not revealed as answered, says it was not saved, and the retry can succeed', async () => {
    serve({
      'POST /api/questions/7': [
        () => reply(500, { error: 'Database query error' }),
        () => reply(201, { message: 'Answer submitted successfully.', userAnswerId: 91 }),
      ],
    });
    const c = await show();
    await chooseAnswer(c, '443');
    expect(alerts(c)).toEqual([]);
    const fetchesBefore = count('GET /api/questions/3');
    await click(button(c, 'Submit Answer'));

    expect(alerts(c)).toEqual(['Your answer was not saved. Please try again.']);
    expect(find(c, '[role="alert"]').className).toBe('study-save-error');
    expect(text(c)).not.toContain('Database query error');
    // The next question is fetched only once the answer is known to be saved.
    expect(count('GET /api/questions/3')).toBe(fetchesBefore);
    expect(isRevealed(c)).toBe(false);
    expect(button(c, 'High')).toBeNull();
    expect(find(c, '.further-learning')).toBeNull();
    expect(button(c, 'Submit Answer').disabled).toBe(false);

    await click(button(c, 'Submit Answer'));

    expect(isRevealed(c)).toBe(true);
    expect(text(c)).not.toContain('was not saved');
    expect(button(c, 'High')).not.toBeNull();
    const answerPosts = calls.filter((call) => call.key === 'POST /api/questions/7');
    expect(answerPosts).toHaveLength(2);
    expect(answerPosts[1].body).toEqual({ answer: '443', correct_answer: '443', is_correct: true });
    expect(answerPosts[1].options.headers).toEqual(JSON_BODY);
    expect(count('GET /api/questions/3')).toBe(fetchesBefore + 1);
  });

  test('a 429 shows the server text that says when to try again', async () => {
    serve({ 'POST /api/questions/7': () => reply(429, { error: 'Too many requests. Please try again in about 4 minutes.' }) });
    const c = await show();
    await chooseAnswer(c, '80');
    await click(button(c, 'Submit Answer'));

    expect(text(c)).toContain('Your answer was not saved. Too many requests. Please try again in about 4 minutes.');
    expect(isRevealed(c)).toBe(false);
    expect(button(c, 'Submit Answer')).not.toBeNull();
  });

  test('a request that gets no response is not revealed as answered', async () => {
    serve({ 'POST /api/questions/7': () => networkError() });
    const c = await show();
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));

    expect(text(c)).toContain('Your answer was not saved. Please try again.');
    expect(isRevealed(c)).toBe(false);
    expect(button(c, 'High')).toBeNull();
    expect(button(c, 'Submit Answer')).not.toBeNull();
  });

  test('while the answer is saving, the button says so and the options and typed answer are locked', async () => {
    const pending = deferred();
    serve({ 'POST /api/questions/7': () => pending.promise });
    const c = await show();
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));

    expect(button(c, 'Saving…').disabled).toBe(true);
    for (const option of QUESTION.options) {
      expect(radio(c, option).disabled).toBe(true);
    }
    expect(find(c, '.study-answer-input').disabled).toBe(true);

    pending.resolve({ ok: true, status: 201, json: () => Promise.resolve({ userAnswerId: 92 }) });
    await settle();
    expect(isRevealed(c)).toBe(true);
  });

  test('the old message goes while the retry saves', async () => {
    const retry = deferred();
    serve({ 'POST /api/questions/7': [() => reply(500, {}), () => retry.promise] });
    const c = await show();
    await chooseAnswer(c, '80');
    await click(button(c, 'Submit Answer'));
    expect(text(c)).toContain('Your answer was not saved.');

    await click(button(c, 'Submit Answer'));
    expect(button(c, 'Saving…')).not.toBeNull();
    expect(text(c)).not.toContain('was not saved');

    retry.resolve({ ok: true, status: 201, json: () => Promise.resolve({ userAnswerId: 98 }) });
    await settle();
    expect(isRevealed(c)).toBe(true);
  });

  test('a save that gets no reply within 15 seconds says it timed out, and the retry can succeed', async () => {
    serve({
      'POST /api/questions/7': [(options) => untilAborted(options), () => reply(201, { userAnswerId: 97 })],
    });
    const c = await show();
    await chooseAnswer(c, '443');

    jest.useFakeTimers();
    await clickNow(button(c, 'Submit Answer'));
    await act(async () => { jest.advanceTimersByTime(14999); });
    await flushPromises();
    expect(button(c, 'Saving…')).not.toBeNull();

    await act(async () => { jest.advanceTimersByTime(1); });
    await flushPromises();
    expect(text(c)).toContain('Your answer was not saved. The request timed out. Please try again.');
    expect(isRevealed(c)).toBe(false);
    expect(button(c, 'Submit Answer').disabled).toBe(false);
    expect(radio(c, '443').disabled).toBe(false);

    await clickNow(button(c, 'Submit Answer'));
    expect(isRevealed(c)).toBe(true);
    // A request that has finished is not aborted when its 15 seconds run out.
    await act(async () => { jest.advanceTimersByTime(15000); });
    const answerPosts = calls.filter((call) => call.key === 'POST /api/questions/7');
    expect(answerPosts).toHaveLength(2);
    expect(answerPosts[1].options.signal.aborted).toBe(false);
  });

  test('after a save, Next Question serves the question fetched once the answer was recorded', async () => {
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 99 }),
      // Skip fetches a next question before the answer is recorded; the save fetches again.
      'GET /api/questions/3': [() => reply(200, [QUESTION]), () => reply(200, [OTHER_QUESTION])],
    });
    const c = await show();
    await chooseAnswer(c, '80');
    await click(button(c, 'Submit Answer'));
    expect(count('GET /api/questions/3')).toBe(2);

    await click(button(c, 'Next Question →'));
    expect(text(c)).toContain('Which port does SSH use by default?');
  });

  test('a saved right answer is shown as right, with confidence buttons', async () => {
    serve({ 'POST /api/questions/7': () => reply(201, { userAnswerId: 108 }) });
    const c = await show();
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));

    expect(isRevealed(c)).toBe(true);
    expect(text(c)).toContain('Correct!');
    expect(button(c, 'High')).not.toBeNull();
    expect(find(c, '.further-learning')).not.toBeNull();
  });

  test('a saved wrong answer is shown as wrong, with no confidence buttons', async () => {
    serve({ 'POST /api/questions/7': () => reply(201, { userAnswerId: 109 }) });
    const c = await show();
    await chooseAnswer(c, '80');
    await click(button(c, 'Submit Answer'));

    expect(isRevealed(c)).toBe(true);
    expect(radio(c, '80').closest('label').className).toContain('incorrect');
    expect(text(c)).not.toContain('Correct!');
    expect(button(c, 'High')).toBeNull();
    expect(calls.find((call) => call.key === 'POST /api/questions/7').body)
      .toEqual({ answer: '80', correct_answer: '443', is_correct: false });
  });

  test('answering the last unanswered question offers to generate a new one', async () => {
    serve({ 'POST /api/questions/7': () => reply(201, { userAnswerId: 100 }) });
    const c = await show();
    expect(text(c)).not.toContain('Generate New Question');

    await chooseAnswer(c, '80');
    await click(button(c, 'Submit Answer'));
    expect(text(c)).toContain('Generate New Question');
  });

  test('a save that finishes after another question is shown does not reveal that question, and that question can be answered', async () => {
    const pending = deferred();
    serve({ 'POST /api/questions/7': () => pending.promise });
    const c = await show();
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));

    await view.rerender(<QuestionsList {...props({ questions: [OTHER_QUESTION] })} />);
    expect(text(c)).toContain('Which port does SSH use by default?');

    pending.resolve({ ok: true, status: 201, json: () => Promise.resolve({ userAnswerId: 93 }) });
    await settle();
    expect(isRevealed(c)).toBe(false);
    expect(button(c, 'High')).toBeNull();

    await click(button(c, 'Skip'));
    expect(button(c, 'Submit Answer')).not.toBeNull();
    expect(radio(c, '22').disabled).toBe(false);
  });

  test('a save that fails after the list changes is not reported on the new question', async () => {
    const pending = deferred();
    serve({ 'POST /api/questions/7': () => pending.promise });
    const c = await show();
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    await view.rerender(<QuestionsList {...props({ questions: [OTHER_QUESTION] })} />);
    await click(button(c, 'Skip'));

    pending.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'Database query error' }) });
    await settle();
    expect(text(c)).not.toContain('was not saved');
    expect(button(c, 'Submit Answer')).not.toBeNull();
  });

  test("a failed save's message does not follow the learner to the next topic", async () => {
    serve({ 'POST /api/questions/7': () => reply(500, {}) });
    const c = await show();
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    expect(text(c)).toContain('Your answer was not saved.');

    await view.rerender(<QuestionsList {...props({ questions: [OTHER_QUESTION] })} />);
    await click(button(c, 'Skip'));
    expect(text(c)).not.toContain('was not saved');
  });

  test('a late save for the last question leaves the next question saving', async () => {
    const first = deferred();
    const second = deferred();
    serve({ 'POST /api/questions/7': () => first.promise, 'POST /api/questions/8': () => second.promise });
    const c = await show();
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));

    await view.rerender(<QuestionsList {...props({ questions: [OTHER_QUESTION] })} />);
    await chooseAnswer(c, '22');
    await click(button(c, 'Submit Answer'));
    expect(button(c, 'Saving…').disabled).toBe(true);

    first.resolve({ ok: true, status: 201, json: () => Promise.resolve({ userAnswerId: 117 }) });
    await settle();
    expect(button(c, 'Saving…').disabled).toBe(true);
    expect(radio(c, '22').disabled).toBe(true);
    expect(isRevealed(c)).toBe(false);

    second.resolve({ ok: true, status: 201, json: () => Promise.resolve({ userAnswerId: 118 }) });
    await settle();
    expect(isRevealed(c)).toBe(true);
    expect(text(c)).toContain('Correct!');
  });

  test('answering every question of a longer list, one after the other, offers to generate a new one', async () => {
    const second = { ...OTHER_QUESTION, last_confidence: 2 };
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 119 }),
      'POST /api/questions/8': () => reply(201, { userAnswerId: 120 }),
      'GET /api/questions/3': () => reply(200, [second]),
      'POST /api/confidence/8': () => reply(200, { message: 'Confidence level recorded successfully' }),
    });
    const c = await show({ questions: [QUESTION, second] });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    expect(text(c)).not.toContain('Generate New Question');

    await click(button(c, 'Next Question →'));
    await chooseAnswer(c, '22');
    await click(button(c, 'Submit Answer'));
    expect(sent('POST /api/questions/8')[0].body).toEqual({ answer: '22', correct_answer: '22', is_correct: true });
    expect(text(c)).toContain('Correct!');
    expect(text(c)).toContain('Generate New Question');

    // The rating is for the question on the card, and replaces that question's last rating in the total.
    expect(find(c, '.study-stats-bar').textContent).toContain('3 / 6');
    await click(button(c, 'High'));
    expect(sent('POST /api/confidence/8')[0].body).toEqual({ userAnswerId: 120, confidence: 3 });
    expect(find(c, '.study-stats-bar').textContent).toContain('4 / 6');
  });

  test('a save that finishes after the domain is changed does nothing more', async () => {
    const pending = deferred();
    serve({ 'POST /api/questions/7': () => pending.promise });
    const list = [QUESTION];
    const c = await show({ questions: list });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    const fetchesBefore = count('GET /api/questions/3');

    await view.rerender(<QuestionsList {...props({ questions: list, selectedDomain: '2' })} />);
    expect(text(c)).toContain('No questions yet for this topic.');

    pending.resolve({ ok: true, status: 201, json: () => Promise.resolve({ userAnswerId: 107 }) });
    await settle();
    expect(count('GET /api/questions/3')).toBe(fetchesBefore);
    expect(text(c)).toContain('No questions yet for this topic.');
  });
});

describe('Study Everything', () => {
  test('Load More during a save: the late save is dropped and the new question can be answered', async () => {
    const pending = deferred();
    serve({
      'POST /api/questions/7': () => pending.promise,
      'GET /api/questions/random': () => reply(200, [ANSWERED_OTHER]),
    });
    const c = await show({ isRandomMode: true, questions: [ANSWERED] });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    expect(button(c, 'Saving…')).not.toBeNull();

    await click(button(c, 'Load More Questions'));
    expect(text(c)).toContain('Which port does SSH use by default?');
    pending.resolve({ ok: true, status: 201, json: () => Promise.resolve({ userAnswerId: 101 }) });
    await settle();
    expect(isRevealed(c)).toBe(false);

    await click(button(c, 'Skip'));
    expect(button(c, 'Submit Answer')).not.toBeNull();
    expect(radio(c, '22').disabled).toBe(false);
  });

  test('Load More during a save that brings back the same question: the late save does not reveal it', async () => {
    const pending = deferred();
    serve({
      'POST /api/questions/7': () => pending.promise,
      'GET /api/questions/random': () => reply(200, [ANSWERED]),
    });
    const c = await show({ isRandomMode: true, questions: [ANSWERED] });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));

    await click(button(c, 'Load More Questions'));
    expect(text(c)).toContain('Which port does HTTPS use by default?');
    pending.resolve({ ok: true, status: 201, json: () => Promise.resolve({ userAnswerId: 102 }) });
    await settle();

    expect(isRevealed(c)).toBe(false);
    expect(text(c)).not.toContain('Correct!');
  });

  test('a save that fails after Load More is not reported on the new question', async () => {
    const pending = deferred();
    serve({
      'POST /api/questions/7': () => pending.promise,
      'GET /api/questions/random': () => reply(200, [ANSWERED_OTHER]),
    });
    const c = await show({ isRandomMode: true, questions: [ANSWERED] });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    await click(button(c, 'Load More Questions'));
    await click(button(c, 'Skip'));

    pending.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'Database query error' }) });
    await settle();
    expect(text(c)).toContain('Which port does SSH use by default?');
    expect(text(c)).not.toContain('was not saved');
    expect(button(c, 'Submit Answer')).not.toBeNull();
  });

  test('a save that finishes after Load More is not aborted when its 15 seconds run out', async () => {
    const pending = deferred();
    serve({
      'POST /api/questions/7': () => pending.promise,
      'GET /api/questions/random': () => reply(200, [ANSWERED_OTHER]),
    });
    const c = await show({ isRandomMode: true, questions: [ANSWERED] });
    await chooseAnswer(c, '443');

    jest.useFakeTimers();
    await clickNow(button(c, 'Submit Answer'));
    await clickNow(button(c, 'Load More Questions'));
    expect(text(c)).toContain('Which port does SSH use by default?');

    pending.resolve({ ok: true, status: 201, json: () => Promise.resolve({ userAnswerId: 121 }) });
    await flushPromises();
    await act(async () => { jest.advanceTimersByTime(15000); });
    expect(sent('POST /api/questions/7')[0].options.signal.aborted).toBe(false);
    expect(isRevealed(c)).toBe(false);
  });

  test("a failed save's message does not follow Load More", async () => {
    serve({
      'POST /api/questions/7': () => reply(500, {}),
      'GET /api/questions/random': () => reply(200, [ANSWERED_OTHER]),
    });
    const c = await show({ isRandomMode: true, questions: [ANSWERED] });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    expect(text(c)).toContain('Your answer was not saved.');

    await click(button(c, 'Load More Questions'));
    await click(button(c, 'Skip'));
    expect(text(c)).not.toContain('was not saved');
  });
});

describe('rating confidence', () => {
  async function answerCorrectly(c) {
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
  }

  test('a rating the server rejects is not shown as recorded, and the retry can succeed', async () => {
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 94 }),
      'POST /api/confidence/7': [
        () => reply(500, { error: 'Database query error' }),
        () => reply(200, { message: 'Confidence level recorded successfully' }),
      ],
    });
    const c = await show();
    await answerCorrectly(c);
    await click(button(c, 'High'));

    expect(calls.find((call) => call.key === 'POST /api/confidence/7').body).toEqual({ userAnswerId: 94, confidence: 3 });
    expect(sent('POST /api/confidence/7')[0].options.headers).toEqual(JSON_BODY);
    expect(alerts(c)).toEqual(['Your confidence rating was not saved. Please try again.']);
    expect(find(c, '[role="alert"]').className).toBe('study-save-error');
    expect(text(c)).not.toContain('Confidence recorded');
    expect(button(c, 'High')).not.toBeNull();
    expect(find(c, '.study-stats-bar').textContent).toContain('1 / 3');

    await click(button(c, 'High'));

    expect(text(c)).toContain('Confidence recorded ✓');
    expect(text(c)).not.toContain('was not saved');
    expect(find(c, '.study-stats-bar').textContent).toContain('3 / 3');
  });

  test('a rating that gets no response is not shown as recorded', async () => {
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 95 }),
      'POST /api/confidence/7': () => networkError(),
    });
    const c = await show();
    await answerCorrectly(c);
    await click(button(c, 'Low'));

    expect(text(c)).toContain('Your confidence rating was not saved. Please try again.');
    expect(calls.find((call) => call.key === 'POST /api/confidence/7').body).toEqual({ userAnswerId: 95, confidence: 1 });
    expect(text(c)).not.toContain('Confidence recorded');
  });

  test('a Medium rating is sent and counted as Medium, also when the saved answer came back without an id', async () => {
    serve({
      'POST /api/questions/7': () => reply(201),
      'POST /api/confidence/7': () => reply(200, { message: 'Confidence level recorded successfully' }),
    });
    const c = await show();
    await answerCorrectly(c);
    await click(button(c, 'Medium'));

    expect(sent('POST /api/confidence/7')[0].body).toEqual({ userAnswerId: null, confidence: 2 });
    expect(text(c)).toContain('Confidence recorded ✓');
    expect(find(c, '.study-stats-bar').textContent).toContain('2 / 3');
  });

  test('two quick clicks on a rating send it once and count it once in the total', async () => {
    const pending = deferred();
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 122 }),
      'POST /api/confidence/7': () => pending.promise,
    });
    const c = await show();
    await answerCorrectly(c);
    await click(button(c, 'High'));
    await click(button(c, 'High'));
    await click(button(c, 'Low'));

    expect(sent('POST /api/confidence/7').map((call) => call.body)).toEqual([{ userAnswerId: 122, confidence: 3 }]);
    for (const label of ['Low', 'Medium', 'High']) {
      expect(button(c, label).disabled).toBe(true);
    }

    pending.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: 'Confidence level recorded successfully' }) });
    await settle();
    expect(count('POST /api/confidence/7')).toBe(1);
    expect(text(c)).toContain('Confidence recorded ✓');
    expect(find(c, '.study-stats-bar').textContent).toContain('3 / 3');
  });

  test('after a rejected rating the buttons can be used again', async () => {
    const first = deferred();
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 126 }),
      'POST /api/confidence/7': [() => first.promise, () => reply(200, { message: 'Confidence level recorded successfully' })],
    });
    const c = await show();
    await answerCorrectly(c);
    await click(button(c, 'Medium'));
    expect(button(c, 'Medium').disabled).toBe(true);

    first.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
    await settle();
    expect(alerts(c)).toEqual(['Your confidence rating was not saved. Please try again.']);
    for (const label of ['Low', 'Medium', 'High']) {
      expect(button(c, label).disabled).toBe(false);
    }

    await click(button(c, 'Medium'));
    expect(count('POST /api/confidence/7')).toBe(2);
    expect(text(c)).toContain('Confidence recorded ✓');
    expect(find(c, '.study-stats-bar').textContent).toContain('2 / 3');
  });

  test('a rating still saving when the learner moves on leaves the next question free to rate', async () => {
    const rating = deferred();
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 127 }),
      'POST /api/questions/8': () => reply(201, { userAnswerId: 128 }),
      'GET /api/questions/3': () => reply(200, [OTHER_QUESTION]),
      'POST /api/confidence/7': () => rating.promise,
      'POST /api/confidence/8': () => reply(200, { message: 'Confidence level recorded successfully' }),
    });
    const c = await show({ questions: [QUESTION, OTHER_QUESTION] });
    await answerCorrectly(c);
    await click(button(c, 'High'));
    await click(button(c, 'Next Question →'));
    await chooseAnswer(c, '22');
    await click(button(c, 'Submit Answer'));

    expect(button(c, 'Low').disabled).toBe(false);
    await click(button(c, 'Low'));
    expect(sent('POST /api/confidence/8').map((call) => call.body)).toEqual([{ userAnswerId: 128, confidence: 1 }]);
    expect(text(c)).toContain('Confidence recorded ✓');
  });

  test("a late reply for the last question's rating leaves the next question's rating saving", async () => {
    const first = deferred();
    const second = deferred();
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 132 }),
      'POST /api/questions/8': () => reply(201, { userAnswerId: 133 }),
      'GET /api/questions/3': () => reply(200, [OTHER_QUESTION]),
      'POST /api/confidence/7': () => first.promise,
      'POST /api/confidence/8': () => second.promise,
    });
    const c = await show({ questions: [QUESTION, OTHER_QUESTION] });
    await answerCorrectly(c);
    await click(button(c, 'High'));
    await click(button(c, 'Next Question →'));
    await chooseAnswer(c, '22');
    await click(button(c, 'Submit Answer'));
    await click(button(c, 'High'));
    expect(button(c, 'High').disabled).toBe(true);

    first.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: 'Confidence level recorded successfully' }) });
    await settle();
    expect(button(c, 'High').disabled).toBe(true);
    await click(button(c, 'High'));
    expect(count('POST /api/confidence/8')).toBe(1);

    second.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: 'Confidence level recorded successfully' }) });
    await settle();
    expect(text(c)).toContain('Confidence recorded ✓');
  });

  test('a rating still saving when the list changes leaves the new list free to rate', async () => {
    const rating = deferred();
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 129 }),
      'POST /api/questions/8': () => reply(201, { userAnswerId: 130 }),
      'POST /api/confidence/7': () => rating.promise,
      'POST /api/confidence/8': () => reply(200, { message: 'Confidence level recorded successfully' }),
    });
    const c = await show();
    await answerCorrectly(c);
    await click(button(c, 'High'));

    await view.rerender(<QuestionsList {...props({ questions: [OTHER_QUESTION] })} />);
    await chooseAnswer(c, '22');
    await click(button(c, 'Submit Answer'));

    expect(button(c, 'High').disabled).toBe(false);
    await click(button(c, 'High'));
    expect(sent('POST /api/confidence/8').map((call) => call.body)).toEqual([{ userAnswerId: 130, confidence: 3 }]);
    expect(text(c)).toContain('Confidence recorded ✓');
  });

  // The learner rates, then moves to the next question before the rating's reply arrives.
  async function rateThenMoveOn(rating) {
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 103 }),
      'POST /api/questions/8': () => reply(201, { userAnswerId: 104 }),
      'GET /api/questions/3': () => reply(200, [OTHER_QUESTION]),
      'POST /api/confidence/7': () => rating.promise,
    });
    const c = await show();
    await answerCorrectly(c);
    await click(button(c, 'High'));
    await click(button(c, 'Next Question →'));
    expect(text(c)).toContain('Which port does SSH use by default?');
    return c;
  }

  async function answerNextCorrectly(c) {
    await chooseAnswer(c, '22');
    await click(button(c, 'Submit Answer'));
    expect(text(c)).toContain('Correct!');
  }

  test('a rating that gets no reply within 15 seconds says so and frees the buttons', async () => {
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 150 }),
      'POST /api/confidence/7': untilAborted,
    });
    const c = await show();
    await answerCorrectly(c);
    jest.useFakeTimers();
    await clickNow(button(c, 'High'));

    await act(async () => { jest.advanceTimersByTime(14999); });
    await flushPromises();
    expect(button(c, 'High').disabled).toBe(true);
    expect(text(c)).not.toContain('was not saved');
    await act(async () => { jest.advanceTimersByTime(1); });
    await flushPromises();

    expect(alerts(c)).toEqual(['Your confidence rating was not saved. The request timed out. Please try again.']);
    expect(button(c, 'High').disabled).toBe(false);
  });

  // A browser takes focus off a button that is disabled; jsdom does not, so the test does.
  function loseFocus() {
    const elsewhere = document.body.appendChild(document.createElement('input'));
    elsewhere.focus();
    elsewhere.remove();
  }

  test.each([
    ['goes back to the button after a rejected rating', false],
    ['stays where the learner put it during the save', true],
  ])('focus %s', async (_, movedAway) => {
    const pending = deferred();
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 151 }),
      'POST /api/confidence/7': () => pending.promise,
    });
    const c = await show();
    await answerCorrectly(c);
    button(c, 'Medium').focus();
    await click(button(c, 'Medium'));
    loseFocus();
    const flag = button(c, '⚑ Flag an issue');
    if (movedAway) flag.focus();

    pending.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
    await settle();
    expect(document.activeElement).toBe(movedAway ? flag : button(c, 'Medium'));
  });

  test('a rating that fails after the learner has moved on is not reported on the next question', async () => {
    const rating = deferred();
    const c = await rateThenMoveOn(rating);

    rating.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'Database query error' }) });
    await settle();
    await answerNextCorrectly(c);

    expect(text(c)).not.toContain('was not saved');
    expect(button(c, 'High')).not.toBeNull();
  });

  test('a rating that saves after the learner has moved on counts in the total, and the next question still asks for its own', async () => {
    const rating = deferred();
    const c = await rateThenMoveOn(rating);
    expect(find(c, '.study-stats-bar').textContent).toContain('1 / 3');

    rating.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: 'Confidence level recorded successfully' }) });
    await settle();
    expect(find(c, '.study-stats-bar').textContent).toContain('3 / 3');
    await answerNextCorrectly(c);

    expect(text(c)).not.toContain('Confidence recorded');
    expect(button(c, 'High')).not.toBeNull();
  });

  test('a rating that failed is not reported on the next question', async () => {
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 110 }),
      'POST /api/questions/8': () => reply(201, { userAnswerId: 111 }),
      'GET /api/questions/3': () => reply(200, [OTHER_QUESTION]),
      'POST /api/confidence/7': () => reply(500, {}),
    });
    const c = await show({ questions: [QUESTION, OTHER_QUESTION] });
    await answerCorrectly(c);
    await click(button(c, 'High'));
    expect(text(c)).toContain('Your confidence rating was not saved.');

    await click(button(c, 'Next Question →'));
    await answerNextCorrectly(c);
    expect(text(c)).not.toContain('was not saved');
  });

  test('a rating that failed is not reported on the first question of a new list', async () => {
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 112 }),
      'POST /api/questions/8': () => reply(201, { userAnswerId: 113 }),
      'POST /api/confidence/7': () => reply(500, {}),
    });
    const c = await show();
    await answerCorrectly(c);
    await click(button(c, 'High'));
    expect(text(c)).toContain('Your confidence rating was not saved.');

    await view.rerender(<QuestionsList {...props({ questions: [OTHER_QUESTION] })} />);
    await answerNextCorrectly(c);
    expect(text(c)).not.toContain('was not saved');
  });

  test('the old rating message goes while the retry saves', async () => {
    const retry = deferred();
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 114 }),
      'POST /api/confidence/7': [() => reply(500, {}), () => retry.promise],
    });
    const c = await show();
    await answerCorrectly(c);
    await click(button(c, 'High'));
    expect(text(c)).toContain('Your confidence rating was not saved.');

    await click(button(c, 'High'));
    expect(text(c)).not.toContain('was not saved');

    retry.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: 'Confidence level recorded successfully' }) });
    await settle();
    expect(text(c)).toContain('Confidence recorded ✓');
  });

  test("a rating that saves after the topic has changed leaves the new topic's total alone", async () => {
    const rating = deferred();
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 105 }),
      'POST /api/confidence/7': () => rating.promise,
    });
    const c = await show();
    await answerCorrectly(c);
    await click(button(c, 'High'));

    await view.rerender(<QuestionsList {...props({ questions: [OTHER_QUESTION] })} />);
    expect(find(c, '.study-stats-bar').textContent).toContain('1 / 3');
    rating.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: 'Confidence level recorded successfully' }) });
    await settle();
    expect(find(c, '.study-stats-bar').textContent).toContain('1 / 3');
  });
});

describe('the confidence in each question is its latest state', () => {
  const saved = () => reply(200, { message: 'Confidence level recorded successfully' });
  const HIGH_QUESTION = { ...QUESTION, last_confidence: 3 };
  const total = (c) => find(c, '.study-stats-bar').textContent;

  async function submit(c, option) {
    await chooseAnswer(c, option);
    await click(button(c, 'Submit Answer'));
  }

  test('a saved wrong answer drops the question to 0 in the total and the goal bar', async () => {
    serve({ 'POST /api/questions/7': () => reply(201, { userAnswerId: 140 }) });
    const c = await show({ questions: [HIGH_QUESTION, OTHER_QUESTION], goalPace: { timePct: 0.5 } });
    expect(total(c)).toContain('4 / 6');
    expect(total(c)).toContain("4 / 3Today's Goal");

    await submit(c, '80');
    expect(total(c)).toContain('1 / 6');
    expect(total(c)).toContain("1 / 3Today's Goal");
  });

  test('a right answer leaves the total alone until it is rated', async () => {
    serve({ 'POST /api/questions/7': () => reply(201, { userAnswerId: 141 }) });
    const c = await show({ questions: [HIGH_QUESTION] });
    await submit(c, '443');
    expect(total(c)).toContain('3 / 3');
    expect(text(c)).toContain('Previous: 3');
  });

  test('a wrong answer that was not saved leaves the total alone', async () => {
    serve({ 'POST /api/questions/7': () => reply(500, {}) });
    const c = await show({ questions: [HIGH_QUESTION] });
    await submit(c, '80');
    expect(total(c)).toContain('3 / 3');
  });

  test('after a lapse the question shows Previous: 0, and a new rating counts in full', async () => {
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 142 }),
      'GET /api/questions/3': () => reply(200, [{ ...QUESTION, last_confidence: 0 }]),
      'POST /api/confidence/7': saved,
    });
    const c = await show({ questions: [HIGH_QUESTION] });
    await submit(c, '80');
    await click(button(c, 'Next Question →'));
    await submit(c, '443');
    expect(text(c)).toContain('Previous: 0');

    await click(button(c, 'Medium'));
    expect(total(c)).toContain('2 / 3');
  });

  test('a question served again after a rating shows that rating, and a lapse takes all of it away', async () => {
    // The next question is fetched before the rating is given, so it carries the old one.
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 143 }),
      'POST /api/confidence/7': saved,
    });
    const c = await show();
    await submit(c, '443');
    await click(button(c, 'High'));
    await click(button(c, 'Next Question →'));
    await submit(c, '443');
    expect(text(c)).toContain('Previous: 3');

    await click(button(c, 'Next Question →'));
    await submit(c, '80');
    expect(total(c)).toContain('0 / 3');
  });

  test('a question that was not in the loaded list shows the confidence it came with', async () => {
    serve({
      'POST /api/questions/8': () => reply(201, { userAnswerId: 146 }),
      'GET /api/questions/random': () => reply(200, [{ ...ANSWERED_OTHER, last_confidence: 2 }]),
    });
    const c = await show({ questions: [ANSWERED], isRandomMode: true });
    await click(button(c, 'Load More Questions'));
    await submit(c, '22');
    expect(text(c)).toContain('Previous: 2');
  });

  test.each([
    ['Study Everything', true, 'GET /api/questions/random'],
    ['a topic', false, 'GET /api/questions/3'],
  ])('in %s, rating a question outside the loaded list leaves the total and its "/ N" on that list', async (_, isRandomMode, read) => {
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 147 }),
      'POST /api/questions/8': () => reply(201, { userAnswerId: 148 }),
      [read]: () => reply(200, [{ ...ANSWERED_OTHER, last_confidence: 2 }]),
      'POST /api/confidence/8': saved,
    });
    const c = await show({ questions: [ANSWERED], isRandomMode, goalPace: { timePct: 1 } });
    await submit(c, '443');
    await click(button(c, 'Next Question →'));
    await submit(c, '22');
    await click(button(c, 'High'));
    expect(text(c)).toContain('Confidence recorded ✓');
    expect(total(c)).toContain('1 / 3');
    expect(total(c)).toContain("1 / 3Today's Goal");
  });

  test('a wrong answer that saves after the learner has moved on still counts in the total', async () => {
    const pending = deferred();
    serve({
      'POST /api/questions/7': () => pending.promise,
      'GET /api/questions/random': () => reply(200, [ANSWERED_OTHER]),
    });
    const c = await show({ questions: [{ ...ANSWERED, last_confidence: 3 }], isRandomMode: true });
    await submit(c, '80');
    expect(total(c)).toContain('3 / 3');
    await click(button(c, 'Load More Questions'));
    expect(text(c)).toContain('Which port does SSH use by default?');
    pending.resolve({ ok: true, status: 201, json: () => Promise.resolve({ userAnswerId: 144 }) });
    await settle();
    expect(total(c)).toContain('0 / 3');
  });

  test("a wrong answer that saves after the list has changed leaves the new list's total alone", async () => {
    const pending = deferred();
    serve({ 'POST /api/questions/7': () => pending.promise });
    const c = await show({ questions: [HIGH_QUESTION] });
    await submit(c, '80');
    await view.rerender(<QuestionsList {...props({ questions: [HIGH_QUESTION, OTHER_QUESTION] })} />);
    pending.resolve({ ok: true, status: 201, json: () => Promise.resolve({ userAnswerId: 145 }) });
    await settle();
    expect(total(c)).toContain('4 / 6');
  });
});

describe('flagging a question', () => {
  test('a flag the server rejects says so and keeps the text, and the retry can succeed', async () => {
    serve({
      'POST /api/questions/7/flag': [
        () => reply(500, { error: 'Failed to submit flag.' }),
        () => reply(201, { ok: true }),
      ],
    });
    const c = await show();
    await click(button(c, '⚑ Flag an issue'));
    await changeValue(find(c, '.study-flag-textarea'), '  The answer is out of date. ');
    await click(button(find(c, '.study-flag-form'), 'Submit'));

    expect(sent('POST /api/questions/7/flag')[0].body).toEqual({ message: 'The answer is out of date.' });
    expect(sent('POST /api/questions/7/flag')[0].options.headers).toEqual(JSON_BODY);
    expect(alerts(c)).toEqual(['Your report was not sent. Please try again.']);
    expect(find(c, '[role="alert"]').className).toBe('study-save-error');
    expect(text(c)).not.toContain('Flagged');
    expect(find(c, '.study-flag-textarea').value).toBe('  The answer is out of date. ');

    await click(button(find(c, '.study-flag-form'), 'Submit'));
    expect(text(c)).toContain('Flagged — thanks for the report.');
  });

  test('cancelling after a failed flag clears the message', async () => {
    serve({ 'POST /api/questions/7/flag': () => reply(500, {}) });
    const c = await show();
    await click(button(c, '⚑ Flag an issue'));
    await changeValue(find(c, '.study-flag-textarea'), 'Typo in the question.');
    await click(button(find(c, '.study-flag-form'), 'Submit'));
    expect(text(c)).toContain('Your report was not sent.');

    await click(button(find(c, '.study-flag-form'), 'Cancel'));
    await click(button(c, '⚑ Flag an issue'));
    expect(text(c)).not.toContain('Your report was not sent.');
  });

  async function flagFails(c) {
    await click(button(c, '⚑ Flag an issue'));
    await changeValue(find(c, '.study-flag-textarea'), 'Typo in the question.');
    await click(button(find(c, '.study-flag-form'), 'Submit'));
    expect(text(c)).toContain('Your report was not sent.');
  }

  test('a flag that failed is not reported on the next question', async () => {
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 115 }),
      'GET /api/questions/3': () => reply(200, [OTHER_QUESTION]),
      'POST /api/questions/7/flag': () => reply(500, {}),
    });
    const c = await show({ questions: [QUESTION, OTHER_QUESTION] });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    await flagFails(c);

    await click(button(c, 'Next Question →'));
    expect(text(c)).toContain('Which port does SSH use by default?');
    await click(button(c, '⚑ Flag an issue'));
    expect(text(c)).not.toContain('Your report was not sent.');
  });

  test('a flag that failed is not reported on the first question of a new list', async () => {
    serve({ 'POST /api/questions/7/flag': () => reply(500, {}) });
    const c = await show();
    await flagFails(c);

    await view.rerender(<QuestionsList {...props({ questions: [OTHER_QUESTION] })} />);
    await click(button(c, '⚑ Flag an issue'));
    expect(text(c)).not.toContain('Your report was not sent.');
  });

  test('the old flag message goes while the retry sends', async () => {
    const retry = deferred();
    serve({ 'POST /api/questions/7/flag': [() => reply(500, {}), () => retry.promise] });
    const c = await show();
    await flagFails(c);

    await click(button(find(c, '.study-flag-form'), 'Submit'));
    expect(button(find(c, '.study-flag-form'), 'Submitting…')).not.toBeNull();
    expect(text(c)).not.toContain('Your report was not sent.');

    retry.resolve({ ok: true, status: 201, json: () => Promise.resolve({ ok: true }) });
    await settle();
    expect(text(c)).toContain('Flagged — thanks for the report.');
  });
});

describe('fetching YouTube links', () => {
  test('a fetch the server rejects says so, and does not claim no video exists', async () => {
    const noVideo = { ...QUESTION, youtube_link: null };
    serve({
      'GET /api/questions/3': () => reply(200, [noVideo]),
      'POST /api/questions/7': () => reply(201, { userAnswerId: 96 }),
      'POST /api/questions/7/fetch-youtube': () => reply(500, { error: 'Failed to fetch YouTube links' }),
    });
    const c = await show({ questions: [noVideo] });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    await click(button(c, 'Fetch YouTube'));

    expect(window.alert).toHaveBeenCalledWith('YouTube links were not fetched. Please try again.');
    expect(window.alert).not.toHaveBeenCalledWith('No YouTube video found for this question.');
    expect(button(c, 'Fetch YouTube')).not.toBeNull();
  });

  test('a fetch the server accepts with no body says no video was found', async () => {
    const noVideo = { ...QUESTION, youtube_link: null };
    serve({
      'GET /api/questions/3': () => reply(200, [noVideo]),
      'POST /api/questions/7': () => reply(201, { userAnswerId: 106 }),
      'POST /api/questions/7/fetch-youtube': () => reply(200),
    });
    const c = await show({ questions: [noVideo] });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    await click(button(c, 'Fetch YouTube'));

    expect(window.alert).toHaveBeenCalledTimes(1);
    expect(window.alert).toHaveBeenCalledWith('No YouTube video found for this question.');
  });
});

describe('fetching YouTube links: a video is found', () => {
  test('the video goes on the card, with no alert and no button to fetch again', async () => {
    const noVideo = { ...QUESTION, youtube_link: null };
    serve({
      'GET /api/questions/3': () => reply(200, [noVideo]),
      'POST /api/questions/7': () => reply(201, { userAnswerId: 123 }),
      'POST /api/questions/7/fetch-youtube': () => reply(200, {
        youtube_link: 'https://www.youtube.com/watch?v=found', short_youtube_video: 'https://www.youtube.com/watch?v=brief',
      }),
    });
    const c = await show({ questions: [noVideo] });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    expect(find(c, 'iframe[title="YouTube video"]')).toBeNull();
    await click(button(c, 'Fetch YouTube'));

    expect(window.alert).not.toHaveBeenCalled();
    expect(button(c, 'Fetch YouTube')).toBeNull();
    expect(find(c, 'iframe[title="YouTube video"]').src).toContain('/embed/found');
    expect(find(c, 'iframe[title="Short YouTube video"]').src).toContain('/embed/brief');
  });
});

describe('the quality warning', () => {
  // The explanation is missing, so the warning shows once the answer is revealed.
  const INCOMPLETE = { ...QUESTION, explanation: '' };

  async function revealIncomplete(overrides) {
    serve({ 'POST /api/questions/7': () => reply(201, { userAnswerId: 120 }) });
    const c = await show({ questions: [INCOMPLETE], ...overrides });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    return c;
  }

  test('a learner sees the warning and the Flag control, but not Delete or Replace', async () => {
    mockUseRoles.mockReturnValue({ generationPaused: false, isAdmin: false });
    const c = await revealIncomplete({ isAdmin: false });
    const warning = find(c, '.study-quality-warning');

    expect(warning).not.toBeNull();
    expect(warning.textContent).toContain('Missing: explanation');
    expect(button(warning, 'Delete')).toBeNull();
    expect(button(warning, 'Replace')).toBeNull();
    expect(button(c, 'Delete')).toBeNull();
    expect(button(c, '⚑ Flag an issue')).not.toBeNull();
  });

  test('an admin sees Delete and Replace in the warning', async () => {
    mockUseRoles.mockReturnValue({ generationPaused: false, isAdmin: true });
    const c = await revealIncomplete({ isAdmin: true });
    const warning = find(c, '.study-quality-warning');

    expect(button(warning, 'Delete')).not.toBeNull();
    expect(button(warning, 'Replace')).not.toBeNull();
    expect(button(c, '⚑ Flag an issue')).not.toBeNull();
  });

  test('an admin does not see Replace while generation is paused', async () => {
    mockUseRoles.mockReturnValue({ generationPaused: true, isAdmin: true });
    const c = await revealIncomplete({ isAdmin: true });
    const warning = find(c, '.study-quality-warning');

    expect(button(warning, 'Delete')).not.toBeNull();
    expect(button(warning, 'Replace')).toBeNull();
  });
});

describe('replacing a question', () => {
  const INCOMPLETE = { ...QUESTION, explanation: '' };
  const NOT_DELETED = 'Question 7 was not deleted, so no new question was generated. Please try again.';
  const NOT_KNOWN = 'No reply arrived, so question 7 may or may not have been deleted. No new question was generated. Reload the page to check.';

  // An admin answers a question with a missing explanation, so Replace shows, and confirms the delete.
  async function revealForReplace(deleteReply) {
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 131 }),
      'DELETE /api/questions/7': deleteReply,
    });
    mockUseRoles.mockReturnValue({ generationPaused: false, isAdmin: true });
    window.confirm = jest.fn(() => true);
    const onGenerateQuestion = jest.fn();
    const c = await show({ questions: [INCOMPLETE], isAdmin: true, onGenerateQuestion });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    return { c, onGenerateQuestion };
  }

  function replaceButton(c) {
    return button(find(c, '.study-quality-warning'), 'Replace');
  }

  test('a delete the server rejects stops Replace: nothing is generated, the question stays, and the admin is told', async () => {
    const { c, onGenerateQuestion } = await revealForReplace(() => reply(500, { success: false, message: 'Error deleting question' }));
    await click(replaceButton(c));

    expect(window.confirm).toHaveBeenCalledTimes(1);
    expect(count('DELETE /api/questions/7')).toBe(1);
    expect(onGenerateQuestion).not.toHaveBeenCalled();
    expect(window.alert).toHaveBeenCalledTimes(1);
    expect(window.alert).toHaveBeenCalledWith(NOT_DELETED);
    expect(text(c)).toContain('Which port does HTTPS use by default?');
    expect(replaceButton(c)).not.toBeNull();
  });

  test('a delete that gets no response stops Replace: nothing is generated, and the admin is told it may have happened', async () => {
    const { c, onGenerateQuestion } = await revealForReplace(() => networkError());
    await click(replaceButton(c));

    expect(count('DELETE /api/questions/7')).toBe(1);
    expect(onGenerateQuestion).not.toHaveBeenCalled();
    expect(window.alert).toHaveBeenCalledTimes(1);
    expect(window.alert).toHaveBeenCalledWith(NOT_KNOWN);
    expect(text(c)).toContain('Which port does HTTPS use by default?');
    expect(replaceButton(c)).not.toBeNull();
  });

  test('a delete answering 404 generates nothing and says the question is already gone', async () => {
    const { c, onGenerateQuestion } = await revealForReplace(() => reply(404, { success: false, message: 'No question found with the given ID' }));
    await click(replaceButton(c));

    expect(onGenerateQuestion).not.toHaveBeenCalled();
    expect(window.alert).toHaveBeenCalledWith(
      'Question 7 had already been deleted, so no new question was generated. Reload the page to see the current questions.'
    );
  });

  test('Replace is disabled while its delete is in flight, and one click deletes once', async () => {
    const pending = deferred();
    const { c, onGenerateQuestion } = await revealForReplace(() => pending.promise);
    await click(replaceButton(c));

    const working = button(find(c, '.study-quality-warning'), 'Working…');
    expect(working.disabled).toBe(true);
    await click(working);
    expect(count('DELETE /api/questions/7')).toBe(1);

    pending.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
    await settle();
    expect(replaceButton(c).disabled).toBe(false);
    expect(onGenerateQuestion).not.toHaveBeenCalled();
  });

  test('a delete that gets no reply within 15 seconds says it may have happened, and Replace can be used again', async () => {
    const { c, onGenerateQuestion } = await revealForReplace(untilAborted);
    jest.useFakeTimers();
    await clickNow(replaceButton(c));

    await act(async () => { jest.advanceTimersByTime(14999); });
    await flushPromises();
    expect(window.alert).not.toHaveBeenCalled();
    await act(async () => { jest.advanceTimersByTime(1); });
    await flushPromises();

    expect(window.alert).toHaveBeenCalledWith(NOT_KNOWN);
    expect(replaceButton(c).disabled).toBe(false);
    expect(onGenerateQuestion).not.toHaveBeenCalled();
  });

  test('a delete the server confirms asks for a new question', async () => {
    const { c, onGenerateQuestion } = await revealForReplace(() => reply(200, { success: true, message: 'Question deleted successfully' }));
    await click(replaceButton(c));

    expect(count('DELETE /api/questions/7')).toBe(1);
    expect(onGenerateQuestion).toHaveBeenCalledTimes(1);
    expect(window.alert).not.toHaveBeenCalled();
  });

  test('a delete confirmed after the topic changed generates nothing, and says so', async () => {
    const pending = deferred();
    const { c, onGenerateQuestion } = await revealForReplace(() => pending.promise);
    await click(replaceButton(c));
    await view.rerender(<QuestionsList {...props({ isAdmin: true, selectedTopic: '4', questions: [OTHER_QUESTION], onGenerateQuestion })} />);

    pending.resolve(await reply(200, { success: true }));
    await settle();
    expect(onGenerateQuestion).not.toHaveBeenCalled();
    expect(window.alert).toHaveBeenCalledTimes(1);
    expect(window.alert).toHaveBeenCalledWith(
      'Question 7 was deleted. No new question was generated, because you moved to another topic.'
    );
  });

  test('a delete confirmed after Next Question, in the same topic, still asks for a new question', async () => {
    const pending = deferred();
    const { c, onGenerateQuestion } = await revealForReplace(() => pending.promise);
    await click(replaceButton(c));
    await click(button(c, 'Next Question →'));

    pending.resolve(await reply(200, { success: true }));
    await settle();
    expect(onGenerateQuestion).toHaveBeenCalledTimes(1);
    expect(window.alert).not.toHaveBeenCalled();
  });

  test('cancelling the confirmation deletes nothing and generates nothing', async () => {
    const { c, onGenerateQuestion } = await revealForReplace(() => reply(200, { success: true }));
    window.confirm = jest.fn(() => false);
    await click(replaceButton(c));

    expect(count('DELETE /api/questions/7')).toBe(0);
    expect(onGenerateQuestion).not.toHaveBeenCalled();
  });
});

describe('admin validity tools', () => {
  test('a validity check the server rejects is not shown as passed', async () => {
    serve({
      'POST /api/admin/check-validity/7': () => reply(429, { error: 'Too many requests. Please try again in about 9 minutes.' }),
    });
    const c = await show({ isAdmin: true });
    await click(button(c, '⟳ Check Validity'));

    expect(alerts(c)).toEqual(['The validity check did not finish. Too many requests. Please try again in about 9 minutes.']);
    expect(find(c, '[role="alert"]').className).toBe('study-save-error');
    expect(text(c)).not.toContain('Passed');
    expect(text(c)).toContain('Last validated: Never');
  });

  test('an answer update the server rejects is not shown as updated; the retry puts the stored answer on the card', async () => {
    serve({
      'POST /api/admin/check-validity/7': () => reply(200, {
        Answer_validity: 95, Explanation: 'Mostly right.', Correct_answer: 'TCP 443 ', deleted: false,
      }),
      // The server stores the answer trimmed and returns what it stored.
      'PATCH /api/admin/questions/7/answer': [
        () => reply(500, { error: 'Failed to update answer.' }),
        () => reply(200, { ok: true, correct_answer: 'TCP 443' }),
      ],
      'POST /api/questions/7': () => reply(201, { userAnswerId: 124 }),
    });
    const c = await show({ isAdmin: true });
    await click(button(c, '⟳ Check Validity'));
    expect(text(c)).toContain('✓ Passed');

    await click(button(c, 'Apply Answer'));
    expect(text(c)).toContain('The answer was not updated. Please try again.');
    expect(text(c)).not.toContain('Answer updated ✓');
    expect(button(c, 'Apply Answer')).not.toBeNull();

    await click(button(c, 'Apply Answer'));
    expect(text(c)).toContain('Answer updated ✓');
    expect(text(c)).not.toContain('was not updated');
    const updates = sent('PATCH /api/admin/questions/7/answer');
    expect(updates).toHaveLength(2);
    expect(updates[1].body).toEqual({ correct_answer: 'TCP 443 ' });
    expect(updates[1].options.headers).toEqual(JSON_BODY);
    // The rest of the check's result and of the card stay; the card now holds the stored answer.
    expect(text(c)).toContain('Answer validity: 95/100');
    expect(text(c)).toContain('Which port does HTTPS use by default?');
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    expect(find(c, '.study-answer-reveal-text').textContent).toBe('TCP 443');
    expect(sent('POST /api/questions/7')[0].body).toEqual({ answer: '443', correct_answer: 'TCP 443', is_correct: false });
  });

  test('a validity check that gets no reply within 160 seconds says it timed out', async () => {
    serve({ 'POST /api/admin/check-validity/7': (options) => untilAborted(options) });
    const c = await show({ isAdmin: true });

    jest.useFakeTimers();
    await clickNow(button(c, '⟳ Check Validity'));
    await act(async () => { jest.advanceTimersByTime(159999); });
    await flushPromises();
    expect(button(c, 'Checking…')).not.toBeNull();
    expect(alerts(c)).toEqual([]);

    await act(async () => { jest.advanceTimersByTime(1); });
    await flushPromises();
    expect(alerts(c)).toEqual(['The validity check did not finish. The request timed out. Please try again.']);
    expect(button(c, '⟳ Check Validity')).not.toBeNull();
    expect(text(c)).not.toContain('Passed');
  });

  test('a validity check that failed is not reported on the first question of a new list', async () => {
    serve({ 'POST /api/admin/check-validity/7': () => reply(500, {}) });
    const c = await show({ isAdmin: true });
    await click(button(c, '⟳ Check Validity'));
    expect(text(c)).toContain('The validity check did not finish.');

    await view.rerender(<QuestionsList {...props({ isAdmin: true, questions: [OTHER_QUESTION] })} />);
    expect(text(c)).toContain('Which port does SSH use by default?');
    expect(text(c)).not.toContain('The validity check did not finish.');
  });

  test('a validity check that failed is not reported on the next question', async () => {
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 116 }),
      'GET /api/questions/3': () => reply(200, [OTHER_QUESTION]),
      'POST /api/admin/check-validity/7': () => reply(500, {}),
    });
    const c = await show({ isAdmin: true, questions: [QUESTION, OTHER_QUESTION] });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    await click(button(c, '⟳ Check Validity'));
    expect(text(c)).toContain('The validity check did not finish.');

    await click(button(c, 'Next Question →'));
    expect(text(c)).toContain('Which port does SSH use by default?');
    expect(text(c)).not.toContain('The validity check did not finish.');
  });

  test('the old validity message goes while the check runs again', async () => {
    const again = deferred();
    serve({ 'POST /api/admin/check-validity/7': [() => reply(500, {}), () => again.promise] });
    const c = await show({ isAdmin: true });
    await click(button(c, '⟳ Check Validity'));
    expect(text(c)).toContain('The validity check did not finish.');

    await click(button(c, '⟳ Check Validity'));
    expect(button(c, 'Checking…')).not.toBeNull();
    expect(text(c)).not.toContain('The validity check did not finish.');

    again.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ Answer_validity: 95, Explanation: 'Mostly right.', Correct_answer: '443', deleted: false }),
    });
    await settle();
    expect(text(c)).toContain('✓ Passed');
  });
});

describe('the next question does not load', () => {
  const NOT_LOADED = 'The next question could not be loaded. Reload the page to try again.';
  const GENERATE = '+ Generate New Question (~90s)';
  const serverError = () => reply(500, { error: 'Database query error' });
  const FAILURES = [['is answered 500', serverError], ['gets no response', () => networkError()]];

  function expectLoadError(c) {
    expect(text(c)).toContain(NOT_LOADED);
    expect(text(c)).not.toContain('No questions');
    expect(button(c, GENERATE)).toBeNull();
  }

  test.each(FAILURES)('in a topic, a request that %s says so, and does not call the topic empty or offer Generate', async (_, failure) => {
    serve({ 'POST /api/questions/7': () => reply(201, { userAnswerId: 1 }), 'GET /api/questions/3': failure });
    const c = await show();
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    await click(button(c, 'Next Question →'));
    expectLoadError(c);
  });

  test.each(FAILURES)('in Study Everything, a request that %s says so, and does not say there are none', async (_, failure) => {
    serve({ 'GET /api/questions/random': failure });
    const c = await show({ isRandomMode: true, selectedDomain: 'all', selectedTopic: '', questions: [ANSWERED] });
    await click(button(c, 'Load More Questions'));
    expectLoadError(c);
  });

  // Fails to load the next question, with `list` as the questions of the topic.
  async function failNext(list) {
    serve({ 'POST /api/questions/7': () => reply(201, { userAnswerId: 1 }), 'GET /api/questions/3': serverError });
    const c = await show({ questions: list });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    await click(button(c, 'Next Question →'));
    expectLoadError(c);
    return c;
  }

  test('the message goes when a new list arrives', async () => {
    const c = await failNext([QUESTION]);
    await view.rerender(<QuestionsList {...props({ questions: [] })} />);
    expect(text(c)).not.toContain(NOT_LOADED);
    expect(text(c)).toContain('No questions yet for this topic.');
    expect(button(c, GENERATE)).not.toBeNull();
  });

  test('the message goes when the domain changes, before its questions arrive', async () => {
    const list = [QUESTION];
    const c = await failNext(list);
    await view.rerender(<QuestionsList {...props({ questions: list, selectedDomain: '2', selectedTopic: '' })} />);
    expect(text(c)).not.toContain(NOT_LOADED);
  });

  test('a request that fails after another topic is chosen is not reported on that topic', async () => {
    const late = deferred();
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 1 }),
      'GET /api/questions/3': [serverError, serverError, () => late.promise],
    });
    const c = await show();
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    await click(button(c, 'Next Question →'));
    await view.rerender(<QuestionsList {...props({ questions: [], selectedTopic: '4' })} />);

    late.reject(new TypeError('Failed to fetch'));
    await settle();
    expect(text(c)).not.toContain(NOT_LOADED);
    expect(text(c)).toContain('No questions yet for this topic.');
  });

  test('an answer with no questions in it is not a failure: the topic is empty and Generate is offered', async () => {
    serve({ 'POST /api/questions/7': () => reply(201, { userAnswerId: 1 }), 'GET /api/questions/3': () => reply(200, []) });
    const c = await show();
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    await click(button(c, 'Next Question →'));
    expect(text(c)).toContain('No questions yet for this topic.');
    expect(text(c)).not.toContain(NOT_LOADED);
    expect(button(c, GENERATE)).not.toBeNull();
  });

  test('a question fetched ahead with an error status is not used, and Next Question asks again', async () => {
    const THIRD = { ...QUESTION, id: 8, question_text: 'Which port does DNS use by default?' };
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 1 }),
      'GET /api/questions/3': [
        serverError,
        () => reply(500, [OTHER_QUESTION]),
        () => reply(200, [THIRD]),
      ],
    });
    const c = await show();
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    expect(count('GET /api/questions/3')).toBe(2);
    expect(text(c)).not.toContain(NOT_LOADED);

    await click(button(c, 'Next Question →'));
    expect(text(c)).toContain('Which port does DNS use by default?');
    expect(count('GET /api/questions/3')).toBe(3);
  });
});

describe('a result that arrives after the card has changed', () => {
  const OLD = { ...QUESTION, youtube_link: null };
  const NEW = { ...OTHER_QUESTION, youtube_link: null };
  const CHECKED = { Answer_validity: 95, Explanation: 'Mostly right.', Correct_answer: 'TCP 443', deleted: false };

  async function sendFlag(c) {
    await click(button(c, '⚑ Flag an issue'));
    await changeValue(find(c, '.study-flag-textarea'), 'Typo in the question.');
    await click(button(find(c, '.study-flag-form'), 'Submit'));
  }
  // Each request: where it goes for a question, how it is started, and a success.
  const FLAG = [(id) => `POST /api/questions/${id}/flag`, sendFlag, { ok: true }];
  const VALIDITY = [(id) => `POST /api/admin/check-validity/${id}`, (c) => click(button(c, '⟳ Check Validity')), CHECKED];
  const APPLY = [(id) => `PATCH /api/admin/questions/${id}/answer`, async (c) => {
    await click(button(c, '⟳ Check Validity'));
    await click(button(c, 'Apply Answer'));
  }, { ok: true, correct_answer: 'TCP 443' }];
  const YOUTUBE = [(id) => `POST /api/questions/${id}/fetch-youtube`, (c) => click(button(c, 'Fetch YouTube')),
    { youtube_link: null, short_youtube_video: null }];
  const REQUESTS = [['flag', ...FLAG], ['validity check', ...VALIDITY], ['Apply Answer', ...APPLY], ['YouTube fetch', ...YOUTUBE]];

  const ENDINGS = [
    ['succeeds', (pending, body) => pending.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })],
    ['is answered 500', (pending) => pending.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) })],
    ['gets no response', (pending) => pending.reject(new TypeError('Failed to fetch'))],
  ];
  const WAYS_ON = [
    ['Next Question', (c) => click(button(c, 'Next Question →'))],
    ['a change of topic', async () => {
      await view.rerender(<QuestionsList {...props({ isAdmin: true, selectedTopic: '4', questions: [] })} />);
      await view.rerender(<QuestionsList {...props({ isAdmin: true, selectedTopic: '4', questions: [NEW] })} />);
    }],
  ];

  async function answerCard(c, option) {
    await chooseAnswer(c, option);
    await click(button(c, 'Submit Answer'));
  }

  // Starts the request on question 7, moves on to question 8 and answers it, so that every
  // control of the new card shows.
  async function startAndMoveOn([, keyFor, start], moveOn, more = {}) {
    const pending = deferred();
    serve({
      'POST /api/admin/check-validity/7': () => reply(200, CHECKED),
      'POST /api/questions/7': () => reply(201, { userAnswerId: 1 }),
      'POST /api/questions/8': () => reply(201, { userAnswerId: 2 }),
      'GET /api/questions/3': () => reply(200, [NEW]),
      'GET /api/questions/4': () => reply(200, [NEW]),
      [keyFor(7)]: () => pending.promise,
      ...more,
    });
    const c = await show({ isAdmin: true, questions: [OLD] });
    await answerCard(c, '443');
    await start(c);
    await moveOn(c);
    await answerCard(c, '22');
    expect(text(c)).toContain('Which port does SSH use by default?');
    return { c, pending };
  }

  const LATE = REQUESTS.flatMap((request) => WAYS_ON.flatMap(([way, moveOn]) => ENDINGS.map(([ending, end]) =>
    [request[0], ending, way, request, moveOn, end])));

  test.each(LATE)('a %s that %s after %s leaves the new card as it was', async (_name, _ending, _way, request, moveOn, end) => {
    const { c, pending } = await startAndMoveOn(request, moveOn);
    // Nothing of the old request's progress has come along.
    expect(button(c, 'Fetch YouTube').disabled).toBe(false);
    expect(button(c, '⟳ Check Validity').disabled).toBe(false);
    await click(button(c, '⚑ Flag an issue'));
    await changeValue(find(c, '.study-flag-textarea'), 'About question 8.');
    expect(button(find(c, '.study-flag-form'), 'Submit').disabled).toBe(false);
    const before = c.innerHTML;

    end(pending, request[3]);
    await settle();
    expect(c.innerHTML).toBe(before);
    expect(find(c, '.study-flag-textarea').value).toBe('About question 8.');
    expect(window.alert).not.toHaveBeenCalled();
  });

  test.each([
    ['flag', ['flag', ...FLAG], 'Submitting…'],
    ['validity check', ['validity check', ...VALIDITY], 'Checking…'],
    ['YouTube fetch', ['YouTube fetch', ...YOUTUBE], 'Fetching…'],
  ])('a late %s leaves the same request for the new question in progress', async (_, request, busy) => {
    const { c, pending } = await startAndMoveOn(request, WAYS_ON[0][1], { [request[1](8)]: () => deferred().promise });
    await request[2](c);
    expect(button(c, busy).disabled).toBe(true);

    ENDINGS[0][1](pending, request[3]);
    await settle();
    expect(button(c, busy).disabled).toBe(true);
  });

  // The same question loaded again is a new card, but what the server stored about it is true of it.
  test.each([
    ['Apply Answer', ['Apply Answer', ...APPLY], async (c) => {
      await answerCard(c, '443');
      expect(find(c, '.study-answer-reveal-text').textContent).toBe('TCP 443');
    }],
    ['validity check', ['validity check', ...VALIDITY], async (c) => {
      expect(text(c)).not.toContain('Last validated: Never');
    }],
    ['YouTube fetch', ['YouTube fetch', YOUTUBE[0], YOUTUBE[1], { youtube_link: 'https://www.youtube.com/watch?v=found', short_youtube_video: null }], async (c) => {
      await answerCard(c, '443');
      expect(find(c, 'iframe[title="YouTube video"]').src).toContain('/embed/found');
    }],
  ])('a late %s is stored on the same question loaded again, with no panel or alert', async (_, [, keyFor, start, body], check) => {
    const pending = deferred();
    serve({
      'POST /api/admin/check-validity/7': () => reply(200, CHECKED),
      'POST /api/questions/7': () => reply(201, { userAnswerId: 1 }),
      [keyFor(7)]: () => pending.promise,
    });
    const c = await show({ isAdmin: true, questions: [OLD] });
    await answerCard(c, '443');
    await start(c);
    await view.rerender(<QuestionsList {...props({ isAdmin: true, questions: [{ ...OLD }] })} />);

    pending.resolve(await reply(200, body));
    await settle();
    expect(find(c, '.study-validity-result')).toBeNull();
    expect(window.alert).not.toHaveBeenCalled();
    await check(c);
  });
});

describe('a write that gets no response', () => {
  test('a flag says so and keeps the text', async () => {
    serve({ 'POST /api/questions/7/flag': () => networkError() });
    const c = await show();
    await click(button(c, '⚑ Flag an issue'));
    await changeValue(find(c, '.study-flag-textarea'), 'Typo in the question.');
    await click(button(find(c, '.study-flag-form'), 'Submit'));
    expect(alerts(c)).toEqual(['Your report was not sent. Please try again.']);
    expect(text(c)).not.toContain('Flagged');
    expect(find(c, '.study-flag-textarea').value).toBe('Typo in the question.');
  });

  test('an answer update is not shown as updated', async () => {
    serve({
      'POST /api/admin/check-validity/7': () => reply(200, {
        Answer_validity: 95, Explanation: 'Mostly right.', Correct_answer: 'TCP 443', deleted: false,
      }),
      'PATCH /api/admin/questions/7/answer': () => networkError(),
    });
    const c = await show({ isAdmin: true });
    await click(button(c, '⟳ Check Validity'));
    await click(button(c, 'Apply Answer'));
    expect(alerts(c)).toEqual(['The answer was not updated. Please try again.']);
    expect(text(c)).not.toContain('Answer updated ✓');
  });

  test('a YouTube fetch says so, and does not claim no video exists', async () => {
    const noVideo = { ...QUESTION, youtube_link: null };
    serve({
      'POST /api/questions/7': () => reply(201, { userAnswerId: 1 }),
      'POST /api/questions/7/fetch-youtube': () => networkError(),
    });
    const c = await show({ questions: [noVideo] });
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));
    await click(button(c, 'Fetch YouTube'));
    expect(window.alert.mock.calls).toEqual([['YouTube links were not fetched. Please try again.']]);
  });
});
