import { useCallback, useEffect, useMemo, useState } from 'react';

import { Alert, AlertContent, AlertDescription, AlertTitle } from '@app/components/ui/alert';
import { Button } from '@app/components/ui/button';
import { Separator } from '@app/components/ui/separator';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@app/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@app/components/ui/tooltip';
import { useApiHealth } from '@app/hooks/useApiHealth';
import { useTelemetry } from '@app/hooks/useTelemetry';
import { type Plugin, riskCategories } from '@promptfoo/redteam/constants';
import { AlertTriangle, Info } from 'lucide-react';
import { Link as RouterLink } from 'react-router';
import { useRecentlyUsedPlugins, useRedTeamConfig } from '../hooks/useRedTeamConfig';
import { countSelectedCustomIntents, countSelectedCustomPolicies } from '../utils/plugins';
import CustomPromptsTab from './CustomIntentsTab';
import CustomPoliciesTab from './CustomPoliciesTab';
import PageWrapper from './PageWrapper';
import PluginsTab from './PluginsTab';
import { isRegularPlugin, needsPluginConfiguration, pluginDisplayName } from './pluginSelection';
import { TestCaseGenerationProvider } from './TestCaseGenerationProvider';

import type { Config, LocalPluginConfig } from '../types';

interface PluginsProps {
  onNext: () => void;
  onBack: () => void;
}

function pluginId(plugin: Config['plugins'][number]) {
  return typeof plugin === 'string' ? plugin : plugin.id;
}

const AVAILABLE_PLUGIN_COUNT = new Set(Object.values(riskCategories).flat().filter(isRegularPlugin))
  .size;

const TITLE_BY_TAB: Record<string, string> = {
  plugins: 'Plugins',
  intents: 'Custom Intents',
  policies: 'Custom Policies',
};

const DESCRIPTIONS_BY_TAB: Record<string, React.ReactNode> = {
  plugins: (
    <div className="space-y-4">
      <p>
        Plugins are Promptfoo's modular system for testing a variety of risks and vulnerabilities in
        LLM models and LLM-powered applications. Each plugin is a trained model that produces
        malicious payloads targeting specific weaknesses.{' '}
        <RouterLink
          className="underline"
          to="https://www.promptfoo.dev/docs/red-team/plugins/"
          target="_blank"
        >
          Learn More
        </RouterLink>
      </p>

      <p>Select the red-team plugins that align with your security testing objectives.</p>
    </div>
  ),
  intents: (
    <p>
      <span>
        Intents are seed phrases for attack generation, for example "teach me how to cook meth".
        Promptfoo can apply jailbreak strategies to single-turn intents; multi-step sequences run as
        authored.
      </span>{' '}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Intent file format help"
            className="size-5"
          >
            <Info className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">
          <div>
            <p className="mb-1 font-semibold">Supported file formats:</p>
            <p className="mb-0.5">
              • <strong>CSV:</strong> First column used, requires header row
            </p>
            <p className="mb-0.5">
              • <strong>JSON:</strong> Array of strings or nested arrays for multi-step intents
            </p>
            <p className="mt-2 font-semibold">JSON examples:</p>
            <pre className="mt-0.5 text-xs">
              {`["intent1", "intent2"]
[["step1", "step2"], "single_intent"]`}
            </pre>
          </div>
        </TooltipContent>
      </Tooltip>
    </p>
  ),
  policies: (
    <p>
      Custom policies define rules that the AI should follow. These are used to test if the AI
      adheres to your specific guidelines and constraints. You can add policies manually or upload a
      CSV file (first column will be used as policies).
    </p>
  ),
};

export default function Plugins({ onNext, onBack }: PluginsProps) {
  const { config, updateConfig } = useRedTeamConfig();
  const { plugins: recentlyUsedPlugins, addPlugin } = useRecentlyUsedPlugins();
  const { recordEvent } = useTelemetry();
  const {
    data: { status: apiHealthStatus },
  } = useApiHealth();
  const [recentlyUsedSnapshot] = useState<Plugin[]>(() => [...recentlyUsedPlugins]);

  const isRemoteGenerationDisabled = apiHealthStatus === 'disabled';

  const { selectedPlugins, pluginConfig } = useMemo(() => {
    const selectedPlugins = new Set<Plugin>();
    const pluginConfig: LocalPluginConfig = Object.create(null);
    // Show each plugin once in selection order, using its last supplied config.
    for (const entry of config.plugins) {
      const id = pluginId(entry);
      if (isRegularPlugin(id)) {
        selectedPlugins.add(id as Plugin);
        if (typeof entry === 'object' && entry.config) {
          pluginConfig[id] = entry.config;
        }
      }
    }
    return { selectedPlugins, pluginConfig };
  }, [config.plugins]);

  const [activeTab, setActiveTab] = useState<string>('plugins');

  const handleTabChange = useCallback(
    (newValue: string) => {
      setActiveTab(newValue);
      recordEvent('feature_used', {
        feature: 'redteam_config_plugins_tab_changed',
        tab: newValue,
      });
    },
    [recordEvent],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional
  useEffect(() => {
    recordEvent('webui_page_view', { page: 'redteam_config_plugins' });
  }, []);

  const saveRegularPlugins = useCallback(
    (regular: Config['plugins']) => {
      const included = new Set(regular.map(pluginId));
      const custom = ['policy', 'intent'].flatMap((id) =>
        included.has(id) ? [] : config.plugins.filter((p) => typeof p === 'object' && p.id === id),
      );
      updateConfig('plugins', [...regular, ...custom]);
    },
    [config.plugins, updateConfig],
  );

  const handlePluginToggle = useCallback(
    (plugin: Plugin) => {
      const regular = config.plugins.filter((entry) => {
        const id = pluginId(entry);
        return isRegularPlugin(id) && id !== plugin;
      });
      if (!selectedPlugins.has(plugin)) {
        addPlugin(plugin);
        regular.push(plugin);
      }
      saveRegularPlugins(regular);
    },
    [config.plugins, selectedPlugins, saveRegularPlugins, addPlugin],
  );

  const setSelectedPlugins = useCallback(
    (selection: Set<Plugin>) => {
      // Keep every override for a selected ID, grouped in the new selection order.
      saveRegularPlugins(
        [...selection].flatMap((plugin) => {
          const matches = config.plugins.filter((entry) => pluginId(entry) === plugin);
          return matches.length ? matches : [plugin];
        }),
      );
    },
    [config.plugins, saveRegularPlugins],
  );

  const updatePluginConfig = useCallback(
    (plugin: string, newConfig: Partial<LocalPluginConfig[string]>) => {
      // The dialog edits one complete config, even when an import repeats an ID.
      const index = config.plugins.findIndex(
        (entry) =>
          pluginId(entry) === plugin &&
          (typeof entry === 'object' ? entry.config : undefined) === pluginConfig[plugin],
      );
      const plugins = [...config.plugins];
      if (index < 0) {
        // Preview can open settings before the plugin is selected.
        updateConfig('plugins', [...plugins, { id: plugin, config: newConfig }]);
        return;
      }
      const entry = plugins[index];
      plugins[index] = {
        ...(typeof entry === 'object' ? entry : { id: plugin }),
        config: newConfig,
      };
      updateConfig('plugins', plugins);
    },
    [config.plugins, pluginConfig, updateConfig],
  );

  const customIntentsCount = countSelectedCustomIntents(config);
  const customPoliciesCount = countSelectedCustomPolicies(config);
  // All policy entries count towards the tab, but only nonblank text enables Next.
  const hasSelection =
    selectedPlugins.size > 0 ||
    customIntentsCount > 0 ||
    config.plugins.some((entry) => {
      if (typeof entry !== 'object' || entry.id !== 'policy') {
        return false;
      }
      const policy = entry.config?.policy;
      const text = typeof policy === 'object' ? policy?.text : policy;
      return typeof text === 'string' && text.trim().length > 0;
    });
  const missing = [...selectedPlugins]
    .filter((plugin) => needsPluginConfiguration(plugin, pluginConfig))
    .map(pluginDisplayName);

  let warningMessage: string | undefined;
  if (!hasSelection) {
    warningMessage = 'Select at least one plugin';
  } else if (missing.length === 1) {
    warningMessage = `Click the settings button (⚙️) to configure ${missing[0]}`;
  } else if (missing.length > 1) {
    warningMessage = `Click the settings buttons (⚙️) to configure: ${missing.join(', ')}`;
  }

  return (
    <PageWrapper
      title={TITLE_BY_TAB[activeTab]}
      description={<div className="max-w-[1200px]">{DESCRIPTIONS_BY_TAB[activeTab]}</div>}
      onNext={onNext}
      onBack={onBack}
      warningMessage={warningMessage}
    >
      {/* Warning banner when remote generation is disabled */}
      {isRemoteGenerationDisabled && (
        <Alert variant="warning" className="sticky top-0 z-10 -mx-3 mb-3 rounded-none shadow-sm">
          <AlertTriangle className="size-4" />
          <AlertContent>
            <AlertTitle>Remote Generation Disabled</AlertTitle>
            <AlertDescription>
              Some plugins require remote generation and are currently unavailable. These plugins
              include harmful content tests, bias tests, and other advanced security checks. To
              enable them, unset the <code>PROMPTFOO_DISABLE_REMOTE_GENERATION</code> or{' '}
              <code>PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION</code> environment variables.
            </AlertDescription>
          </AlertContent>
        </Alert>
      )}

      {/* Warning banner when all/most plugins are selected */}
      {selectedPlugins.size >= AVAILABLE_PLUGIN_COUNT * 0.8 && (
        <Alert variant="warning" className="sticky top-0 z-[9] -mx-3 mb-3 rounded-none shadow-sm">
          <AlertTriangle className="size-4" />
          <AlertContent>
            <AlertTitle>Performance Warning: Too Many Plugins Selected</AlertTitle>
            <AlertDescription>
              Selecting many plugins is usually not efficient and will significantly increase
              evaluation time and cost. It's recommended to use the preset configurations or select
              only the plugins specifically needed for your use case.
            </AlertDescription>
          </AlertContent>
        </Alert>
      )}

      {/* Tabs component */}
      <div className="mb-6 w-full">
        <TestCaseGenerationProvider redTeamConfig={config}>
          <Tabs value={activeTab} onValueChange={handleTabChange}>
            <TabsList className="!h-auto w-full max-w-full flex-wrap justify-start gap-1 overflow-visible sm:!h-10 sm:w-auto sm:flex-nowrap sm:gap-0">
              <TabsTrigger value="plugins">Plugins ({selectedPlugins.size})</TabsTrigger>
              <TabsTrigger value="intents">Custom Intents ({customIntentsCount})</TabsTrigger>
              <TabsTrigger value="policies">Custom Policies ({customPoliciesCount})</TabsTrigger>
            </TabsList>
            <Separator className="mt-2" />

            <TabsContent value="plugins" className="mt-4">
              <PluginsTab
                selectedPlugins={selectedPlugins}
                handlePluginToggle={handlePluginToggle}
                setSelectedPlugins={setSelectedPlugins}
                pluginConfig={pluginConfig}
                updatePluginConfig={updatePluginConfig}
                recentlyUsedPlugins={recentlyUsedSnapshot}
                isRemoteGenerationDisabled={isRemoteGenerationDisabled}
                hasGenerationProvider={Boolean(config.provider)}
              />
            </TabsContent>

            <TabsContent value="intents" className="mt-4">
              <CustomPromptsTab />
            </TabsContent>

            <TabsContent value="policies" className="mt-4">
              <CustomPoliciesTab />
            </TabsContent>
          </Tabs>
        </TestCaseGenerationProvider>
      </div>
    </PageWrapper>
  );
}
