import React, { useEffect } from 'react';
import QuestionsList from './QuestionsList';
import { render, text, networkError } from '../../testing/dom.testutil';

// A typed answer's score that arrives in the instant between a change of topic emptying the
// card and the page being drawn again without it.

jest.mock('../../hooks/useAuthFetch', () => ({ useAuthFetch: () => ({ authFetch: mockAuthFetch }) }));
const mockAuthFetch = jest.fn();
jest.mock('../../context/RolesContext', () => ({ useRoles: () => ({ generationPaused: false }) }));
jest.mock('react-router', () => ({ Link: () => null }));
// Keeps the last onDone the card gave its form, so the test decides when the score arrives.
let mockOnDone;
jest.mock('./FreeTextAnswerForm', () => ({ onDone }) => { mockOnDone = onDone; return null; });

const QUESTIONS = [{
  id: 7,
  topic_id: 3,
  question_text: 'Which port does HTTPS use by default?',
  correct_answer: '443',
  options: ['443', '80'],
  incorrect_explanations: [],
  key_terms: [],
  last_confidence: 0,
  last_answered_at: '1970-01-01T00:00:00Z',
}];

// An effect here runs straight after the list's own effects for the same change, before React
// draws what they set.
function Page({ topic, questions, afterTopicChange }) {
  useEffect(() => { afterTopicChange?.(); }, [topic]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <QuestionsList
      questions={questions}
      selectedTopic={topic}
      selectedDomain="1"
      isRandomMode={false}
      onGenerateQuestion={() => {}}
    />
  );
}

test('a matching score that arrives as the topic changes leaves the card empty', async () => {
  mockAuthFetch.mockImplementation(() => networkError());
  const view = await render(<Page topic="3" questions={[]} />);
  await view.rerender(<Page topic="3" questions={QUESTIONS} />);
  expect(text(view.container)).toContain('Which port does HTTPS use by default?');

  const score = jest.fn(() => mockOnDone(0.95));
  await view.rerender(<Page topic="4" questions={QUESTIONS} afterTopicChange={score} />);
  expect(score).toHaveBeenCalledTimes(1);
  expect(text(view.container)).toContain('No questions yet for this topic.');
  view.unmount();
});
