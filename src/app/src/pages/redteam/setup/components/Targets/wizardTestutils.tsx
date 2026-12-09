import { PostHogContext } from '@app/components/PostHogContext';
import { ToastProvider } from '@app/contexts/ToastContext';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import posthog from 'posthog-js';
import { MemoryRouter } from 'react-router';
import { vi } from 'vitest';
import { useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import { useRedTeamTargetConfigValidation } from '../../hooks/useRedTeamTargetConfigValidation';
import { useSetupState } from '../../hooks/useSetupState';
import RedTeamSetupPage from '../../page';

import type { Config } from '../../types';

export const recordEvent = vi.fn<typeof posthog.capture>();

export function resetWizard() {
  useRedTeamConfig.setState(useRedTeamConfig.getInitialState());
  useRedTeamTargetConfigValidation.setState(useRedTeamTargetConfigValidation.getInitialState());
  useSetupState.getState().markSetupAsSeen();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
}

export const settings = useRedTeamConfig.getState;
export const validation = useRedTeamTargetConfigValidation.getState;

export function importTarget(target: Config['target']) {
  act(() => settings().setFullConfig({ ...settings().config, target }));
}

export const next = () =>
  within(screen.getByTestId('page-navigation')).getByRole('button', { name: 'Next' });
export const back = () =>
  within(screen.getByTestId('page-navigation')).getByRole('button', { name: 'Back' });
export const targetId = () => screen.getByRole('textbox', { name: /Target ID/i });
export const editor = () => screen.getByPlaceholderText(/^\{/) as HTMLTextAreaElement;

export function wizard(step: 'type' | 'config' = 'type') {
  const user = userEvent.setup();
  vi.spyOn(posthog, 'capture').mockImplementation(recordEvent);
  renderWithProviders(
    <MemoryRouter initialEntries={[step === 'type' ? '/redteam/setup' : '/redteam/setup#1']}>
      <PostHogContext value={{ posthog, isInitialized: true }}>
        <ToastProvider>
          <RedTeamSetupPage />
        </ToastProvider>
      </PostHogContext>
    </MemoryRouter>,
  );
  return {
    user,
    async replace(input: HTMLElement, text: string) {
      await user.click(input);
      await user.keyboard('{Control>}a{/Control}');
      await user.paste(text);
    },
  };
}

export const details = () =>
  screen.getByRole('tab', { name: 'Application Details', selected: true });
