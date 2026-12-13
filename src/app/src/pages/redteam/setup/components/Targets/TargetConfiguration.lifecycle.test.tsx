import { ToastProvider } from '@app/contexts/ToastContext';
import { useStore as useEvalConfig } from '@app/stores/evalConfig';
import * as api from '@app/utils/api';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { load } from 'js-yaml';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import { generateOrderedYaml } from '../../utils/yamlHelpers';
import ProviderConfigEditor from './ProviderConfigEditor';
import {
  details,
  editor,
  importTarget,
  next,
  resetWizard,
  settings,
  targetId,
  validation,
  wizard,
} from './wizardTestutils';

import type { Config } from '../../types';

beforeEach(resetWizard);
const unsafe = {
  id: 'openinterpreter',
  label: 'Saved',
  config: { sandbox_mode: 'danger-full-access' },
};
const safe = { ...unsafe, label: 'Imported', config: { sandbox_mode: 'read-only' } };
const malformed = '{"sandbox_mode":"read-only",}';
const nonObject = 'Configuration must be a JSON object';
const invalid = 'Invalid JSON configuration';
const button = (name: string) => screen.getByRole('button', { name });
const tab = (name: string) => screen.getByRole('tab', { name });
const target = () => settings().config.target;
const docs = () => screen.getByRole('link', { name: 'View the documentation' });

function open(target: Config['target']) {
  importTarget(target);
  return wizard('config');
}

it.each([
  [malformed, invalid],
  ['[]', nonObject],
])(
  'blocks exports after leaving draft %s for Review and restores the draft for correction',
  async (draft, error) => {
    const callApi = api.callApi;
    vi.spyOn(api, 'callApi').mockImplementation(async (path, options) => {
      if (path === '/redteam/status') {
        return Response.json({ hasRunningJob: false });
      }
      if (path === '/remote-health') {
        return Response.json({ status: 'OK' });
      }
      return callApi(path, options);
    });
    settings().updateConfig('plugins', ['contracts']);
    const { user, replace } = open(unsafe);
    await replace(editor(), draft);
    expect(next()).toBeDisabled();
    expect(validation().targetConfigError).toBe(error);
    expect(target()).toEqual(unsafe);
    expect(JSON.parse(localStorage.getItem('redTeamConfig')!).state.config.target).toEqual(unsafe);
    await user.click(tab('Review'));
    expect(button('Run Now')).toBeDisabled();
    expect(button('View YAML')).toBeDisabled();
    expect(button('Save YAML')).toBeDisabled();
    await user.click(tab('Target Config'));
    expect(editor()).toHaveValue(draft);
    expect(next()).toBeDisabled();
    await replace(editor(), JSON.stringify(safe.config));
    expect(target().config).toEqual(safe.config);
    expect(validation().targetConfigDraft).toBeNull();
    await user.click(next());
    expect(details()).toBeVisible();
    await user.click(tab('Review'));
    await waitFor(() => expect(button('Run Now')).toBeEnabled());
    expect(button('View YAML')).toBeEnabled();
    expect(button('Save YAML')).toBeEnabled();
  },
);

it('refreshes same-type imports with and without an existing malformed draft', async () => {
  const { user, replace } = open(unsafe);
  importTarget({ ...unsafe, config: { max_iterations: 1 } });
  expect(JSON.parse(editor().value)).toEqual({ max_iterations: 1 });
  await replace(editor(), malformed);
  expect(next()).toBeDisabled();
  importTarget(safe);
  expect(JSON.parse(editor().value)).toEqual(safe.config);
  await replace(targetId(), 'openinterpreter:local');
  expect(target()).toEqual({ ...safe, id: 'openinterpreter:local' });
  await user.click(next());
  expect(details()).toBeVisible();
});

it('preserves focus and caret through consecutive JSON edits and accepts restoring a valid draft', async () => {
  const { user, replace } = open({ ...unsafe, config: { max_iterations: 1 } });
  const input = editor();
  const caret = input.value.indexOf('1') + 1;
  input.focus();
  input.setSelectionRange(caret, caret);
  await user.keyboard('23');
  expect(input).toHaveFocus();
  expect(target().config.max_iterations).toBe(123);
  const valid = input.value;
  await replace(input, malformed);
  expect(next()).toBeDisabled();
  await replace(editor(), valid);
  expect(next()).toBeEnabled();
  expect(validation().targetConfigDraft).toBeNull();
});

const nullTarget = (id: string) => ({
  id,
  label: 'Imported',
  config: null as unknown as Config['target']['config'],
});
const body = '{"message":"{{prompt}}"}';
const request = { method: 'POST', body } as const;
const httpId = 'https://old.test/chat';
const wsId = 'wss://old.test/chat';
const httpUrl = /^URL/i;
const wsUrl = /WebSocket URL/i;

it.each([
  ['http', httpUrl, 'https://new.test/chat'],
  [httpId, httpUrl, 'https://new.test/chat'],
  ['websocket', wsUrl, 'wss://new.test/chat'],
  [wsId, wsUrl, 'wss://new.test/chat'],
] as const)(
  'preserves focus while repairing the null config of %s, requiring a complete request',
  async (id, name, url) => {
    const { user, replace } = open(nullTarget(id));
    expect(target().config).toBeNull();
    expect(validation().targetConfigDraft).toBe('null');
    expect(next()).toBeDisabled();
    const input = screen.getByRole('textbox', { name });
    await replace(input, url.slice(0, 1));
    expect(input).toHaveFocus();
    await user.paste(url.slice(1));
    expect(input).toHaveFocus();
    expect(target().config.url).toBe(url);
    expect(validation().targetConfigError).toBe(nonObject);
    expect(next()).toBeDisabled();
    if (name === httpUrl) {
      // Request Body is the endpoint's unlabelled multiline editor.
      const requestBody = screen
        .getAllByRole('textbox', { name: '' })
        .find((element) => element instanceof HTMLTextAreaElement)!;
      await replace(requestBody, body);
      expect(target().config.body).toBe(body);
    } else {
      await replace(screen.getByLabelText('Message Template'), 'Hello {{prompt}}');
      await user.type(screen.getByLabelText('Timeout (ms)'), '25000');
      expect(target().config).toMatchObject({
        messageTemplate: 'Hello {{prompt}}',
        timeoutMs: 25000,
      });
    }
    expect(validation().targetConfigError).toBeNull();
    await user.click(next());
    expect(details()).toBeVisible();
  },
);

it('keeps a null browser configuration visible and blocked', () => {
  open(nullTarget('browser'));
  expect(screen.getByText('Browser Automation Configuration')).toBeVisible();
  expect(target().config).toBeNull();
  expect(validation().targetConfigError).toBe(nonObject);
  expect(next()).toBeDisabled();
});

it('accepts a structured model ID edit to recover null foundation config', async () => {
  const { replace, user } = open(nullTarget('openai:gpt-5'));
  expect(docs()).toHaveAttribute('href', 'https://www.promptfoo.dev/docs/providers/openai');
  expect(screen.getByRole('heading', { name: 'Prompts' })).toBeVisible();
  expect(next()).toBeDisabled();
  await replace(screen.getByLabelText(/Model ID/), 'openai:gpt-5-mini');
  expect(target()).toEqual({ id: 'openai:gpt-5-mini', label: 'Imported', config: {} });
  expect(validation().targetConfigDraft).toBeNull();
  await user.click(next());
  expect(details()).toBeVisible();
});

it.each([
  ['openai:gpt-5', 'openai'],
  ['browser', 'browser'],
])('blocks markerless %s with a null configuration', (id, providerType) => {
  useRedTeamConfig.setState({
    providerType,
    config: { ...settings().config, target: nullTarget(id) },
  });
  expect(validation().targetConfigError).toBeNull();
  wizard('config');
  expect(next()).toBeDisabled();
});

it.each([
  ['omitted', request],
  ['empty', { ...request, url: '' }],
] as const)(
  'allows Test Target and Next using the HTTP ID when config.url is %s',
  async (_case, config) => {
    const { user } = open({ id: httpId, label: 'Imported', config });
    expect(screen.getByLabelText(httpUrl)).toHaveValue(httpId);
    expect(button('Test Target')).toBeEnabled();
    expect(
      screen.queryByText(/Please configure the target URL or request before testing/),
    ).toBeNull();
    expect(docs()).toHaveAttribute('href', 'https://www.promptfoo.dev/docs/providers/http');
    await user.click(next());
    expect(details()).toBeVisible();
  },
);

it.each([
  [httpId, request, httpUrl, 'https://new.test/chat'],
  [wsId, { messageTemplate: '{{prompt}}' }, wsUrl, 'wss://new.test/chat'],
] as const)(
  'accepts the endpoint in %s and allows clearing and replacing it',
  async (id, config, name, url) => {
    const { user } = open({ id, label: 'Imported', config });
    await user.click(next());
    expect(details()).toBeVisible();
    await user.click(tab('Target Config'));
    const input = screen.getByRole('textbox', { name });
    expect(input).toHaveValue(id);
    await user.clear(input);
    expect(input).toHaveValue('');
    await user.paste(url);
    expect(target().config.url).toBe(url);
  },
);

it('blocks target, session and both transform tests for a preserved invalid HTTP draft', async () => {
  const { user } = open({
    id: 'http',
    label: 'Endpoint',
    config: {
      ...request,
      url: httpId,
      stateful: true,
      transformRequest: 'return prompt',
      transformResponse: 'return json',
    },
  });
  expect(button('Test Target')).toBeEnabled();
  act(() => validation().setTargetConfigError(invalid));
  for (const name of ['Test Target', 'Test Session', 'Test']) {
    expect(button(name)).toBeDisabled();
  }
  await user.click(tab('Request Transform'));
  for (const action of screen.getAllByRole('button', { name: 'Test' })) {
    expect(action).toBeDisabled();
  }
});

it('advances with an A2A shorthand and no separate prompt', async () => {
  const { user } = open({ id: 'a2a:https://agent.test/a2a', label: 'Agent', config: {} });
  expect(screen.queryByRole('heading', { name: 'Prompts' })).toBeNull();
  await user.click(next());
  expect(details()).toBeVisible();
});

it('keeps an unsafe stored target blocked through whitespace and Format when only the error survived', async () => {
  importTarget(unsafe);
  validation().setTargetConfigError(invalid);
  expect(validation().targetConfigDraft).toBeNull();
  const { user, replace } = wizard('config');
  await replace(editor(), ' ' + editor().value);
  await user.click(button('Format'));
  expect(next()).toBeDisabled();
  expect(target()).toEqual(unsafe);
  await replace(editor(), JSON.stringify(safe.config));
  expect(next()).toBeEnabled();
});

describe('shared signature passwords', () => {
  const signatureAuth = {
    enabled: true,
    certificateType: 'pfx',
    type: 'pfx',
    pfxPath: 'example.pfx',
    pfxPassword: 'previous',
    certificatePassword: 'legacy',
  };
  const target = { id: 'http', config: { url: 'https://example.invalid', signatureAuth } };
  function sibling(root: string) {
    return {
      id: 'http',
      config: {
        tls: { passphrase: { $ref: `#/${root}/0/config/signatureAuth/certificatePassword` } },
      },
    };
  }

  beforeEach(() => {
    useEvalConfig.setState(useEvalConfig.getInitialState());
  });

  it('preserves a sibling provider reference in exported YAML on a type switch', async () => {
    const provider = sibling('targets');
    useRedTeamConfig.getState().setFullConfig({
      ...useRedTeamConfig.getState().config,
      target,
      provider,
    });
    const { user } = wizard('config');
    await user.click(screen.getByRole('tab', { name: /Authorization/i }));
    await user.click(screen.getByRole('combobox', { name: 'Certificate Type' }));
    await user.click(screen.getByRole('option', { name: 'JKS' }));
    expect(load(generateOrderedYaml(useRedTeamConfig.getState().config))).toMatchObject({
      targets: [{ config: { signatureAuth: { type: 'jks', certificatePassword: 'legacy' } } }],
      redteam: { provider },
    });
  });

  it.each([true, false])(
    'checks only the active eval config when clearing a password (shared = %s)',
    async (shared) => {
      const user = userEvent.setup();
      const setProvider = vi.fn();
      useRedTeamConfig.getState().updateConfig('provider', sibling('targets'));
      useEvalConfig
        .getState()
        .setConfig({ providers: shared ? [target, sibling('providers')] : [target] });
      renderWithProviders(
        <ToastProvider>
          <ProviderConfigEditor
            mode="eval"
            providerType="http"
            provider={target}
            setProvider={setProvider}
          />
        </ToastProvider>,
      );
      await user.click(screen.getByRole('tab', { name: /Authorization/i }));
      await user.clear(screen.getByLabelText('PFX Password'));
      expect(setProvider.mock.lastCall?.[0].config.signatureAuth).toEqual({
        ...signatureAuth,
        pfxPassword: undefined,
        certificatePassword: shared ? 'legacy' : undefined,
      });
    },
  );
});
