import fs from 'fs/promises';

import * as yaml from 'js-yaml';
import { loadYaml } from '../../util/yamlLoad';

export async function updateConfig<T extends object>(path: string, update: (config: T) => void) {
  const config = loadYaml(await fs.readFile(path, 'utf8')) as T;
  update(config);
  const content = path.endsWith('.json')
    ? `${JSON.stringify(config, null, 2)}\n`
    : yaml.dump(config);
  await fs.writeFile(path, content);
}
