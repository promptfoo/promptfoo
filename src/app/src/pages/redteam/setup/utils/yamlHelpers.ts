import { getUnifiedConfig } from '@promptfoo/presentation/redteamConfig';
import { subCategoryDescriptions } from '@promptfoo/redteam/constants';
import * as yaml from 'js-yaml';
import { normalizeLocalProviders } from '../components/Targets/helpers';

import type { Config } from '../types';

function orderKeys<T extends object>(source: T, keys: (keyof T)[]): T {
  const first: Partial<T> = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      first[key] = source[key];
    }
  }
  // Reassigning a key preserves its position. Remaining fields follow in source order.
  return { ...first, ...source };
}

export function getRuntimeRedteamConfig(config: Config) {
  return getUnifiedConfig({
    ...config,
    target: normalizeLocalProviders(config.target, { forRuntime: true }),
    provider: normalizeLocalProviders(config.provider, { forRuntime: true }),
  });
}

export function generateOrderedYaml(config: Config): string {
  const yamlConfig = getRuntimeRedteamConfig(config);

  if (config.purpose) {
    yamlConfig.redteam.purpose = config.purpose;
  }
  if (config.entities && config.entities.length > 0) {
    yamlConfig.redteam.entities = config.entities;
  }
  yamlConfig.redteam = orderKeys(yamlConfig.redteam, [
    'purpose',
    'provider',
    'frameworks',
    'entities',
    'plugins',
    'testGenerationInstructions',
    'strategies',
    'language',
    'numTests',
    'maxCharsPerMessage',
    'maxConcurrency',
  ]);
  const orderedConfig = orderKeys(yamlConfig, [
    'description',
    'targets',
    'prompts',
    'extensions',
    'redteam',
    'defaultTest',
  ]);

  const yamlString = yaml.dump(orderedConfig, { noRefs: true, lineWidth: -1 });

  // Only annotate direct entries in redteam.plugins and redteam.strategies.
  // A prompt or another multiline scalar can contain the very same "- id:" text.
  let inRedteam = false;
  let annotate = false;
  const updatedLines = yamlString.split('\n').map((line) => {
    if (/^\S/.test(line)) {
      inRedteam = line === 'redteam:';
      annotate = false;
    } else if (inRedteam && /^  \S/.test(line)) {
      annotate = line === '  plugins:' || line === '  strategies:';
    }
    if (annotate && line.startsWith('    - id: ')) {
      const id = line.slice('    - id: '.length);
      const description = subCategoryDescriptions[id as keyof typeof subCategoryDescriptions];
      if (typeof description === 'string') {
        return `${line}  # ${description}`;
      }
    }
    return line;
  });

  return `# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json\n${updatedLines.join('\n')}`;
}
