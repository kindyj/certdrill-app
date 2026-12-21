// Helpers for tests that render a component and drive it, without a browser.
// React's own act() and createRoot are enough; no testing library is installed.
import { act } from 'react';
import { createRoot } from 'react-dom/client';

// Tells React that updates are wrapped in act(). Tests run in jsdom, whose global object is window.
window.IS_REACT_ACT_ENVIRONMENT = true;

// Lets every pending promise and the state updates they cause finish.
export async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

export async function render(element) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  await settle();
  return {
    container,
    rerender: async (next) => {
      await act(async () => {
        root.render(next);
      });
      await settle();
    },
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

export async function click(element) {
  if (!element) throw new Error('click: no element');
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await settle();
}

export async function submit(form) {
  if (!form) throw new Error('submit: no form');
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await settle();
}

// Sets an input's or select's value the way typing or choosing does, so React's onChange runs.
export async function changeValue(element, value) {
  if (!element) throw new Error('changeValue: no element');
  const proto = Object.getPrototypeOf(element);
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  await act(async () => {
    element.dispatchEvent(new Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
  await settle();
}

export function button(container, text) {
  return [...container.querySelectorAll('button')].find((b) => b.textContent.trim() === text) || null;
}

export function find(container, selector) {
  return container.querySelector(selector);
}

// The select that offers an option with this value.
export function selectHolding(container, value) {
  return [...container.querySelectorAll('select')].find((s) => s.querySelector(`option[value="${value}"]`)) || null;
}

// The text of every message the page announces as an alert, in page order.
export function alerts(container) {
  return [...container.querySelectorAll('[role="alert"]')].map((el) => el.textContent);
}

export function text(container) {
  return container.textContent;
}

// A stand-in for the Response authFetch resolves to. Pass no body for one that is not JSON.
export function reply(status, body) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => (body === undefined ? Promise.reject(new SyntaxError('Unexpected token')) : Promise.resolve(body)),
  });
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function networkError() {
  return Promise.reject(new TypeError('Failed to fetch'));
}

export function timeoutError() {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return Promise.reject(err);
}
