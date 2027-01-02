import fs from 'fs/promises';

import * as yaml from 'js-yaml';
import logger from '../../logger';
import { loadYaml } from '../../util/yamlLoad';

export async function updateConfig<T extends object>(path: string, update: (config: T) => void) {
  try {
    const config = loadYaml(await fs.readFile(path, 'utf8')) as T;
    update(config);
    const content = path.endsWith('.json')
      ? `${JSON.stringify(config, null, 2)}\n`
      : yaml.dump(config);
    await fs.writeFile(path, content);
    return true;
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return false;
  }
}
