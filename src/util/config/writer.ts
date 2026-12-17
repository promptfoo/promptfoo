import fs from 'node:fs';

import * as yaml from 'js-yaml';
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
  const schema = '# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json';
  const comments = headerComments.map((comment) => `# ${comment}`);
  const content = yaml.dump(orderedConfig, { skipInvalid: true });
  fs.writeFileSync(outputPath, [schema, ...comments, content].join('\n'));
  return orderedConfig;
}
