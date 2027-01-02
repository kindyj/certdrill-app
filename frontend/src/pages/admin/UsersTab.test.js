import React from 'react';
import UsersTab from './UsersTab';
import {
  render, settle, click, button, find, text, alerts, reply, deferred, networkError,
} from '../../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));

const USERS = [
  { id: 4, display_name: 'Pat Example', azure_oid: '00000000-0000-0000-0000-000000000004', created_at: '2026-11-01T00:00:00Z', roles: [] },
];

let unexpected;
let calls;

function serve(writes = {}, users = USERS) {
  const queues = Object.fromEntries(Object.entries(writes).map(([k, v]) => [k, [...v]]));
  mockAuthFetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${url.replace(/^.*?(\/api\/)/, '$1')}`;
    calls.push(key);
    if (queues[key]?.length) return queues[key].shift()();
    if (key === 'GET /api/admin/users') return reply(200, users);
    unexpected.push(key);
    return networkError();
  });
}

let view;

beforeEach(() => {
  unexpected = [];
  calls = [];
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
  expect(alerts(c)).toEqual([]);
  await click(button(c, 'beta tester'));

  expect(alerts(c)).toEqual(['The role change was not saved. Please try again.']);
  expect(find(c, '[role="alert"]').className).toBe('costs-error');
  expect(roleIsOn(button(c, 'beta tester'))).toBe(false);

  await click(button(c, 'beta tester'));
  expect(roleIsOn(button(c, 'beta tester'))).toBe(true);
  expect(text(c)).not.toContain('was not saved');
});

const TWO_USERS = [
  { id: 4, display_name: 'Pat Example', azure_oid: '00000000-0000-0000-0000-000000000004', created_at: '2026-11-01T00:00:00Z', roles: ['admin', 'beta_tester'] },
  { id: 5, display_name: 'Sam Example', azure_oid: '00000000-0000-0000-0000-000000000005', created_at: '2026-11-02T00:00:00Z', roles: ['admin'] },
];

function rowFor(container, name) {
  return [...container.querySelectorAll('tbody tr')].find((row) => row.textContent.includes(name));
}

// What the page now holds for a role is told by what its button asks for: a role that is
// on asks to be removed, one that is off asks to be granted. (jsdom keeps the accent border
// once set, so the border cannot show a role going off.) The probing requests are rejected,
// so they change nothing.
const REJECT = () => reply(500, {});

async function requestsFromClicking(container, buttons) {
  const before = calls.length;
  for (const [name, role] of buttons) {
    await click(button(rowFor(container, name), role));
  }
  return calls.slice(before);
}

test('removing a role takes only that role from only that user', async () => {
  serve({
    'DELETE /api/admin/users/4/roles/admin': [() => reply(200, { userId: 4, role: 'admin' })],
    'POST /api/admin/users/4/roles/admin': [REJECT],
    'DELETE /api/admin/users/4/roles/beta_tester': [REJECT],
    'DELETE /api/admin/users/5/roles/admin': [REJECT],
    'POST /api/admin/users/5/roles/beta_tester': [REJECT],
  }, TWO_USERS);
  view = await render(<UsersTab />);
  const c = view.container;
  await click(button(rowFor(c, 'Pat Example'), 'admin'));

  expect(alerts(c)).toEqual([]);
  expect(await requestsFromClicking(c, [
    ['Pat Example', 'admin'], ['Pat Example', 'beta tester'], ['Sam Example', 'admin'], ['Sam Example', 'beta tester'],
  ])).toEqual([
    'POST /api/admin/users/4/roles/admin',
    'DELETE /api/admin/users/4/roles/beta_tester',
    'DELETE /api/admin/users/5/roles/admin',
    'POST /api/admin/users/5/roles/beta_tester',
  ]);
});

test('granting a role adds it to the roles that user already has, and to no one else', async () => {
  serve({
    'POST /api/admin/users/5/roles/beta_tester': [() => reply(201, { userId: 5, role: 'beta_tester' })],
    'DELETE /api/admin/users/5/roles/beta_tester': [REJECT],
    'DELETE /api/admin/users/5/roles/admin': [REJECT],
    'POST /api/admin/users/4/roles/beta_tester': [REJECT],
    'POST /api/admin/users/4/roles/admin': [REJECT],
  }, [{ ...TWO_USERS[0], roles: [] }, TWO_USERS[1]]);
  view = await render(<UsersTab />);
  const c = view.container;
  await click(button(rowFor(c, 'Sam Example'), 'beta tester'));

  expect(roleIsOn(button(rowFor(c, 'Sam Example'), 'beta tester'))).toBe(true);
  expect(await requestsFromClicking(c, [
    ['Sam Example', 'beta tester'], ['Sam Example', 'admin'], ['Pat Example', 'beta tester'], ['Pat Example', 'admin'],
  ])).toEqual([
    'DELETE /api/admin/users/5/roles/beta_tester',
    'DELETE /api/admin/users/5/roles/admin',
    'POST /api/admin/users/4/roles/beta_tester',
    'POST /api/admin/users/4/roles/admin',
  ]);
});

test('one role change finishing leaves another still in progress', async () => {
  const slow = deferred();
  serve({
    'DELETE /api/admin/users/4/roles/admin': [() => slow.promise],
    'DELETE /api/admin/users/4/roles/beta_tester': [() => reply(500, {})],
  }, TWO_USERS);
  view = await render(<UsersTab />);
  const c = view.container;
  const pat = () => rowFor(c, 'Pat Example');
  await click(button(pat(), 'admin'));
  await click(button(pat(), 'beta tester'));

  expect(alerts(c)).toEqual(['The role change was not saved. Please try again.']);
  expect(button(pat(), 'beta tester').disabled).toBe(false);
  expect(button(pat(), 'admin').disabled).toBe(true);

  slow.resolve({ ok: true, status: 200, json: () => Promise.resolve({ userId: 4, role: 'admin' }) });
  await settle();
  expect(button(pat(), 'admin').disabled).toBe(false);
});

test('users the server fails to send show the load error', async () => {
  serve({ 'GET /api/admin/users': [() => reply(500, { error: 'Failed to fetch users.' })] });
  view = await render(<UsersTab />);

  expect(text(view.container)).toBe('Failed to load users.');
  expect(find(view.container, '.costs-error')).not.toBeNull();
});

test('a role change that gets no response is not shown as made and says so', async () => {
  serve({ 'POST /api/admin/users/4/roles/beta_tester': [() => networkError()] });
  view = await render(<UsersTab />);
  const c = view.container;
  await click(button(c, 'beta tester'));
  expect(alerts(c)).toEqual(['The role change was not saved. Please try again.']);
  expect(roleIsOn(button(c, 'beta tester'))).toBe(false);
});
