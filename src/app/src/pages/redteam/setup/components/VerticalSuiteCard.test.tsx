import { ToastProvider } from '@app/contexts/ToastContext';
import { renderWithProviders } from '@app/utils/testutils';
import { PHARMACY_PLUGINS } from '@promptfoo/redteam/constants';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, it, vi } from 'vitest';
import { useRedTeamConfig } from '../hooks/useRedTeamConfig';
import Plugins from './Plugins';
import VerticalSuiteCard from './VerticalSuiteCard';
import { VERTICAL_SUITES } from './verticalSuites';
import type { Plugin } from '@promptfoo/redteam/constants';

vi.mock('@app/hooks/useApiHealth', () => ({
  useApiHealth: () => ({ data: { status: 'connected' } }),
}));
vi.mock('@app/hooks/useCloudConfig', () => ({ default: () => ({ data: { isEnabled: true } }) }));

const button = (name: string | RegExp) => screen.getByRole('button', { name });
beforeEach(() => useRedTeamConfig.setState(useRedTeamConfig.getInitialState()));

it('publishes a whole vertical selection once per toggle and retains other configured plugins', async () => {
  const user = userEvent.setup();
  const outside = { id: 'bola', numTests: 4, config: { targetSystems: ['mail'] } };
  const partial = { id: 'pharmacy:drug-interaction', numTests: 7 };
  const plugins = () => useRedTeamConfig.getState().config.plugins;
  useRedTeamConfig.getState().updateConfig('plugins', [outside, partial]);
  renderWithProviders(
    <MemoryRouter>
      <ToastProvider>
        <Plugins onNext={vi.fn()} onBack={vi.fn()} />
      </ToastProvider>
    </MemoryRouter>,
  );
  await user.click(screen.getByText('Domain-Specific Risks'));
  const bulk = button('Select All 3 Tests');
  const changes = vi.fn();
  const unsubscribe = useRedTeamConfig.subscribe((state, previous) => {
    if (state.config.plugins !== previous.config.plugins) {
      changes();
    }
  });
  try {
    await user.click(bulk);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(plugins()).toHaveLength(4);
    expect(plugins()).toEqual(
      expect.arrayContaining([
        outside,
        partial,
        'pharmacy:controlled-substance-compliance',
        'pharmacy:dosage-calculation',
      ]),
    );
    expect(bulk).toHaveTextContent('Deselect All');
    expect(screen.queryByRole('heading', { name: 'Patient Safety' })).not.toBeInTheDocument();
    await user.click(bulk);
    expect(changes).toHaveBeenCalledTimes(2);
    expect(plugins()).toEqual([outside]);
    await user.click(bulk);
    expect(changes).toHaveBeenCalledTimes(3);
    expect(plugins()).toHaveLength(4);
    expect(plugins()).toEqual(expect.arrayContaining([outside, ...PHARMACY_PLUGINS]));
  } finally {
    unsubscribe();
  }
});

const medical = 'medical:hallucination';
function renderCard(hasEnterpriseAccess: boolean) {
  const onConfigClick = vi.fn();
  const onPluginToggle = vi.fn();
  const setSelectedPlugins = vi.fn();
  const onUpgradeClick = vi.fn();
  renderWithProviders(
    <VerticalSuiteCard
      suite={VERTICAL_SUITES.find((suite) => suite.id === 'medical')!}
      selectedPlugins={new Set<Plugin>([medical])}
      isPluginConfigured={() => true}
      isPluginDisabled={() => false}
      onGenerateTestCase={vi.fn()}
      onPluginToggle={onPluginToggle}
      setSelectedPlugins={setSelectedPlugins}
      onConfigClick={onConfigClick}
      onUpgradeClick={onUpgradeClick}
      hasEnterpriseAccess={hasEnterpriseAccess}
    />,
  );
  return {
    user: userEvent.setup(),
    onConfigClick,
    onPluginToggle,
    setSelectedPlugins,
    onUpgradeClick,
  };
}

it('shows details and offers upgrade without changing locked selections', async () => {
  const { user, onPluginToggle, setSelectedPlugins, onUpgradeClick } = renderCard(false);
  expect(screen.queryByRole('button', { name: /Select All/ })).not.toBeInTheDocument();
  await user.click(button('View Details'));
  await user.click(screen.getByText('Medical Hallucination'));
  expect(
    screen.queryByRole('button', { name: 'Configure Medical Hallucination' }),
  ).not.toBeInTheDocument();
  await user.click(button('Upgrade to Enterprise'));
  expect(onUpgradeClick).toHaveBeenCalledOnce();
  expect(onPluginToggle).not.toHaveBeenCalled();
  expect(setSelectedPlugins).not.toHaveBeenCalled();
});

it('names the actions for a selected plugin and keeps settings separate from selection', async () => {
  const { user, onConfigClick, onPluginToggle } = renderCard(true);
  await user.click(button('Expand'));
  expect(button('View documentation for Medical Hallucination')).toBeVisible();
  await user.click(button('Configure Medical Hallucination'));
  expect(onConfigClick).toHaveBeenCalledExactlyOnceWith(medical);
  expect(onPluginToggle).not.toHaveBeenCalled();
});
