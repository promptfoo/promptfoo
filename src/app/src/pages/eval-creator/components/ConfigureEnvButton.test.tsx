import { useStore } from '@app/stores/evalConfig';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it } from 'vitest';
import ConfigureEnvButton from './ConfigureEnvButton';

beforeEach(() => useStore.getState().reset());

function renderSettings() {
  render(<ConfigureEnvButton />);
  const user = userEvent.setup();
  const click = (name: string) => user.click(screen.getByRole('button', { name }));
  const fill = (label: string, value: string) => user.type(screen.getByLabelText(label), value);
  return { click, fill };
}

it('discards cancelled edits and refreshes from an uploaded draft on reopening', async () => {
  useStore.getState().setConfig({ env: { OPENAI_API_KEY: 'original' } });
  const { click, fill } = renderSettings();
  await click('API keys');
  await fill('OpenAI API key', '-edited');
  expect(screen.getByLabelText('OpenAI API key')).toHaveValue('original-edited');
  await click('Cancel');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(useStore.getState().config.env).toEqual({ OPENAI_API_KEY: 'original' });

  act(() => useStore.getState().setConfig({ env: { OPENAI_API_KEY: 'uploaded' } }));
  await click('API keys');
  expect(screen.getByLabelText('OpenAI API key')).toHaveValue('uploaded');
});

it('adds an OpenAI key without losing existing provider credentials', async () => {
  const env = { ANTHROPIC_API_KEY: 'anthropic', AZURE_API_KEY: 'azure' };
  useStore.getState().setConfig({ env });
  const { click, fill } = renderSettings();
  await click('API keys');
  expect(screen.getByRole('dialog', { name: 'Provider Settings' })).toBeVisible();
  await click('Azure');
  expect(screen.getByLabelText('Azure API key')).toHaveValue('azure');
  await fill('OpenAI API key', 'custom-format');
  await click('Save');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(useStore.getState().config.env).toEqual({ ...env, OPENAI_API_KEY: 'custom-format' });
});

it('sets the Bedrock bearer token for API-key authentication', async () => {
  const { click, fill } = renderSettings();
  await click('API keys');
  await click('Amazon Bedrock');
  await fill('Bedrock API key', 'token');
  await click('Save');
  expect(useStore.getState().config.env).toEqual({ AWS_BEARER_TOKEN_BEDROCK: 'token' });
});

it('sets standard AWS credentials for generated Bedrock tokens', async () => {
  const { click, fill } = renderSettings();
  await click('API keys');
  await click('Amazon Bedrock');
  await fill('AWS access key ID', 'access');
  await fill('AWS secret access key', 'secret');
  await fill('AWS session token', 'session');
  await click('Save');
  expect(useStore.getState().config.env).toEqual({
    AWS_ACCESS_KEY_ID: 'access',
    AWS_SECRET_ACCESS_KEY: 'secret',
    AWS_SESSION_TOKEN: 'session',
  });
});
