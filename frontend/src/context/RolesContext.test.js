import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { RolesProvider, useRoles } from './RolesContext';

// RolesProvider is the only place the browser's time zone is saved on the user, and
// the Profile page counts days in the saved zone. Signed in, with GET /api/me
// answering `mockMe` and the browser reporting `browserZone`, which requests go out?
// The last tests read what the provider hands to the rest of the app.

const mockCalls = [];
let mockMe;
let mockMeStatus;
jest.mock('@azure/msal-react', () => ({ useIsAuthenticated: () => true }));
jest.mock('../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({
    authFetch: (url, options = {}) => {
      mockCalls.push({ url, options });
      if (url.endsWith('/api/me')) {
        return Promise.resolve({ ok: mockMeStatus === 200, status: mockMeStatus, json: () => Promise.resolve(mockMe) });
      }
      return Promise.resolve({ status: 200, json: () => Promise.resolve({}) });
    },
  }),
}));

let browserZone;
beforeEach(() => {
  mockCalls.length = 0;
  mockMeStatus = 200;
  jest.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => ({
    resolvedOptions: () => ({ timeZone: browserZone }),
  }));
});
afterEach(() => jest.restoreAllMocks());

let given;
function Consumer() {
  given = useRoles();
  return null;
}

// Mounts the provider, lets GET /api/me and anything it starts settle, and returns
// the time zone saves that were sent. `given` is then what the provider gave its consumers.
async function timeZoneSaves() {
  window.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement('div'));
  // This is react-dom's root.render, which does need act; the rule takes any render
  // call for Testing Library's, which this project does not use.
  // eslint-disable-next-line testing-library/no-unnecessary-act
  await act(async () => { root.render(<RolesProvider><Consumer /></RolesProvider>); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  act(() => root.unmount());
  return mockCalls.filter((call) => call.url.endsWith('/api/me/time-zone'));
}

test('saves the browser zone when none is saved', async () => {
  mockMe = { roles: [], generationPaused: false, timeZone: null };
  browserZone = 'America/Chicago';
  const saves = await timeZoneSaves();
  expect(saves).toHaveLength(1);
  expect(saves[0].options.method).toBe('PUT');
  expect(saves[0].options.headers['Content-Type']).toBe('application/json');
  expect(JSON.parse(saves[0].options.body)).toEqual({ timeZone: 'America/Chicago' });
});

test('saves the browser zone when it differs from the saved one', async () => {
  mockMe = { roles: [], generationPaused: false, timeZone: 'Europe/Paris' };
  browserZone = 'America/Chicago';
  const saves = await timeZoneSaves();
  expect(saves).toHaveLength(1);
  expect(JSON.parse(saves[0].options.body)).toEqual({ timeZone: 'America/Chicago' });
});

test('sends nothing when the browser zone is the saved one', async () => {
  mockMe = { roles: [], generationPaused: false, timeZone: 'America/Chicago' };
  browserZone = 'America/Chicago';
  expect(await timeZoneSaves()).toHaveLength(0);
});

test('sends nothing when the response has no timeZone field', async () => {
  mockMe = { roles: [], generationPaused: false };
  browserZone = 'America/Chicago';
  expect(await timeZoneSaves()).toHaveLength(0);
});

test('sends nothing when the browser reports no zone', async () => {
  mockMe = { roles: [], generationPaused: false, timeZone: null };
  browserZone = undefined;
  expect(await timeZoneSaves()).toHaveLength(0);
});

const ADMIN_ME = {
  roles: ['admin', 'beta_tester'],
  generationPaused: true,
  timeZone: null,
  plan: 'subscribed',
  paywall: { enabled: true, limit: 5, served: 2, unlimited: true },
};

test('a successful read hands on the roles, the pause, the plan and the paywall', async () => {
  mockMe = ADMIN_ME;
  browserZone = 'America/Chicago';
  expect(await timeZoneSaves()).toHaveLength(1);
  expect(given).toMatchObject({
    roles: ['admin', 'beta_tester'],
    isAdmin: true,
    isBetaTester: true,
    generationPaused: true,
    plan: 'subscribed',
    paywall: { enabled: true, limit: 5, served: 2, unlimited: true },
    paywallReady: true,
    loading: false,
  });
});

test.each([
  ['the error body the server sends', { error: 'Failed to fetch roles.' }],
  ['a body with the fields of a good answer', ADMIN_ME],
])('a read answered 500 with %s grants no role, uses nothing from it and ends the loading state', async (_, body) => {
  mockMe = body;
  mockMeStatus = 500;
  browserZone = 'America/Chicago';
  expect(await timeZoneSaves()).toHaveLength(0);
  // Study's Replace button needs isAdmin, so it is not offered while the pause is unknown.
  expect(given).toMatchObject({
    roles: [],
    isAdmin: false,
    isBetaTester: false,
    generationPaused: false,
    plan: null,
    paywall: null,
    paywallReady: true,
    loading: false,
  });
});
