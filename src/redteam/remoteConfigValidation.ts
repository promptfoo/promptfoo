import {
  DATASET_EXEMPT_PLUGINS,
  MULTI_INPUT_EXCLUDED_PLUGINS,
  UNALIGNED_PROVIDER_HARM_PLUGINS,
} from './constants';
import { getProviderPath, MCP_GENERATION_INSTRUCTIONS } from './extraction/providerPath';
import { buildPluginGenerationConfig, getPluginLanguages, resolvePluginConfig } from './index';
import {
  applyDefaultRemotePluginConfig,
  Plugins,
  prepareRemoteConfig,
  remoteConfigSizeError,
  resolveReusablePolicies,
} from './plugins/index';
import { TOOL_DISCOVERY_ATTACK_CONSTRAINTS } from './plugins/toolDiscovery';
import { neverGenerateRemote, shouldGenerateRemote } from './remoteGeneration';

import type { RedteamFileConfig, SynthesizeOptions } from './types';

const multiInputExcluded = new Set<string>([
  ...DATASET_EXEMPT_PLUGINS,
  ...MULTI_INPUT_EXCLUDED_PLUGINS,
]);

export async function validateRedteamRemotePluginConfigSizes(
  redteam: RedteamFileConfig | undefined,
  providers: { id: unknown; inputs?: SynthesizeOptions['inputs'] }[] = [],
  instructions = redteam?.testGenerationInstructions ?? '',
): Promise<string[]> {
  if (!redteam?.plugins?.length || neverGenerateRemote()) {
    return [];
  }

  const inputs = providers[0]?.inputs;
  const hasInputs = inputs && Object.keys(inputs).length > 0;
  // Reserve room for the tool instructions without contacting the MCP server during validation.
  if (providers.some((p) => /^mcp(?::|$)/.test(getProviderPath(p) ?? ''))) {
    instructions += MCP_GENERATION_INSTRUCTIONS;
  }
  const plugins = redteam.plugins.flatMap((plugin) => {
    if (typeof plugin === 'string' || (hasInputs && multiInputExcluded.has(plugin.id))) {
      return [];
    }
    const factory = Plugins.find((p) => p.key === plugin.id);
    if (
      !factory ||
      factory.canGenerateRemote === false ||
      (!factory.requiresRemoteGeneration && !shouldGenerateRemote())
    ) {
      return [];
    }
    return [{ ...plugin, config: { ...plugin.config } }];
  });
  await resolveReusablePolicies(plugins);

  const errors: string[] = [];
  for (const plugin of plugins) {
    const config = resolvePluginConfig(plugin.config);
    for (const lang of getPluginLanguages(config, redteam.language)) {
      const candidate = buildPluginGenerationConfig(
        config,
        redteam.maxCharsPerMessage,
        lang,
        inputs,
        instructions,
      );
      if (plugin.id === 'tool-discovery') {
        candidate.modifiers.toolDiscoveryAttackConstraints = TOOL_DISCOVERY_ATTACK_CONSTRAINTS;
      }
      const payload = Object.hasOwn(UNALIGNED_PROVIDER_HARM_PLUGINS, plugin.id)
        ? candidate
        : prepareRemoteConfig(applyDefaultRemotePluginConfig(plugin.id, candidate) ?? candidate);
      const error = remoteConfigSizeError(plugin.id, payload);
      if (error) {
        errors.push(error);
        break;
      }
    }
  }
  return errors;
}
