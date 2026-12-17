import fs from 'node:fs';

import * as yaml from 'js-yaml';
import logger from '../../logger';
import { orderKeys } from '../json';

import type { UnifiedConfig } from '../../types/index';

export function writePromptfooConfig(
  config: Partial<UnifiedConfig>,
  outputPath: string,
  headerComments: readonly string[] = [],
): Partial<UnifiedConfig> {
  const orderedConfig = orderKeys(config, [
    'description',
    'targets',
    'prompts',
    'providers',
    'redteam',
    'defaultTest',
    'tests',
    'scenarios',
  ]);
  const yamlContent = yaml.dump(orderedConfig, { skipInvalid: true });
  if (!yamlContent) {
    logger.warn('Warning: config is empty, skipping write');
    return orderedConfig;
  }

  const header = [
    'yaml-language-server: $schema=https://promptfoo.dev/config-schema.json',
    ...headerComments,
  ]
    .map((comment) => `# ${comment}`)
    .join('\n');
  fs.writeFileSync(outputPath, `${header}\n${yamlContent}`);
  return orderedConfig;
}
