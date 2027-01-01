import { renderWithProviders } from '@app/utils/testutils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import Navigation from './Navigation';

afterEach(() => vi.unstubAllEnvs());

it('opens a named About dialog with the installed version and project links, and closes from its footer', async () => {
  vi.stubEnv('VITE_PROMPTFOO_VERSION', '1.2.3');
  const user = userEvent.setup();
  renderWithProviders(
    <MemoryRouter>
      <Navigation />
    </MemoryRouter>,
  );
  expect(screen.queryByRole('dialog')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Information' }));
  const dialog = within(screen.getByRole('dialog', { name: 'About Promptfoo' }));
  expect(dialog.getByText(/MIT licensed open-source/)).toBeVisible();
  for (const [name, href] of [
    ['Version 1.2.3', 'https://github.com/promptfoo/promptfoo/releases'],
    ['Documentation', 'https://www.promptfoo.dev/docs/intro'],
    ['GitHub Repository', 'https://github.com/promptfoo/promptfoo'],
    ['File an Issue', 'https://github.com/promptfoo/promptfoo/issues'],
    ['Join Our Discord Community', 'https://discord.gg/gHPS9jjfbs'],
    ['Book a Meeting', 'https://cal.com/team/promptfoo/intro2'],
  ]) {
    const link = dialog.getByRole('link', { name });
    expect(link).toHaveAttribute('href', href);
    expect(link).toHaveAttribute('target', '_blank');
  }
  await user.click(dialog.getByText('Close', { selector: 'button' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});
