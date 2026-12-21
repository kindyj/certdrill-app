import React from 'react';
import UsersTab from './UsersTab';
import {
  render, click, button, text, reply, networkError,
} from '../../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));

const USERS = [
  { id: 4, display_name: 'Pat Example', azure_oid: '00000000-0000-0000-0000-000000000004', created_at: '2026-11-01T00:00:00Z', roles: [] },
];

let unexpected;

function serve(writes = {}) {
  const queues = Object.fromEntries(Object.entries(writes).map(([k, v]) => [k, [...v]]));
  mockAuthFetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${url.replace(/^.*?(\/api\/)/, '$1')}`;
    if (queues[key]) return queues[key].shift()();
    if (key === 'GET /api/admin/users') return reply(200, USERS);
    unexpected.push(key);
    return networkError();
  });
}

let view;

beforeEach(() => {
  unexpected = [];
  mockAuthFetch.mockReset();
});

afterEach(() => {
  view.unmount();
  expect(unexpected).toEqual([]);
});

// A role that is on has the accent border (jsdom keeps it; it drops the var() colours).
function roleIsOn(roleButton) {
  return roleButton.style.borderColor === 'rgba(249,115,22,0.55)';
}

test('a role change the server rejects is not shown as made and says so; the retry can succeed', async () => {
  serve({
    'POST /api/admin/users/4/roles/beta_tester': [
      () => reply(500, { error: 'Failed to grant role.' }),
      () => reply(201, { userId: 4, role: 'beta_tester' }),
    ],
  });
  view = await render(<UsersTab />);
  const c = view.container;
  await click(button(c, 'beta tester'));

  expect(text(c)).toContain('The role change was not saved. Please try again.');
  expect(roleIsOn(button(c, 'beta tester'))).toBe(false);

  await click(button(c, 'beta tester'));
  expect(roleIsOn(button(c, 'beta tester'))).toBe(true);
  expect(text(c)).not.toContain('was not saved');
});
