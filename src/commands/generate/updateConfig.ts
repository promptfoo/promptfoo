import fs from 'fs/promises';

import * as yaml from 'js-yaml';
import { loadYaml } from '../../util/yamlLoad';

import type { UnifiedConfig } from '../../types/index';

export async function updateConfig(path: string, update: (config: Partial<UnifiedConfig>) => void) {
  const config = loadYaml(await fs.readFile(path, 'utf8')) as Partial<UnifiedConfig>;
  update(config);
  const content = path.endsWith('.json')
    ? `${JSON.stringify(config, null, 2)}\n`
    : yaml.dump(config);
  await fs.writeFile(path, content);
}
