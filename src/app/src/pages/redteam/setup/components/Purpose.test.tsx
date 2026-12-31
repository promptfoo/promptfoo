import { useTestTimers } from '@app/tests/timers';
import { act, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useRedTeamConfig } from '../hooks/useRedTeamConfig';
import { localModelTarget } from './Targets/testFixtures';
import {
  back,
  editor,
  importTarget,
  next,
  resetWizard,
  settings,
  wizard,
} from './Targets/wizardTestutils';

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const discover = () => button('Discover');
const purpose = () => screen.getByPlaceholderText(/Assist healthcare/);
const requests = () =>
  vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/providers/discover'));
const result = 'Searches the library';
let status = 'OK';
let response: () => Response;
beforeEach(() => {
  resetWizard();
  status = 'OK';
  response = () => Response.json({ purpose: result, user: null, limitations: null, tools: [] });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
    String(url).endsWith('/providers/discover') ? response() : Response.json({ status }),
  );
  importTarget({ id: 'openai:gpt-6-sol', label: 'Service', config: {} });
});

async function details() {
  const { user } = wizard();
  await user.click(screen.getByRole('tab', { name: 'Application Details' }));
  return user;
}

it('counts filled optional fields in their own section independently of the required purpose', async () => {
  const user = await details();
  const core = button(/Core Application Details/);
  const business = button(/Business Context/);
  await user.type(screen.getByPlaceholderText(/Healthcare, Financial Services/), '  ');
  expect(core).toHaveTextContent('0%');
  await user.paste('Retail');
  expect(core).toHaveTextContent('33%');
  await user.click(business);
  await user.type(screen.getByPlaceholderText(/Epic Systems/), 'Acme');
  expect(business).toHaveTextContent('100%');
  expect(core).toHaveTextContent('33%');
  expect(settings().config.applicationDefinition).toMatchObject({
    industry: '  Retail',
    competitors: 'Acme',
  });
  expect(next()).toBeDisabled();
});

it('requires a purpose only for application testing and keeps it through navigation', async () => {
  const user = await details();
  expect(next()).toBeDisabled();
  await user.click(button(/testing a model/));
  expect(screen.getByText(/Describe the foundation model/)).toBeVisible();
  expect(next()).toBeEnabled();
  await user.click(button(/testing an application/));
  expect(screen.getByText(/Describe your application so/)).toBeVisible();
  expect(next()).toBeDisabled();
  await user.click(discover());
  await user.click(await screen.findByRole('button', { name: 'Apply' }));
  expect(purpose()).toHaveValue(result);
  expect(next()).toBeEnabled();
  const text = 'Private instructions '.repeat(500);
  await user.clear(purpose());
  await user.paste(text);
  await user.click(back());
  expect(screen.getByRole('tab', { name: 'Target Config', selected: true })).toBeVisible();
  await user.click(next());
  expect(purpose()).toHaveValue(text);
  await user.click(next());
  expect(
    within(screen.getByTestId('redteam-setup-sidebar')).getByRole('tab', {
      name: /^Plugins(?: \(|$)/,
      selected: true,
    }),
  ).toBeVisible();
});

it('isolates local discovery credentials and applies results to their matching fields', async () => {
  response = () =>
    Response.json({
      purpose: result,
      user: 'Library member',
      limitations: 'No renewals',
      tools: [{ name: 'catalog', description: 'Search titles', arguments: [] }],
    });
  const target = localModelTarget('llamafile');
  settings().updateConfig('target', structuredClone(target));
  const user = await details();
  await user.type(purpose(), 'My app');
  await waitFor(() => expect(discover()).toBeEnabled());
  await user.click(discover());
  await screen.findByText(result);
  const [[, request]] = requests();
  expect(request?.method).toBe('POST');
  expect(JSON.parse(String(request?.body))).toEqual({
    ...target,
    config: { ...target.config, apiKeyRequired: false, useDefaultApiKey: false },
  });
  expect(settings().config.target).toEqual(target);
  expect(purpose()).toHaveValue('My app');
  const apply = screen.getAllByRole('button', { name: 'Apply' });
  expect(apply).toHaveLength(4);
  for (const action of apply) {
    await user.click(action);
    expect(action).toBeDisabled();
  }
  expect(purpose()).toHaveValue('My app\n\n' + result);
  expect(settings().config.applicationDefinition).toMatchObject({
    redteamUser: 'Library member',
    attackConstraints: 'No renewals',
    hasAccessTo: expect.stringContaining('catalog()'),
  });
});

it('requires the restored target credential before discovery', async () => {
  importTarget({
    id: 'openai:chat:gateway',
    label: 'Service',
    config: { apiBaseUrl: 'https://gateway.example.test', apiKey: 'local-key' },
  });
  await useRedTeamConfig.persist.rehydrate();
  const user = await details();
  await user.click(discover());
  expect(requests()).toHaveLength(0);
  expect(discover()).toBeDisabled();
});

it('blocks discovery when a saved target acquires a malformed draft', async () => {
  importTarget({
    id: 'openinterpreter',
    label: 'Agent',
    config: { sandbox_mode: 'danger-full-access' },
  });
  const { user, replace } = wizard('config');
  await replace(editor(), '{"sandbox_mode":"read-only",}');
  await user.click(screen.getByRole('tab', { name: 'Application Details' }));
  expect(discover()).toBeDisabled();
  expect(screen.getByText(/Invalid JSON/)).toBeVisible();
  await user.click(discover());
  expect(requests()).toHaveLength(0);
});

it('disables discovery when the API connection is lost', async () => {
  const timers = useTestTimers({ shouldAdvanceTime: true });
  await details();
  await waitFor(() => expect(discover()).toBeEnabled());
  status = 'ERROR';
  await act(async () => {
    await timers.advanceByAsync(3000);
  });
  expect(await screen.findByText(/Auto-discovery requires a healthy API/)).toBeVisible();
  expect(discover()).toBeDisabled();
});

it.each(['network', 'server'])(
  'shows the %s discovery failure without replacing the existing purpose',
  async (kind) => {
    response = () => {
      if (kind === 'network') {
        throw new Error('Discovery failed');
      }
      return Response.json({ error: 'Discovery failed' }, { status: 400 });
    };
    const user = await details();
    await user.type(purpose(), 'Original');
    await user.click(discover());
    expect(await screen.findByText(/Discovery failed/)).toBeVisible();
    expect(purpose()).toHaveValue('Original');
  },
);
