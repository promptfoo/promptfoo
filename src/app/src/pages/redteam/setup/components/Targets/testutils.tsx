import { ToastProvider } from '@app/contexts/ToastContext';
import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import { useRedTeamTargetConfigValidation } from '../../hooks/useRedTeamTargetConfigValidation';
import TargetConfiguration from './TargetConfiguration';

import type { Config } from '../../types';

vi.mock('@app/hooks/useTelemetry', () => ({ useTelemetry: () => ({ recordEvent: vi.fn() }) }));

export const liveTargetConfig = () => useRedTeamConfig.getState().config.target.config;

export function savedConfig(): Config {
  return JSON.parse(localStorage.getItem('redTeamConfig')!).state.config;
}

export function renderTarget(providerType: string, target: Config['target']) {
  const user = userEvent.setup();
  const onNext = vi.fn();
  useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
  useRedTeamConfig.setState({
    providerType,
    config: {
      ...useRedTeamConfig.getInitialState().config,
      target: { label: 'Target', ...target },
    },
  });
  renderWithProviders(
    <ToastProvider>
      <TargetConfiguration onNext={onNext} onBack={vi.fn()} />
    </ToastProvider>,
  );
  return {
    onNext,
    user,
    async replace(input: HTMLElement, value: string) {
      await user.click(input);
      await user.keyboard('{Control>}a{/Control}');
      await user.paste(value);
    },
    async select(trigger: HTMLElement, name: string | RegExp) {
      await user.click(trigger);
      await user.click(screen.getByRole('option', { name }));
    },
  };
}
