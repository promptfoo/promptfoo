import { deferred, getCallApiMock, mockCallApiRoutes, resetCallApiMock } from '@app/tests/apiMocks';
import { useTestTimers } from '@app/tests/timers';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import RequestTransformTab from './tabs/RequestTransformTab';
import { renderTarget, savedConfig } from './testutils';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));

const api = getCallApiMock();
const requestRoute = { path: '/providers/test-request-transform', method: 'POST' };
const responseRoute = { path: '/providers/test-response-transform', method: 'POST' };
const code = () => screen.getByPlaceholderText(/Enter your transform function/);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const apply = () => screen.queryByRole('button', { name: 'Apply Transform' });
const sample = () => screen.getByPlaceholderText('Enter the API response from your endpoint');
const saved = () => savedConfig().target.config;
const initial = { transformRequest: 'prompt', transformResponse: 'json.message' };

function payload(path: string) {
  expect(api).toHaveBeenLastCalledWith(
    path,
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

it.each([
  ['', 'defaultTransform(prompt)', ''],
  ['prompt', 'defaultTransform(prompt)', 'prompt'],
  [undefined, 'prompt', 'prompt'],
  [undefined, undefined, ''],
])('previews saved transform %j with fallback %j', async (saved, fallback, expected) => {
  const user = userEvent.setup();
  renderWithProviders(
    <RequestTransformTab
      selectedTarget={{ id: 'http', config: { transformRequest: saved } }}
      updateCustomTarget={vi.fn()}
      defaultRequestTransform={fallback}
    />,
  );
  expect(screen.getByRole('textbox')).toHaveValue(expected);
  await user.click(button('Test'));
  expect(code()).toHaveValue(expected);
  mockCallApiRoutes([{ ...requestRoute, response: { success: true, result: 'base' } }]);
  await user.click(button('Run Test'));
  expect(payload('/providers/test-request-transform').transformCode).toBe(expected);
  if (expected === '') {
    expect(screen.getByText(/No transform applied/)).toBeVisible();
    expect(apply()).toBeNull();
  }
});

it('previews edited request code and saves it only upon Apply', async () => {
  const { user, replace } = renderTarget('http', { id: 'http', config: initial });
  await user.click(screen.getByRole('tab', { name: 'Request Transform' }));
  const open = within(screen.getByRole('tabpanel')).getByRole('button', { name: 'Test' });
  await user.click(open);
  const prompt = 'Find my order';
  const transformCode = '({ messages: [{ content: prompt }] })';
  await replace(code(), transformCode);
  await replace(screen.getByPlaceholderText('Enter a test prompt...'), prompt);
  const result = { messages: [{ content: prompt }] };
  mockCallApiRoutes([{ ...requestRoute, response: { success: true, result } }]);
  await user.click(button('Run Test'));
  expect(payload('/providers/test-request-transform')).toEqual({ transformCode, prompt });
  expect(screen.getByText('Transform executed successfully!')).toBeVisible();
  expect(
    screen.getByDisplayValue(JSON.stringify(result, null, 2), { normalizer: (value) => value }),
  ).toBeVisible();
  expect(saved()).toEqual(initial);
  await user.click(button('Apply Transform'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(saved()).toEqual({ ...initial, transformRequest: transformCode });
  await user.click(open);
  expect(code()).toHaveValue(transformCode);
  expect(screen.getByPlaceholderText('Enter a test prompt...')).toHaveValue(prompt);
  expect(apply()).toBeNull();
  expect(screen.queryByText('Transform executed successfully!')).toBeNull();
});

it('formats a sample response, reports parser errors, then applies the response transform after retry', async () => {
  const { user, replace } = renderTarget('http', { id: 'http', config: initial });
  await user.click(button('Test'));
  expect(code()).toHaveValue(initial.transformResponse);
  expect(button('Test input')).toHaveAttribute('type', 'button');
  expect(button(/Documentation/)).toHaveAttribute('type', 'button');
  await user.click(button('Run Test'));
  expect(api).not.toHaveBeenCalled();
  await replace(sample(), '{"answer":"Found"}');
  await user.click(button('Format JSON'));
  const response = '{\n  "answer": "Found"\n}';
  expect(sample()).toHaveValue(response);
  mockCallApiRoutes([
    { ...responseRoute, response: { success: false, error: 'Missing field' } },
    { ...responseRoute, response: { success: true, result: 'Found' } },
  ]);
  await user.click(button('Run Test'));
  expect(screen.getByText('Missing field')).toBeVisible();
  expect(apply()).toBeNull();
  const transformCode = 'json.answer';
  await replace(code(), transformCode);
  await user.click(button('Run Test'));
  expect(payload('/providers/test-response-transform')).toEqual({ transformCode, response });
  expect(screen.getByDisplayValue('Found')).toBeVisible();
  await user.click(button('Apply Transform'));
  expect(saved()).toEqual({ ...initial, transformResponse: transformCode });
});

it('shows nested false output for the submitted sample even if code changes during the test', async () => {
  const { user, replace } = renderTarget('http', { id: 'http', config: {} });
  await user.click(button('Test'));
  await replace(sample(), '{"answer":false}');
  const pending = deferred<Response>();
  api.mockReturnValueOnce(pending.promise);
  await user.click(button('Run Test'));
  expect(button('Run Test')).toBeDisabled();
  await replace(code(), 'json.answer');
  pending.resolve(Response.json({ success: true, result: { output: false } }));
  expect(await screen.findByDisplayValue('false')).toBeVisible();
  expect(screen.getByText(/No transform applied/)).toBeVisible();
  expect(apply()).toBeNull();
});

it('reports server errors and requires a fresh test before applying edited code', async () => {
  const { user, replace } = renderTarget('http', { id: 'http', config: initial });
  await user.click(button('Test'));
  await replace(sample(), '{"message":"ok"}');
  api.mockResolvedValueOnce(Response.json(null, { status: 502 }));
  await user.click(button('Run Test'));
  expect(screen.getByText(/Server error: 502/)).toBeVisible();
  api.mockResolvedValueOnce(Response.json({ success: true, result: 'ok' }));
  await user.click(button('Run Test'));
  expect(apply()).toBeVisible();
  await replace(code(), 'json.other');
  expect(apply()).toBeNull();
});

it('temporarily reports malformed JSON without discarding the input', async () => {
  const { user, replace } = renderTarget('http', { id: 'http', config: initial });
  await user.click(button('Test'));
  await replace(sample(), '{"message":');
  const dialog = within(screen.getByRole('dialog'));
  const timers = useTestTimers({ shouldAdvanceTime: true });
  try {
    await user.click(button('Format JSON'));
    expect(dialog.getByRole('alert')).toHaveTextContent(/JSON/i);
    act(() => {
      timers.advanceBy(3000);
    });
    expect(dialog.queryByRole('alert')).toBeNull();
    expect(sample()).toHaveValue('{"message":');
  } finally {
    timers.restore();
  }
});
