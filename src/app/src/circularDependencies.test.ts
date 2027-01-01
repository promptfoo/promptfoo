import { afterEach, expect, it, vi } from 'vitest';
import { SIDEBAR_WIDTH as pageWidth } from './pages/redteam/setup/page';

afterEach(() => {
  vi.doUnmock('./pages/redteam/setup/page');
  vi.doUnmock('./pages/redteam/setup/components/TestCaseGenerationProvider');
  vi.resetModules();
});

// The page renders the wrapper and the provider renders the dialog.
// A runtime dependency back on their parents would reintroduce the cycles from #6533.
it('loads the setup wrapper and generation dialog independently of their parents', async () => {
  vi.resetModules();
  const page = vi.fn(() => ({ SIDEBAR_WIDTH: 240 }));
  const provider = vi.fn(() => ({}));
  vi.doMock('./pages/redteam/setup/page', page);
  vi.doMock('./pages/redteam/setup/components/TestCaseGenerationProvider', provider);
  await import('./pages/redteam/setup/components/PageWrapper');
  await import('./pages/redteam/setup/components/TestCaseDialog');
  expect(page).not.toHaveBeenCalled();
  expect(provider).not.toHaveBeenCalled();
});

it('exposes the setup layout constants and preserves the width export from the page', async () => {
  const { SIDEBAR_WIDTH, NAVBAR_HEIGHT } = await import('./pages/redteam/setup/constants');

  expect(SIDEBAR_WIDTH).toBe(240);
  expect(NAVBAR_HEIGHT).toBe(64);
  expect(pageWidth).toBe(240);
});
