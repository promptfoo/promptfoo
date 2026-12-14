import { getCallApiMock, mockCallApiRoutes, resetCallApiMock } from '@app/tests/apiMocks';
import { screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { renderTarget, savedConfig } from '../testutils';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));

const api = getCallApiMock();
const url = 'https://example.test/chat';
const parser = 'data.headers["x-thread"]';
const server = { url, stateful: true, sessionSource: 'server', sessionParser: parser } as const;
const testButton = () => screen.getByRole('button', { name: 'Test Session' });
const saved = () => savedConfig().target.config;
const route = { path: '/providers/test-session', method: 'POST' };
const success = { ...route, response: { success: true, message: 'Follow-up remembered' } };

function sessionRequest() {
  expect(api).toHaveBeenLastCalledWith(
    '/providers/test-session',
    expect.objectContaining({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    }),
  );
  return JSON.parse(api.mock.lastCall![1]!.body as string);
}

beforeEach(() => {
  resetCallApiMock();
});

it('persists a new session endpoint and tests the edited settings', async () => {
  const { user, replace, select } = renderTarget('http', {
    id: 'http',
    config: { ...server, url: '  ' },
  });
  expect(testButton()).toBeDisabled();
  await replace(screen.getByPlaceholderText('https://example.com/api/chat'), url);
  await user.click(screen.getByLabelText(/Separate Session Endpoint/));
  expect(saved()).toEqual({
    url,
    stateful: true,
    sessionSource: 'endpoint',
    session: { url: '', method: 'POST', responseParser: '' },
  });
  const sessionUrl = 'https://example.test/auth';
  await replace(screen.getByLabelText('Session Endpoint URL'), sessionUrl);
  await replace(screen.getByLabelText('Session ID Extraction'), 'data.body.thread');
  const method = screen.getByLabelText('HTTP Method');
  await select(method, 'GET');
  expect(saved().session.method).toBe('GET');
  expect(screen.queryByPlaceholderText(/client_id/)).toBeNull();
  await select(method, 'POST');
  const body = screen.getByPlaceholderText(/client_id/);
  await replace(body, '{"id":');
  expect(saved().session.body).toBe('{"id":');
  await replace(body, '{"id":"{{client}}"}');
  expect(body).toHaveValue('{\n  "id": "{{client}}"\n}');
  const session = {
    url: sessionUrl,
    method: 'POST',
    body: { id: '{{client}}' },
    responseParser: 'data.body.thread',
  };
  expect(saved().session).toEqual(session);
  mockCallApiRoutes([success]);
  await user.click(testButton());
  expect(sessionRequest()).toEqual({
    provider: {
      id: 'http',
      label: 'Target',
      config: { url, stateful: true, sessionSource: 'endpoint', session },
    },
    sessionConfig: { sessionSource: 'endpoint' },
  });
});

it('restores existing endpoint settings, edits its headers independently, and leaves an empty row after removal', async () => {
  const session = { url: 'https://example.test/auth', method: 'POST', headers: { 'X-Old': 'old' } };
  const { user, replace } = renderTarget('http', {
    id: 'http',
    config: { ...server, session, headers: { 'X-Chat': 'chat' } },
  });
  await user.click(screen.getByLabelText(/Separate Session Endpoint/));
  expect(saved().session).toEqual(session);
  // Both forms have header controls.
  const form = within(screen.getByRole('tabpanel'));
  const names = () => form.getAllByPlaceholderText('Header name');
  expect(names()[0]).toHaveValue('X-Old');
  await replace(names()[0], 'X-Session');
  await replace(form.getByPlaceholderText('Header value'), 'edited');
  await user.click(form.getByRole('button', { name: 'Add Header' }));
  await replace(form.getAllByPlaceholderText('Header value')[1], 'Bearer {{token}}');
  await replace(names()[1], '  ');
  expect(saved().session.headers).toEqual({ 'X-Session': 'edited' });
  await replace(names()[1], 'Authorization');
  await user.click(form.getByRole('button', { name: 'Remove header 1' }));
  expect(saved().session.headers).toEqual({ Authorization: 'Bearer {{token}}' });
  await user.click(form.getByRole('button', { name: 'Remove header 1' }));
  expect(form.getByPlaceholderText('Header name')).toHaveValue('');
  expect(saved().session.headers).toBeUndefined();
  expect(saved().headers).toEqual({ 'X-Chat': 'chat' });
});

it('drops the parser and separate endpoint for client sessions, invalidating the previous test', async () => {
  const { user } = renderTarget('http', {
    id: 'http',
    config: { ...server, session: { url: 'https://example.test/auth' } },
  });
  mockCallApiRoutes([success, success]);
  await user.click(testButton());
  await screen.findByText('Session Test Passed');
  await user.click(screen.getByLabelText(/Client-generated Session ID/));
  expect(saved()).toEqual({ url, stateful: true, sessionSource: 'client' });
  expect(screen.queryByText('Session Test Passed')).toBeNull();

  await user.click(testButton());
  await screen.findByText('Session Test Passed');
  await user.click(screen.getByLabelText(/No .+ Promptfoo should resend/));
  expect(saved().stateful).toBe(false);
  expect(screen.queryByRole('button', { name: 'Test Session' })).toBeNull();
  await user.click(screen.getByLabelText(/Yes .+ Promptfoo should only send/));
  expect(testButton()).toBeEnabled();
  expect(screen.queryByText('Session Test Passed')).toBeNull();
});

it('tests a URL from the provider ID with the selected main variable', async () => {
  const inputs = {
    topic: 'Conversation topic',
    file: { type: 'pdf' as const, description: 'Attached report' },
    extra: '',
  };
  const config = { url: '', sessionSource: 'server', sessionParser: parser } as const;
  const { user } = renderTarget('http', { id: url, config, inputs });
  expect(
    screen.queryByText(/Please configure the target URL in the endpoint configuration/),
  ).toBeNull();
  mockCallApiRoutes([success]);
  await user.click(testButton());
  expect(screen.getByRole('combobox', { name: 'Main Input Variable' })).toHaveTextContent(
    '{{topic}}- Conversation topic',
  );
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api).not.toHaveBeenCalled();

  await user.click(testButton());
  await user.click(screen.getByRole('combobox', { name: 'Main Input Variable' }));
  expect(screen.getByRole('option', { name: '{{extra}}' })).toBeVisible();
  await user.click(screen.getByRole('option', { name: /{{file}}.*Attached report/ }));
  await user.click(screen.getByRole('button', { name: 'Run Test' }));
  expect(sessionRequest()).toEqual({
    provider: { id: url, label: 'Target', config, inputs },
    sessionConfig: { sessionSource: 'server', sessionParser: parser },
    mainInputVariable: 'file',
  });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('expands a parser failure, blocks another request while retrying and collapses the successful conversation', async () => {
  let resolve!: (response: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  mockCallApiRoutes([
    {
      ...route,
      response: {
        success: false,
        message: 'Session extraction failed',
        reason: 'The parser did not return a session ID',
        details: { sessionId: 'Not extracted' },
      },
    },
    { ...route, response: () => promise },
  ]);
  const { user } = renderTarget('http', { id: 'http', config: server });
  await user.click(testButton());
  expect(await screen.findByText('Session Test Failed')).toBeVisible();
  expect(screen.getByText('Session extraction failed')).toBeVisible();
  expect(screen.getByText('Not extracted')).toBeVisible();
  expect(screen.getByText(/The parser did not return a session ID/)).toBeVisible();

  await user.click(testButton());
  expect(screen.getByRole('button', { name: 'Testing...' })).toBeDisabled();
  resolve({
    ...success.response,
    reason: 'Quoted the first prompt',
    details: {
      sessionId: 'thread-19',
      sessionSource: 'server',
      request1: { prompt: 'First prompt' },
      response1: 'First response',
      request2: { prompt: 'Second prompt', sessionId: 'thread-19' },
      response2: 'Second response',
    },
  });
  await screen.findByText('Follow-up remembered');
  expect(testButton()).toBeEnabled();
  expect(screen.queryByText('thread-19')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Session Test Details' }));
  expect(screen.getByText('thread-19')).toBeVisible();
  expect(screen.getByText('server')).toBeVisible();
  expect(screen.getByText('Quoted the first prompt')).toBeVisible();
  expect(
    screen.getAllByText(/^(First|Second) (prompt|response)$/).map((el) => el.textContent),
  ).toEqual(['First prompt', 'First response', 'Second prompt', 'Second response']);
});

it.each([
  ['validation', { status: 400, response: { error: 'Invalid provider' } }, /Invalid provider/],
  ['network', { rejectWith: new Error('Connection lost') }, /Connection lost/],
] as const)('reports a %s failure and permits retry', async (_, failure, message) => {
  mockCallApiRoutes([{ ...route, ...failure }, success]);
  const { user } = renderTarget('http', { id: 'http', config: server });
  await user.click(testButton());
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.getByText('Session Test Failed')).toBeVisible();
  await user.click(testButton());
  await screen.findByText('Session Test Passed');
});

it('isolates local credentials if a saved HTTP editor still points at a local model', async () => {
  // A type switch can persist the new editor type before writing the new target.
  const config = {
    type: 'vllm' as const,
    model: 'tenant/served',
    apiBaseUrl: 'https://local.test/v1',
    apiKeyEnvar: 'LOCAL_MODEL_KEY',
    useDefaultApiKey: '{{ env.LOCAL_SOURCE }}',
  };
  const id = 'openai:chat';
  const { user, replace } = renderTarget('http', { id, config });
  await replace(screen.getByPlaceholderText('https://example.com/api/chat'), url);
  mockCallApiRoutes([success]);
  await user.click(testButton());
  expect(sessionRequest().provider).toEqual({
    id,
    label: 'Target',
    config: { ...config, url, apiKeyRequired: false, useDefaultApiKey: false },
  });
  expect(saved()).toEqual({ ...config, url });
});
