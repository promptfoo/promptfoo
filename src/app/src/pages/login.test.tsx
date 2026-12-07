import { useUserStore } from '@app/stores/userStore';
import { mockBrowserProperty } from '@app/tests/browserMocks';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import LoginPage from './login';

const email = 'reader@example.com';
const login = vi.fn<(request: Request) => Promise<Response>>();
const accepted = () => Response.json({ user: { email } });
let router: ReturnType<typeof createMemoryRouter>;

beforeEach(() => {
  useUserStore.setState(useUserStore.getInitialState());
  login.mockReset().mockImplementation(async () => accepted());
  mockBrowserProperty(
    globalThis,
    'fetch',
    async (input: RequestInfo | URL, options?: RequestInit) => {
      const request = new Request(
        input instanceof Request ? input : new URL(input, window.location.href),
        options,
      );
      const url = new URL(request.url);
      if (url.pathname === '/api/user/email' && request.method === 'GET') {
        return Response.json({ email: null });
      }
      if (url.pathname === '/api/user/login' && request.method === 'POST') {
        return login(request);
      }
      throw new Error('Unexpected request: ' + request.url);
    },
  );
});

afterEach(() => {
  router.dispose();
});

function open(search = '') {
  router = createMemoryRouter(
    [
      { path: '/login', element: <LoginPage /> },
      { path: '*', element: <h1>Destination</h1> },
    ],
    { initialEntries: ['/login' + search] },
  );
  render(<RouterProvider router={router} />);
  return userEvent.setup();
}

const submit = () => screen.getByRole('button', { name: /sign in/i });
async function expectDestination(url: string) {
  await screen.findByRole('heading', { name: 'Destination' });
  const { pathname, search, hash } = router.state.location;
  expect(pathname + search + hash).toBe(url);
  expect(useUserStore.getState().email).toBe(email);
}

it('submits the trimmed key to the chosen host and follows the latest redirect when the request finishes', async () => {
  let complete!: (response: Response) => void;
  login.mockReturnValue(
    new Promise<Response>((resolve) => {
      complete = resolve;
    }),
  );
  const user = open('?redirect=/old');
  expect(screen.getByRole('progressbar')).toBeInTheDocument();
  const key = await screen.findByLabelText('API Key');
  const host = screen.getByLabelText('API Host');
  await user.type(key, '  private-key  ');
  const toggle = screen.getByRole('button', { name: /toggle api key visibility/i });
  expect(key).toHaveAttribute('type', 'password');
  await user.click(toggle);
  expect(key).toHaveAttribute('type', 'text');
  await user.click(toggle);
  expect(key).toHaveAttribute('type', 'password');
  await user.clear(host);
  await user.type(host, 'https://tenant.example');
  const signIn = submit();
  try {
    await user.click(signIn);
    expect(login).toHaveBeenCalledOnce();
    const [request] = login.mock.calls[0];
    expect(request.headers.get('content-type')).toBe('application/json');
    expect(await request.json()).toEqual({
      apiKey: 'private-key',
      apiHost: 'https://tenant.example',
    });
    expect(signIn).toBeDisabled();
    expect(key).toBeDisabled();
    expect(host).toBeDisabled();
    expect(useUserStore.getState().email).toBeNull();
    await act(() => router.navigate('/login?redirect=%2Fupdated%3Fq%3Dx%26view%3Dtable'));
  } finally {
    await act(async () => {
      complete(accepted());
    });
  }
  await expectDestination('/updated?q=x&view=table');
});

it('allows retrying after local validation, server and network failures', async () => {
  login
    .mockResolvedValueOnce(Response.json({ error: 'Token expired' }, { status: 401 }))
    .mockResolvedValueOnce(new Response('<html>', { status: 503 }))
    .mockRejectedValueOnce(new Error('offline'));
  const user = open();
  const key = await screen.findByLabelText('API Key');
  await user.type(key, '  ');
  await user.click(submit());
  await screen.findByText(/please enter your api key/i);
  expect(login).not.toHaveBeenCalled();

  for (const message of [/token expired/i, /authentication failed/i, /network error/i]) {
    await user.clear(key);
    await user.type(key, 'old-key');
    await user.click(submit());
    expect(await screen.findByText(message)).toBeVisible();
    expect(router.state.location.pathname).toBe('/login');
    expect(useUserStore.getState().email).toBeNull();
    expect(submit()).toBeEnabled();
  }
  await user.clear(key);
  await user.type(key, 'fresh-key');
  await user.click(submit());
  await expectDestination('/');
  expect(await login.mock.calls[3][0].json()).toEqual({
    apiKey: 'fresh-key',
    apiHost: 'https://www.promptfoo.app',
  });
});

it.each([
  ['', '/'],
  ['relative', '/'],
  ['javascript:alert("XSS")', '/'],
  ['/reports%', '/'],
  ['/future-route?a=1&b=2', '/future-route?a=1&b=2'],
])('resolves redirect %s after restoring the signed-in visitor', async (redirect, destination) => {
  mockBrowserProperty(globalThis, 'fetch', async () => Response.json({ email }));
  open('?redirect=' + redirect);
  expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument();
  await expectDestination(destination);
});
