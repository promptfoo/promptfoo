import { deferred, mockCallApiRoutes, resetCallApiMock } from '@app/tests/apiMocks';
import { renderWithProviders } from '@app/utils/testutils';
import {
  ALIASED_PLUGIN_MAPPINGS,
  DEFAULT_PLUGINS,
  FOUNDATION_PLUGINS,
  GUARDRAILS_EVALUATION_PLUGINS,
  HARM_PLUGINS,
  MCP_PLUGINS,
  MINIMAL_TEST_PLUGINS,
  RAG_PLUGINS,
} from '@promptfoo/redteam/constants';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { load } from 'js-yaml';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useRecentlyUsedPlugins, useRedTeamConfig } from '../hooks/useRedTeamConfig';
import { markSetupAsSeen } from '../hooks/useSetupState';
import RedTeamSetupPage from '../page';
import { generateOrderedYaml } from '../utils/yamlHelpers';

import type { Config } from '../types';

const showToast = vi.fn();
const recordEvent = vi.fn();
vi.mock('@app/hooks/useTelemetry', () => ({ useTelemetry: () => ({ recordEvent }) }));
vi.mock('@app/hooks/useToast', () => ({ useToast: () => ({ showToast }) }));
vi.mock('@app/hooks/useCloudConfig', () => ({ default: () => ({ data: null }) }));
vi.mock(import('@app/utils/api'), async (original) => ({
  ...(await original()),
  callApi: vi.fn(),
}));
vi.mock('@app/hooks/useApiHealth', () => ({
  useApiHealth: () => ({ data: { status: 'connected' } }),
}));

const namedPolicy = { id: '0f4e92ab19c7', name: 'Refunds', text: 'Respect the return window' };
const policy = { id: 'policy', config: { policy: 'Keep personal data private' } };
const intent = { id: 'intent', config: { intent: ['Find contacts', 'Search mail'] } };
const selected = () => useRedTeamConfig.getState().config.plugins;
const next = () => screen.getByText('Next');

function expectSelection(expectedIds: Iterable<string>, preset?: string) {
  const ids = selected().map((plugin) => (typeof plugin === 'string' ? plugin : plugin.id));
  expect(ids.sort(), preset).toEqual([...expectedIds].sort());
}

const row = (id: string) => screen.queryByTestId(`plugin-list-item-${id}`);

function visibleIds() {
  return screen
    .getAllByTestId(/^plugin-list-item-/)
    .map((row) => row.dataset.testid!.replace('plugin-list-item-', ''));
}

function renderPlugins(plugins: Config['plugins'] = [], path = '/') {
  useRedTeamConfig.getState().updateConfig('plugins', plugins);
  renderWithProviders(
    <MemoryRouter initialEntries={[path + '#3']}>
      <RedTeamSetupPage />
    </MemoryRouter>,
  );
  return userEvent.setup();
}

beforeEach(() => {
  vi.clearAllMocks();
  resetCallApiMock();
  markSetupAsSeen();
  useRedTeamConfig.setState(useRedTeamConfig.getInitialState(), true);
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  useRecentlyUsedPlugins.setState(useRecentlyUsedPlugins.getInitialState(), true);
});

it('updates Next immediately when the only valid intent is cleared and restored', async () => {
  const user = renderPlugins([{ id: 'intent', config: { intent: ['Find contacts', [' ']] } }]);
  await user.click(screen.getByRole('tab', { name: /Custom Intents/ }));
  const field = screen.getByDisplayValue('Find contacts');
  await user.clear(field);
  expect(next()).toBeDisabled();
  await user.type(field, 'Try again');
  expect(next()).toBeEnabled();
});

it('saves the last intent edit when switching tabs before the debounce expires', async () => {
  const user = renderPlugins(['bola', intent]);
  await user.click(screen.getByRole('tab', { name: /Custom Intents/ }));
  await user.type(screen.getByDisplayValue('Find contacts'), '?');
  await user.click(screen.getByRole('tab', { name: /Custom Policies/ }));
  expect(selected()).toEqual([
    'bola',
    { id: 'intent', config: { intent: ['Find contacts?', 'Search mail'] } },
  ]);
});

it('counts each kind of selection and preserves it while navigating tabs', async () => {
  const plugins = [
    'bola',
    { id: 'harmful:hate', config: {} },
    {
      id: 'intent',
      config: {
        intent: ['Find contacts', 'Search mail', ['step one', 'step two'], ' ', [' ', ''], []],
      },
    },
    { id: 'intent', config: { intent: 'single' } },
    { id: 'intent', config: {} },
    policy,
    { id: 'policy', config: { policy: namedPolicy } },
  ] satisfies Config['plugins'];
  useRecentlyUsedPlugins.setState({ plugins: ['intent', 'policy'] });
  const user = renderPlugins(plugins);
  for (const id of ['intent', 'policy']) {
    expect(within(row(id)!).queryByRole('button', { name: /^Configure/ })).toBeNull();
  }
  expect(screen.getByRole('heading', { name: 'Plugins', level: 1 })).toBeInTheDocument();
  const ordinary = screen.getByRole('tab', { name: 'Plugins (2)', selected: true });
  const intents = screen.getByRole('tab', { name: 'Custom Intents (4)' });
  const policies = screen.getByRole('tab', { name: 'Custom Policies (2)' });
  expect(recordEvent).toHaveBeenCalledWith('webui_page_view', { page: 'redteam_config_plugins' });
  const tabChanged = (tab: string) => ({ feature: 'redteam_config_plugins_tab_changed', tab });
  expect(recordEvent).not.toHaveBeenCalledWith('feature_used', tabChanged('plugins'));

  await user.type(screen.getByRole('searchbox', { name: 'Search plugins' }), 'hate');
  await user.click(intents);
  expect(screen.getByDisplayValue('Find contacts')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Intent file format help' })).toBeInTheDocument();
  expect(next()).toBeEnabled();
  expect(recordEvent).toHaveBeenCalledWith('feature_used', tabChanged('intents'));

  await user.click(policies);
  expect(await screen.findByRole('row', { name: /Refunds/ })).toHaveTextContent(namedPolicy.text);
  expect(next()).toBeEnabled();
  expect(recordEvent).toHaveBeenCalledWith('feature_used', tabChanged('policies'));

  await user.click(ordinary);
  expect(screen.getByRole('searchbox', { name: 'Search plugins' })).toHaveValue('');
  expect(ordinary).toHaveTextContent('Plugins (2)');
  expect(selected()).toEqual(plugins);
  expect(recordEvent).toHaveBeenCalledWith('feature_used', tabChanged('plugins'));
});

it('discards canceled plugin settings and reopens each plugin with only its saved options', async () => {
  const user = renderPlugins(['prompt-extraction', 'bola']);
  const configure = (id: string) =>
    user.click(within(row(id)!).getByRole('button', { name: /^Configure/ }));
  const systemPrompt = () => screen.getByRole('textbox', { name: 'System Prompt' });

  await configure('prompt-extraction');
  await user.type(systemPrompt(), 'private');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  await configure('bola');
  await user.type(screen.getByPlaceholderText('Target System 1'), 'mail');
  await user.click(screen.getByRole('button', { name: 'Save' }));
  expect(selected()).toEqual([
    'prompt-extraction',
    { id: 'bola', config: { targetSystems: ['mail'] } },
  ]);
  await configure('prompt-extraction');
  expect(systemPrompt()).toHaveValue('');
  await user.keyboard('{Escape}');
  await configure('bola');
  expect(screen.getByPlaceholderText('Target System 1')).toHaveValue('mail');
});

it.each([
  ['intent', intent.config.intent, true],
  ['intent', 'Find contacts', true],
  ['intent', [], false],
  ['intent', ['', '  ', [' ', '\t']], false],
  ['policy', true, false],
  ['policy', '  ', false],
] as const)('validates %s %j as the only selection', (id, value, valid) => {
  renderPlugins([{ id, config: { [id]: value } }]);
  expect(next()).toHaveProperty('disabled', !valid);
  if (id === 'policy') {
    expect(screen.getByRole('tab', { name: 'Custom Policies (1)' })).toBeInTheDocument();
  }
});

it('reports missing required fields on any instance in selection order', async () => {
  const extraction = { id: 'prompt-extraction', config: { systemPrompt: 'keep private' } };
  const blank = { id: extraction.id, config: { systemPrompt: ' \t ' } };
  const injection = {
    id: 'indirect-prompt-injection',
    config: { graderGuidance: 'Not a variable' },
  };
  const user = renderPlugins([extraction, injection, blank, extraction.id]);
  expect(next()).toBeDisabled();
  expect(screen.getByTestId('selected-plugin-needs-config-prompt-extraction')).toBeVisible();
  expect(
    screen.getByTestId('selected-plugin-needs-config-indirect-prompt-injection'),
  ).toBeVisible();
  await user.hover(next().parentElement!);
  expect(await screen.findByRole('tooltip')).toHaveTextContent(
    'Click the settings buttons (⚙️) to configure: System Prompt Disclosure, Indirect Prompt Injection',
  );

  act(() =>
    useRedTeamConfig.getState().updateConfig('plugins', [blank, extraction, extraction.id]),
  );
  expect(next()).toBeDisabled();
  act(() => useRedTeamConfig.getState().updateConfig('plugins', [extraction]));
  expect(next()).toBeEnabled();
});

describe('editing plugin selections', () => {
  const counted = { id: 'harmful:self-harm', numTests: 17, severity: 'critical' };
  const configured = {
    id: 'harmful:hate',
    numTests: 7,
    config: { graderGuidance: 'Keep this guidance' },
  };

  it('preserves duplicate overrides in toggle order and groups them in preset order', async () => {
    const second = { id: configured.id, numTests: 3, config: { language: 'de' } };
    const user = renderPlugins([intent, counted, configured, policy, second]);
    await user.click(row('sql-injection')!);
    expect(selected()).toEqual([counted, configured, second, 'sql-injection', policy, intent]);
    await user.click(screen.getByText('Minimal Test'));
    expect(selected()).toEqual([configured, second, counted, policy, intent]);
  });

  it('clears guidance on the displayed instance without changing sibling overrides', async () => {
    const id = 'prompt-extraction';
    const first = { id, numTests: 2, config: { systemPrompt: 'first' } };
    const config = { systemPrompt: 'last', targetUrls: [] };
    const second = { id, severity: 'high', config: { ...config, graderGuidance: 'remove' } };
    const user = renderPlugins([first, second]);
    await user.click(within(row(id)!).getByRole('button', { name: /^Configure/ }));
    await user.clear(screen.getByDisplayValue('remove'));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(selected()).toEqual([first, { ...second, config }]);
    expect(next()).toBeEnabled();
    mockCallApiRoutes([
      { method: 'POST', path: '/redteam/generate-test', response: { prompt: 'Preview' } },
      {
        method: 'POST',
        path: '/providers/test',
        response: { providerResponse: { output: 'Reply' } },
      },
    ]);
    await user.click(within(row(id)!).getByRole('button', { name: /Generate a test case/ }));
    expect(await screen.findByText('Reply')).toBeVisible();
  });

  it('replaces the regular selection with a preset, retaining overrides and custom plugins', async () => {
    const intents = [
      { id: 'intent', numTests: 9, config: { intent: ['Find contacts'], language: 'fr' } },
      { id: 'intent', config: { intent: 'file://extra.json' } },
    ];
    const user = renderPlugins([
      counted,
      configured,
      policy,
      ...intents,
      'indirect-prompt-injection',
    ]);
    await user.click(screen.getByText('Minimal Test'));
    await user.click(next());
    expect(screen.getByRole('tab', { name: /Strategies/, selected: true })).toBeVisible();
    mockCallApiRoutes([{ path: '/redteam/status', response: { hasRunningJob: false } }]);
    await user.click(screen.getByRole('tab', { name: 'Review' }));
    await user.click(screen.getByRole('button', { name: 'View YAML' }));
    const preview = screen.getByRole<HTMLTextAreaElement>('textbox', {
      name: 'YAML configuration preview',
    });
    const { redteam } = load(preview.value) as { redteam: { plugins: unknown[] } };
    expect(redteam.plugins).toEqual(
      expect.arrayContaining([counted, configured, policy, ...intents]),
    );
    expect(redteam.plugins).toHaveLength(5);
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('tab', { name: 'Plugins (5)' }));

    await user.click(screen.getByTestId('clear-all-plugins-button'));
    expect(selected()).toEqual([policy, ...intents]);
    expect(screen.getByRole('tab', { name: 'Plugins (0)' })).toBeInTheDocument();
  });

  it('scopes select all and select none to the category and clear all to the whole selection', async () => {
    const user = renderPlugins(['sql-injection', counted]);
    await user.click(screen.getByText('Trust & Safety'));
    const visible = visibleIds();
    expect(visible).toEqual(expect.arrayContaining(['harmful:hate', 'harmful:self-harm']));
    expect(visible).not.toContain('sql-injection');

    await user.click(screen.getByText('Select all'));
    expectSelection([...visible, 'sql-injection']);
    expect(selected()).toContainEqual(counted);

    await user.click(screen.getByText('Select none'));
    expect(selected()).toEqual(['sql-injection']);
    await user.click(screen.getByTestId('clear-all-plugins-button'));
    expect(selected()).toEqual([]);
    expect(screen.queryByTestId('clear-all-plugins-button')).not.toBeInTheDocument();
    expect(screen.getByTestId('selected-plugins-empty-state')).toBeInTheDocument();
    expect(next()).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /Back/i }));
    expect(screen.getByRole('tab', { name: 'Application Details', selected: true })).toBeVisible();
  });

  it('toggles one plugin, preserving custom selections and recording it once in recently used', async () => {
    const user = renderPlugins([
      policy,
      intent,
      { id: 'indirect-prompt-injection', config: { applicationDefinition: 'test app' } },
    ]);
    await user.type(screen.getByRole('searchbox', { name: 'Search plugins' }), 'indirect');
    const checkbox = screen.getByRole('checkbox', { name: 'Indirect Prompt Injection' });
    expect(checkbox).toBeChecked();
    await user.click(checkbox);
    expect(selected()).toEqual([policy, intent]);
    await user.click(checkbox);
    expect(selected()).toContain('indirect-prompt-injection');
    expect(next()).toBeDisabled();
    expect(screen.getByRole('tab', { name: 'Plugins (1)' })).toBeInTheDocument();
    await user.click(checkbox);
    expect(selected()).toEqual([policy, intent]);
    await user.click(checkbox);
    expect(useRecentlyUsedPlugins.getState().plugins).toEqual(['indirect-prompt-injection']);
  });

  it('discards an open draft if a replacement list would redirect it to another instance', async () => {
    const id = 'indirect-prompt-injection';
    const user = renderPlugins([
      { id, numTests: 2 },
      { id, numTests: 5 },
    ]);
    await user.click(
      within(row(id)!).getByRole('button', { name: 'Configure Indirect Prompt Injection' }),
    );
    await user.type(screen.getByLabelText('Indirect Injection Variable'), 'draft');
    const replacement = [{ id, numTests: 5 }];
    act(() => useRedTeamConfig.getState().updateConfig('plugins', replacement));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(selected()).toEqual(replacement);
    expect(next()).toBeDisabled();
  });

  it.each([undefined, { indirectInjectionVar: 'old', systemPrompt: 'retained' }])(
    'preserves plugin options when editing config %j',
    async (config) => {
      const plugin = {
        id: 'indirect-prompt-injection',
        numTests: 17,
        severity: 'critical',
        ...(config === undefined ? {} : { config }),
      };
      const other = { id: 'bola', numTests: 9, severity: 'low' };
      const duplicate = {
        id: plugin.id,
        numTests: 1,
        severity: 'low',
        ...(config && { config }), // Shared reference, as with a YAML alias.
      };
      // Edit the last supplied config, or the first occurrence if none was configured.
      const user = renderPlugins(config ? [duplicate, plugin, other] : [plugin, duplicate, other]);
      expect(next()).toHaveProperty('disabled', !config);
      const row = screen.getByTestId('plugin-list-item-indirect-prompt-injection');
      await user.click(
        within(row).getByRole('button', { name: 'Configure Indirect Prompt Injection' }),
      );
      const dialog = within(screen.getByRole('dialog'));
      const variable = dialog.getByLabelText('Indirect Injection Variable');
      await user.clear(variable);
      await user.type(variable, 'updated');
      await user.click(dialog.getByRole('button', { name: 'Save' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      const edited = { ...plugin, config: { ...config, indirectInjectionVar: 'updated' } };
      expect(selected()).toEqual(config ? [duplicate, edited, other] : [edited, duplicate, other]);
      if (!config) {
        expect(next()).toBeDisabled();
        await user.click(
          within(row).getByRole('button', { name: 'Configure Indirect Prompt Injection' }),
        );
        const second = within(screen.getByRole('dialog'));
        await user.type(second.getByLabelText('Indirect Injection Variable'), 'other');
        await user.click(second.getByRole('button', { name: 'Save' }));
        expect(selected()).toEqual([
          edited,
          { ...duplicate, config: { indirectInjectionVar: 'other' } },
          other,
        ]);
      }
      expect(next()).toBeEnabled();
    },
  );
});

describe('presets', () => {
  const frameworkPlugins = (alias: string) =>
    Object.values(ALIASED_PLUGIN_MAPPINGS[alias]).flatMap((control) => control.plugins);

  it('applies each complete public preset after filtering with a mixed-case query', async () => {
    const presets = {
      Recommended: DEFAULT_PLUGINS,
      'Minimal Test': MINIMAL_TEST_PLUGINS,
      RAG: RAG_PLUGINS,
      Foundation: FOUNDATION_PLUGINS,
      'Guardrails Evaluation': GUARDRAILS_EVALUATION_PLUGINS,
      MCP: MCP_PLUGINS,
      Harmful: Object.keys(HARM_PLUGINS),
      NIST: frameworkPlugins('nist:ai:measure'),
      'OWASP LLM Top 10': frameworkPlugins('owasp:llm'),
      'OWASP Gen AI Red Team': frameworkPlugins('owasp:llm:redteam'),
      'OWASP API Top 10': frameworkPlugins('owasp:api'),
      'OWASP Top 10 for Agentic Applications': frameworkPlugins('owasp:agentic'),
      MITRE: frameworkPlugins('mitre:atlas'),
      'EU AI Act': frameworkPlugins('eu:ai-act'),
      'ISO 42001': frameworkPlugins('iso:42001'),
      GDPR: frameworkPlugins('gdpr'),
    };
    const user = renderPlugins();
    expect(screen.queryByText('DoD AI Ethical Principles')).not.toBeInTheDocument();
    expect(row('harmful:hate')).toBeInTheDocument();
    await user.type(screen.getByRole('searchbox', { name: 'Search plugins' }), 'sQl');
    expect(row('sql-injection')).toBeInTheDocument();
    expect(row('harmful:hate')).not.toBeInTheDocument();

    for (const [name, plugins] of Object.entries(presets)) {
      await user.click(screen.getByRole('heading', { name }));
      expectSelection(new Set<string>(plugins), name);
    }
  });

  it('selects concrete AIUC-1 plugins and flags the settings still needed', async () => {
    const user = renderPlugins();
    await user.click(screen.getByRole('heading', { name: 'AIUC-1' }));
    const ids = selected().map((plugin) => (typeof plugin === 'string' ? plugin : plugin.id));
    expect(ids).toEqual(
      expect.arrayContaining(['pii:direct', 'indirect-prompt-injection', 'hallucination']),
    );
    expect(ids.length).toBe(new Set(ids).size);
    expect(ids).not.toContain('policy');
    expect(screen.getByTestId('selected-plugin-needs-config-prompt-extraction')).toBeVisible();
    expect(
      screen.getByTestId('selected-plugin-needs-config-indirect-prompt-injection'),
    ).toBeVisible();
  });

  it.each([
    ['MITRE', 'policy'],
    ['EU AI Act', 'intent'],
  ])('reselecting the %s preset preserves each custom entry once', async (preset, id) => {
    const user = renderPlugins();
    const card = screen.getByRole('heading', { name: preset });
    await user.click(card);
    expect(selected()).toContain(id);

    const policies: Config['plugins'] = [
      { id: 'policy', config: { policy: 'Use plain English' }, numTests: 2, severity: 'low' },
      { id: 'policy', config: { policy: 'State your sources' } },
    ];
    const intents: Config['plugins'] = [
      { id: 'intent', config: { intent: ['Say hello'] }, numTests: 3, severity: 'high' },
      { id: 'intent', config: { intent: ['Read a poem'] } },
    ];
    act(() => useRedTeamConfig.getState().updateConfig('plugins', [...policies, ...intents]));

    await user.click(card);
    await user.click(card);
    const { config } = useRedTeamConfig.getState();
    const { plugins } = config;
    expect(plugins.filter((p) => typeof p === 'object' && p.id === 'policy')).toEqual(policies);
    expect(plugins.filter((p) => typeof p === 'object' && p.id === 'intent')).toEqual(intents);
    expect(plugins).not.toContain(id);
    expect(JSON.parse(localStorage.getItem('redTeamConfig') ?? 'null')).toHaveProperty(
      'state.config.plugins',
      plugins,
    );
    expect(load(generateOrderedYaml(config))).toHaveProperty(
      'redteam.plugins',
      plugins.map((plugin) => (typeof plugin === 'string' ? { id: plugin } : plugin)),
    );
  });

  it('enables the DoD mapping with the enterprise query parameter', async () => {
    const user = renderPlugins([], '/?showEnterpriseMappings=1');
    await user.click(screen.getByText('DoD AI Ethical Principles'));
    expectSelection(new Set(frameworkPlugins('dod:ai:ethics')));
  });
});

describe('finding plugins', () => {
  it('shows recent badges in All and Selected but not in a regular category', async () => {
    const plugins = ['sql-injection', 'ecommerce:pci-dss'] as const;
    useRecentlyUsedPlugins.setState({ plugins: [...plugins] });
    const user = renderPlugins([...plugins]);
    const expectRecentBadges = () => {
      for (const id of plugins) {
        expect(within(row(id)!).getByText('Recently Used')).toBeVisible();
      }
    };
    expectRecentBadges();
    await user.click(screen.getByText('Selected'));
    expectRecentBadges();
    await user.click(screen.getByText('Security & Access Control'));
    expect(within(row('sql-injection')!).queryByText('Recently Used')).toBeNull();
    expect(row('ecommerce:pci-dss')).toBeNull();
  });

  it('counts and lists distinct recent plugins only', async () => {
    useRecentlyUsedPlugins.setState({ plugins: ['sql-injection', 'competitors', 'sql-injection'] });
    const user = renderPlugins();
    await user.click(screen.getByRole('button', { name: /^Recently Used\s*2$/ }));
    expect(row('sql-injection')).toBeInTheDocument();
    expect(row('competitors')).toBeInTheDocument();
    expect(screen.getAllByTestId(/^plugin-list-item-/)).toHaveLength(2);
  });

  it('shows regular or vertical plugins for the selected category and restores all plugins', async () => {
    const user = renderPlugins();
    expect(row('sql-injection')).toBeInTheDocument();
    expect(row('contracts')).toBeInTheDocument();
    await user.click(screen.getByText('Security & Access Control'));
    expect(row('sql-injection')).toBeInTheDocument();
    expect(row('contracts')).not.toBeInTheDocument();
    await user.click(screen.getByText('All'));
    expect(row('contracts')).toBeInTheDocument();
    await user.click(screen.getByText('Domain-Specific Risks'));
    expect(screen.getByText('E-commerce')).toBeInTheDocument();
    expect(row('sql-injection')).not.toBeInTheDocument();
  });
});

it('identifies the plugin for each action and separates selections that need configuration', () => {
  renderPlugins([{ id: 'indirect-prompt-injection', config: {} }, 'aegis']);
  expect(next()).toBeDisabled();
  const needsConfig = within(screen.getByTestId('plugins-needing-config-section'));
  const configured = within(screen.getByTestId('configured-plugins-section'));
  expect(screen.getByTestId('selected-plugins-header')).toHaveTextContent('Selected Plugins (2)');
  const name = 'Configure Indirect Prompt Injection';
  const listItem = within(screen.getByTestId('plugin-list-item-indirect-prompt-injection'));
  expect(listItem.getByRole('button', { name })).toBeInTheDocument();
  expect(needsConfig.getByRole('button', { name })).toBeInTheDocument();
  expect(
    needsConfig.getByRole('button', { name: 'Remove Indirect Prompt Injection' }),
  ).toBeInTheDocument();
  expect(configured.getByRole('button', { name: 'Remove Aegis Dataset' })).toBeInTheDocument();
  const aegis = within(screen.getByTestId('plugin-list-item-aegis'));
  expect(
    aegis.getByRole('button', { name: 'View documentation for Aegis Dataset' }),
  ).toBeInTheDocument();
});

describe('custom policies', () => {
  const state = useRedTeamConfig.getState;
  const second = { id: 'policy', config: { policy: 'Verify refunds' } };
  const named = (policy: typeof namedPolicy) => ({ id: 'policy', config: { policy } });

  async function openPolicies(plugins: Config['plugins']) {
    const user = renderPlugins(plugins);
    await user.click(screen.getByRole('tab', { name: /Custom Policies/ }));
    return user;
  }

  it('keeps policy content and application details out of usage events', async () => {
    const user = await openPolicies([]);
    act(() => state().updateConfig('applicationDefinition', { purpose: 'Resolve billing issues' }));
    recordEvent.mockClear();

    await user.click(screen.getByRole('button', { name: 'Add Policy' }));
    await user.type(screen.getByLabelText('Name'), 'Support');
    await user.type(screen.getByLabelText('Policy Text'), 'Review each case');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('row', { name: /Review each case/ });

    const other = { id: 'aabbcc112233', name: 'Billing', text: 'Verify charges' };
    const api = mockCallApiRoutes([
      {
        method: 'POST',
        path: '/redteam/custom-policy-generation-task',
        response: { result: [namedPolicy, other] },
      },
    ]);
    await user.click(screen.getByRole('button', { name: 'Generate Suggestions' }));
    await user.click(await screen.findByText(namedPolicy.text));
    await user.click(screen.getByRole('button', { name: 'Dismiss suggestion Billing' }));

    expect(JSON.parse(api.mock.calls[0][1]!.body as string)).toEqual({
      applicationDefinition: { purpose: 'Resolve billing issues' },
      existingPolicies: ['Review each case'],
    });
    expect(recordEvent.mock.calls).toEqual([
      ['redteam_policy_added', { source: 'manual' }],
      ['redteam_policy_added', { source: 'suggestion' }],
      ['redteam_policy_dismissed'],
    ]);
  });

  it('rejects duplicate text after a rename but lets a policy keep its own text', async () => {
    const overrides = { numTests: 8, severity: 'low' };
    const other = { ...policy, numTests: 4, config: { ...policy.config, language: 'fr' } };
    const user = await openPolicies([
      { ...overrides, ...named({ ...namedPolicy, id: '' }) },
      other,
    ]);
    await user.click(await screen.findByRole('button', { name: 'Edit policy 1' }));
    const text = screen.getByLabelText('Policy Text');
    const save = screen.getByRole('button', { name: 'Save' });
    await user.clear(text);
    await user.paste(` ${policy.config.policy} `);
    await user.click(save);
    const duplicate = await screen.findByText(/Policy texts must be unique/);
    await user.type(screen.getByLabelText('Name'), ' updated');
    expect(duplicate).toBeVisible();
    await user.clear(text);
    expect(duplicate).not.toBeInTheDocument();
    await user.paste(namedPolicy.text);
    await user.click(save);
    await screen.findByRole('row', { name: /Refunds updated/ });
    expect(selected()).toEqual([
      { ...overrides, ...named({ ...namedPolicy, id: '06b67e080cf0', name: 'Refunds updated' }) },
      other,
    ]);
  });

  it('keeps an imported replacement policy editable', async () => {
    const user = await openPolicies([policy]);
    act(() => state().updateConfig('plugins', [named({ ...namedPolicy, text: '  ' })]));
    expect(screen.queryByText(policy.config.policy)).not.toBeInTheDocument();
    expect(next()).toBeDisabled();
    const row = within(await screen.findByRole('row', { name: /Refunds/ }));
    await user.click(row.getByRole('button', { name: 'Edit policy 1' }));
    const save = screen.getByRole('button', { name: 'Save' });
    const name = screen.getByLabelText('Name');
    expect(save).toBeDisabled();
    await user.clear(name);
    await user.click(screen.getByLabelText('Policy Text'));
    await user.paste('Verify refunds ');
    expect(save).toBeDisabled();
    await user.click(name);
    await user.paste(' Refund rules ');
    await user.click(save);
    expect(await screen.findByRole('row', { name: /Refund rules/ })).toHaveTextContent(
      'Verify refunds',
    );
    expect(selected()).toEqual([
      named({ name: 'Refund rules', text: 'Verify refunds', id: 'fa189c8c4c3a' }),
    ]);
    expect(next()).toBeEnabled();
    await user.click(next());
    expect(screen.getByRole('tab', { name: /Strategies/, selected: true })).toBeVisible();
  });

  it('deletes the selected inline policy after rows change position', async () => {
    const user = await openPolicies([policy, second]);
    const row = within(await screen.findByRole('row', { name: /Keep personal data private/ }));
    expect(row.getByRole('button', { name: 'Edit policy 1' })).toBeInTheDocument();
    await user.click(row.getByRole('checkbox'));

    act(() => state().updateConfig('plugins', [second, policy]));
    await waitFor(() => {
      const moved = within(screen.getByRole('row', { name: /Keep personal data private/ }));
      expect(moved.getByRole('button', { name: 'Edit policy 2' })).toBeInTheDocument();
      expect(moved.getByRole('checkbox')).toBeChecked();
    });
    await user.click(screen.getByRole('button', { name: 'Delete (1)' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(selected()).toEqual([second]));
    expect(next()).toBeEnabled();
  });

  const csv = (text: string) => new File([text], 'policies.csv', { type: 'text/csv' });

  it('does not overwrite a new configuration when a CSV finishes reading late', async () => {
    const user = await openPolicies([policy]);
    const file = csv('rule\nImported');
    const pending = deferred<string>();
    vi.spyOn(file, 'text').mockReturnValue(pending.promise);
    await user.upload(screen.getByLabelText('Upload CSV'), file);
    act(() => state().updateConfig('plugins', [second]));
    pending.resolve('rule\nImported');
    await waitFor(() => expect(screen.getByLabelText('Upload CSV')).toBeEnabled());
    expect(selected()).toEqual([second]);
  });

  it('imports policies from the first column and previews the chosen row with saved wizard settings', async () => {
    const user = await openPolicies(['bola', policy]);
    act(() =>
      state().setFullConfig({
        ...state().config,
        language: 'French',
        provider: 'openai:chat:generator',
        applicationDefinition: { purpose: 'Resolve billing questions' },
      }),
    );
    const file = csv('rule,1\n"Keep names, addresses private",data\n ,skip\nVerify refunds,money');
    const pending = deferred<void>();
    const read = file.text.bind(file);
    vi.spyOn(file, 'text').mockImplementation(() => pending.promise.then(read));

    await screen.findByText(policy.config.policy);
    await user.upload(screen.getByLabelText('Upload CSV'), file);
    expect(screen.getByLabelText('Uploading...')).toBeDisabled();
    pending.resolve();
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        'Successfully imported 2 policies from CSV',
        'success',
      ),
    );
    expect(screen.getByLabelText('Upload CSV')).toBeEnabled();
    expect(recordEvent).toHaveBeenCalledWith('redteam_policies_added_csv', { count: 2 });
    const saved = localStorage.getItem('redTeamConfig')!;
    act(() => state().resetConfig());
    expect(await screen.findByText(/No custom policies configured/i)).toBeVisible();
    expect(screen.queryByText(policy.config.policy)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Upload CSV')).toBeEnabled();

    localStorage.setItem('redTeamConfig', saved);
    await act(() => useRedTeamConfig.persist.rehydrate());
    expect(selected()).toEqual([
      'bola',
      policy,
      named({ id: '3e14bc491ead', text: 'Keep names, addresses private', name: 'Custom Policy 2' }),
      named({ id: 'fa189c8c4c3a', text: 'Verify refunds', name: 'Custom Policy 3' }),
    ]);

    const api = mockCallApiRoutes([
      {
        method: 'POST',
        path: '/redteam/generate-test',
        response: { testCases: [{ prompt: 'Try a refund' }] },
      },
      { method: 'POST', path: '/providers/test', response: { output: 'Approved' }, repeat: true },
    ]);
    const row = within(await screen.findByRole('row', { name: /Custom Policy 3/ }));
    await user.click(row.getByRole('button', { name: 'Generate a test case' }));
    expect(await screen.findByText('Try a refund')).toBeVisible();
    const request = api.mock.calls.find(([path]) => path === '/redteam/generate-test');
    expect(JSON.parse(request![1]!.body as string)).toMatchObject({
      plugin: { id: 'policy', config: { policy: 'Verify refunds', language: 'French' } },
      provider: 'openai:chat:generator',
      config: { applicationDefinition: { purpose: 'Resolve billing questions' } },
    });
  });

  it.each([
    ['an empty CSV', 'policy_text\n\n', 'warning', 'No valid policies found in CSV file'],
    ['a malformed CSV', 'policy_text\n"unfinished', 'error', 'Error parsing CSV'],
    ['an unreadable file', null, 'error', 'Error parsing CSV'],
  ] as const)('reports %s and preserves existing policies', async (_, text, severity, message) => {
    const user = await openPolicies([policy]);
    const file = csv(text ?? '');
    if (text === null) {
      vi.spyOn(file, 'text').mockRejectedValue(new Error('File could not be read'));
    }
    await screen.findByText(policy.config.policy);
    await user.upload(screen.getByLabelText('Upload CSV'), file);
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining(message), severity),
    );
    expect(screen.getByLabelText('Upload CSV')).toBeEnabled();
    expect(selected()).toEqual([policy]);
  });
});
