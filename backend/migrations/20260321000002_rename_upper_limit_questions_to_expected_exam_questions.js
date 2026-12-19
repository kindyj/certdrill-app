export const shorthands = undefined;

export const up = (pgm) => {
  pgm.renameColumn('topics', 'upper_limit_questions', 'expected_exam_questions');
};

export const down = (pgm) => {
  pgm.renameColumn('topics', 'expected_exam_questions', 'upper_limit_questions');
};
