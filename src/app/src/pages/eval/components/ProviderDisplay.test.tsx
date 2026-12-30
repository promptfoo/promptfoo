import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { filterConfigForDisplay, ProviderDisplay } from './ProviderDisplay';
import { findProviderConfig, type ProviderDef } from './providerConfig';

function display(name: string, providers: ProviderDef[]) {
  return <ProviderDisplay providerString={name} providersArray={providers} fallbackIndex={0} />;
}

function show(name: string, providers: ProviderDef[]) {
  const view = renderWithProviders(display(name, providers));
  expect(view.container.textContent).toBe(name);
  return view;
}

it('finds a saved model by its result ID across prompt columns and by its load path', () => {
  const saved = { id: 'gpt-4o', config: { temperature: 0.7 } };
  const providers = [{ 'portkey:gpt-4o': saved }, { id: 'other', config: { temperature: 0.2 } }];
  expect(findProviderConfig('gpt-4o', providers, 1)).toMatchObject({
    matchType: 'id',
    config: saved,
  });
  expect(findProviderConfig('portkey:gpt-4o', providers, 2)).toMatchObject({
    matchType: 'record-key',
    config: saved,
  });
});

it('filters internal fields and empty nested values without dropping falsey settings', () => {
  const internal = {
    callApi: () => {},
    callEmbeddingApi: () => {},
    callClassificationApi: () => {},
    prompts: ['prompt'],
    transform: 'output',
    delay: 800,
    env: { key: 'secret' },
  };
  const nested = {
    ...internal,
    flags: [internal, {}, [], null, undefined, false, '', 0, { ...internal, penalty: -0.25 }],
  };
  expect(filterConfigForDisplay({ ...internal, nested, empty: [internal] })).toEqual({
    nested: { flags: [false, '', 0, { penalty: -0.25 }] },
  });
  const cycle: Record<string, unknown> = {};
  cycle.next = cycle;
  expect(filterConfigForDisplay({ cycle, name: 'finite' })).toEqual({ name: 'finite' });
});

it('shows a matched model label once and reveals its qualified identity and filtered settings on hover', async () => {
  const id = 'vendor:prompts';
  show('prompts', [
    null,
    { prompts: ['summary'] },
    { id: 'decoy', config: { temperature: 9 } },
    {
      id,
      label: 'prompts',
      config: {
        config: {
          temperature: 0,
          env: { key: 'secret-value' },
          args: ['alpha', 'beta'],
          label: 'inner',
          extra: { stream: false, endpoint: 'host:3000', env: { key: 'secret-value' } },
        },
      },
    },
  ] as ProviderDef[]);
  await userEvent.hover(screen.getByText('prompts'));
  const details = await screen.findByRole('tooltip');
  for (const field of [
    'id: vendor:prompts',
    'config:',
    'temperature: 0',
    '- alpha',
    '- beta',
    'stream: false',
    'endpoint: host:3000',
  ]) {
    expect(details).toHaveTextContent(field);
  }
  expect(details).not.toHaveTextContent(/secret-value|inner|decoy/);
});

it('updates the open tooltip for keyed and legacy settings, then closes it for a bare provider', async () => {
  const id = 'vendor:models:v2';
  const view = show(id, [{ id, label: id, inputs: { city: 'Destination' } }]);
  await userEvent.hover(screen.getByText('models:v2'));
  const tip = await screen.findByRole('tooltip');
  expect(tip).toHaveTextContent('city: Destination');
  expect(tip).not.toHaveTextContent(id);

  const later = { id: 'other', label: 'model', config: { temperature: 0.9 } };
  view.rerender(display('model', ['decoy', { model: { temperature: 0.7 } }, later]));
  expect(await screen.findByRole('tooltip')).toHaveTextContent(/^config: temperature: 0\.7$/);

  view.rerender(display('legacy', ['echo']));
  expect(await screen.findByRole('tooltip')).toHaveTextContent(/^id: echo$/);
  view.rerender(display('echo', ['decoy', 'echo']));
  expect(view.container.textContent).toBe('echo');
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
});
