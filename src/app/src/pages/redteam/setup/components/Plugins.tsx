import { useCallback, useEffect, useMemo, useState } from 'react';

import { Alert, AlertContent, AlertDescription, AlertTitle } from '@app/components/ui/alert';
import { Button } from '@app/components/ui/button';
import { Separator } from '@app/components/ui/separator';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@app/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@app/components/ui/tooltip';
import { useApiHealth } from '@app/hooks/useApiHealth';
import { useTelemetry } from '@app/hooks/useTelemetry';
import {
  ALL_PLUGINS,
  categoryAliases,
  displayNameOverrides,
  type Plugin,
  riskCategories,
} from '@promptfoo/redteam/constants';
import { AlertTriangle, Info } from 'lucide-react';
import { Link as RouterLink } from 'react-router';
import { useRecentlyUsedPlugins, useRedTeamConfig } from '../hooks/useRedTeamConfig';
import {
  countSelectedCustomIntents,
  countSelectedCustomPolicies,
  getPluginId,
  getPluginSelection,
  isPluginConfigured,
} from '../utils/plugins';
import CustomPromptsTab from './CustomIntentsTab';
import CustomPoliciesTab from './CustomPoliciesTab';
import PageWrapper from './PageWrapper';
import PluginsTab from './PluginsTab';
import RemovedPluginNotice from './RemovedPluginNotice';
import { TestCaseGenerationProvider } from './TestCaseGenerationProvider';

import type { Config, LocalPluginConfig } from '../types';

interface PluginsProps {
  onNext: () => void;
  onBack: () => void;
}

const TITLE_BY_TAB: Record<string, string> = {
  plugins: 'Plugins',
  intents: 'Custom Intents',
  policies: 'Custom Policies',
};

const DESCRIPTIONS_BY_TAB: Record<string, React.ReactNode> = {
  plugins: (
    <p>
      Use a preset or pick risks.{' '}
      <RouterLink
        className="whitespace-nowrap underline"
        to="https://www.promptfoo.dev/docs/red-team/plugins/"
        target="_blank"
      >
        Plugin docs
      </RouterLink>
    </p>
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
  const { config, updatePlugins } = useRedTeamConfig();
  const { plugins: recentlyUsedPlugins, addPlugin } = useRecentlyUsedPlugins();
  const { recordEvent } = useTelemetry();
  const {
    data: { status: apiHealthStatus },
  } = useApiHealth();
  const [recentlyUsedSnapshot] = useState(() =>
    recentlyUsedPlugins.filter((id) => ALL_PLUGINS.includes(id)),
  );
  const { activePlugins, pluginError, removedId } = useMemo(
    () => getPluginSelection(config.plugins),
    [config.plugins],
  );

  const isRemoteGenerationDisabled = apiHealthStatus === 'disabled';

  // Derive selectedPlugins from config.plugins
  const selectedPlugins = useMemo(() => {
    return new Set(
      activePlugins.map(getPluginId).filter((id) => id !== 'policy' && id !== 'intent') as Plugin[],
    );
  }, [activePlugins]);

  // Derive pluginConfig from config.plugins (excluding intent/policy).
  const pluginConfig = useMemo(() => {
    return activePlugins.reduce<LocalPluginConfig>((configs, plugin) => {
      if (typeof plugin === 'object' && plugin.config) {
        // Filter out intent and policy plugins - they don't use this config
        if (plugin.id !== 'intent' && plugin.id !== 'policy') {
          configs[plugin.id] = plugin.config;
        }
      }
      return configs;
    }, {});
  }, [activePlugins]);

  // Tab state management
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

  const handlePluginToggle = useCallback(
    (plugin: Plugin) => {
      if (selectedPlugins.has(plugin)) {
        updatePlugins(config.plugins.filter((p) => getPluginId(p) !== plugin));
      } else {
        addPlugin(plugin);
        updatePlugins([...config.plugins, plugin]);
      }
    },
    [config.plugins, selectedPlugins, updatePlugins, addPlugin],
  );

  const setSelectedPlugins = useCallback(
    (newSelectedPlugins: Set<Plugin>) => {
      // Keep count, severity, and config overrides when changing the selection.
      const newPluginsArray: Config['plugins'] = Array.from(newSelectedPlugins).flatMap(
        (plugin) => {
          const matches = config.plugins.filter((p) => getPluginId(p) === plugin);
          return matches.length ? matches : [plugin];
        },
      );

      // Keep custom entries managed in their own tabs when the preset omits them.
      const otherCustomPlugins = config.plugins.filter(
        (p) =>
          typeof p === 'object' &&
          (p.id === 'policy' || p.id === 'intent') &&
          !newSelectedPlugins.has(p.id),
      );
      updatePlugins([...newPluginsArray, ...otherCustomPlugins]);
    },
    [config.plugins, updatePlugins],
  );

  const updatePluginConfig = useCallback(
    (plugin: string, newConfig: Partial<LocalPluginConfig[string]>) => {
      // Build new plugins array with updated config
      const newPlugins = config.plugins.map((p) => {
        if (getPluginId(p) === plugin) {
          const existingConfig = typeof p === 'object' ? p.config || {} : {};
          return {
            id: plugin,
            config: { ...existingConfig, ...newConfig },
          };
        }
        return p;
      });

      updatePlugins(newPlugins);
    },
    [config.plugins, updatePlugins],
  );

  const customIntentsCount = countSelectedCustomIntents(config);
  const customPoliciesCount = countSelectedCustomPolicies(config);

  function getSelectionWarning() {
    const missingConfig = [...selectedPlugins]
      .filter((id) => !isPluginConfigured(id, pluginConfig))
      .map((id) => displayNameOverrides[id] || categoryAliases[id] || id);
    if (missingConfig.length) {
      return `Use the settings button to configure ${missingConfig.join(', ')}.`;
    }

    if (selectedPlugins.size > 0 || customIntentsCount > 0) {
      return;
    }

    // Check custom policies with actual content
    const hasPolicies = config.plugins.some((p) => {
      if (typeof p !== 'object' || p.id !== 'policy' || !p.config?.policy) {
        return false;
      }

      const { policy } = p.config;
      if (typeof policy === 'string') {
        return policy.trim().length > 0;
      }

      if (typeof policy !== 'object' || policy === null || !('text' in policy)) {
        return false;
      }

      return typeof policy.text === 'string' && policy.text.trim().length > 0;
    });

    if (!hasPolicies) {
      return 'Select at least one plugin';
    }
  }

  const warningMessage = pluginError ?? getSelectionWarning();

  // Check if user has selected all or most plugins
  const hasSelectedMostPlugins = useMemo(() => {
    // Get all unique plugins from risk categories (excluding intent and policy)
    const allAvailablePlugins = new Set<Plugin>();
    Object.values(riskCategories).forEach((plugins) => {
      plugins.forEach((plugin) => {
        if (plugin !== 'intent' && plugin !== 'policy') {
          allAvailablePlugins.add(plugin);
        }
      });
    });

    const totalAvailable = allAvailablePlugins.size;
    const totalSelected = selectedPlugins.size;
    // Show warning if more than 80% of plugins are selected or all plugins are selected
    return totalSelected >= totalAvailable * 0.8 || totalSelected === totalAvailable;
  }, [selectedPlugins]);

  return (
    <PageWrapper
      title={TITLE_BY_TAB[activeTab]}
      description={<div className="max-w-[1200px]">{DESCRIPTIONS_BY_TAB[activeTab]}</div>}
      onNext={onNext}
      onBack={onBack}
      nextDisabled={Boolean(warningMessage)}
      warningMessage={warningMessage}
    >
      {removedId && <RemovedPluginNotice id={removedId} />}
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
      {hasSelectedMostPlugins && (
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
