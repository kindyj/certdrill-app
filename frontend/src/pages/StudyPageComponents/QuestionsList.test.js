import React from 'react';
import QuestionsList from './QuestionsList';
import {
  render, settle, click, changeValue, button, find, text, reply, deferred, networkError,
} from '../../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));
jest.mock('../../context/RolesContext', () => ({
  useRoles: () => ({ generationPaused: false, isAdmin: false }),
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
  'GET /api/video-ratings/7': () => reply(200, { short: { score: 0, userVote: null }, top: { score: 0, userVote: null } }),
  'GET /api/comments/7': () => reply(200, { comments: [], viewer_user_id: 1 }),
  'GET /api/resource-completions/7': () => reply(200, { completions: [] }),
};

let unexpected;
let calls;

// Answers each request from `writes` (or the reads above). A write handler may be a list,
// used one reply per call, so a test can fail a request and then let the retry succeed.
function serve(writes = {}) {
  const queues = Object.fromEntries(Object.entries(writes).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]));
  mockAuthFetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${url.replace(/^.*?(\/api\/)/, '$1')}`;
    calls.push({ key, body: options.body ? JSON.parse(options.body) : undefined });
    const handler = queues[key];
    if (Array.isArray(handler)) {
      if (handler.length === 0) throw new Error(`no reply left for ${key}`);
      return handler.shift()();
    }
    if (handler) return handler();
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

beforeEach(() => {
  unexpected = [];
  calls = [];
  mockAuthFetch.mockReset();
  window.alert = jest.fn();
});

afterEach(() => {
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
    await click(button(c, 'Submit Answer'));

    expect(text(c)).toContain('Your answer was not saved. Please try again.');
    expect(text(c)).not.toContain('Database query error');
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

  test('while the answer is saving, the button says so and the options are locked', async () => {
    const pending = deferred();
    serve({ 'POST /api/questions/7': () => pending.promise });
    const c = await show();
    await chooseAnswer(c, '443');
    await click(button(c, 'Submit Answer'));

    expect(button(c, 'Saving…').disabled).toBe(true);
    for (const option of QUESTION.options) {
      expect(find(c, `input[type="radio"][value="${option}"]`).disabled).toBe(true);
    }

    pending.resolve({ ok: true, status: 201, json: () => Promise.resolve({ userAnswerId: 92 }) });
    await settle();
    expect(isRevealed(c)).toBe(true);
  });

  test('a save that finishes after another question is shown does not reveal that question', async () => {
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

    expect(text(c)).toContain('Your confidence rating was not saved. Please try again.');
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
    expect(text(c)).not.toContain('Confidence recorded');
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
    await changeValue(find(c, '.study-flag-textarea'), 'The answer is out of date.');
    await click(button(find(c, '.study-flag-form'), 'Submit'));

    expect(text(c)).toContain('Your report was not sent. Please try again.');
    expect(text(c)).not.toContain('Flagged');
    expect(find(c, '.study-flag-textarea').value).toBe('The answer is out of date.');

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
});

describe('admin validity tools', () => {
  test('a validity check the server rejects is not shown as passed', async () => {
    serve({
      'POST /api/admin/check-validity/7': () => reply(429, { error: 'Too many requests. Please try again in about 9 minutes.' }),
    });
    const c = await show({ isAdmin: true });
    await click(button(c, '⟳ Check Validity'));

    expect(text(c)).toContain('The validity check did not finish. Too many requests. Please try again in about 9 minutes.');
    expect(text(c)).not.toContain('Passed');
    expect(text(c)).toContain('Last validated: Never');
  });

  test('an answer update the server rejects is not shown as updated', async () => {
    serve({
      'POST /api/admin/check-validity/7': () => reply(200, {
        Answer_validity: 95, Explanation: 'Mostly right.', Correct_answer: 'TCP 443', deleted: false,
      }),
      'PATCH /api/admin/questions/7/answer': [
        () => reply(500, { error: 'Failed to update answer.' }),
        () => reply(200, { ok: true, correct_answer: 'TCP 443' }),
      ],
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
  });
});
