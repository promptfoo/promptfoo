import * as fs from 'fs';

import logger from '../../logger';
import { maybeLoadConfigFromExternalFile } from '../../util/file';
import { loadYaml } from '../../util/yamlLoad';

import type { Prompt } from '../../types/index';

/** A structured file is one prompt, including when it contains an array of messages. */
export function processStructuredFile(
  filePath: string,
  prompt: Partial<Prompt>,
  extension: '.json' | '.yaml' | '.yml',
  labelPath: string,
): Prompt[] {
  const json = extension === '.json';
  let raw = fs.readFileSync(filePath, 'utf8');
  if (json) {
    // JSON.parse rejects a leading UTF-8 byte order mark.
    raw = raw.replace(/^\uFEFF/, '');
  }

  try {
    const parsed = json ? JSON.parse(raw) : loadYaml(raw);
    raw = JSON.stringify(maybeLoadConfigFromExternalFile(parsed));
  } catch (error) {
    // Keep the original template if parsing or resolving file:// references failed.
    if (!json) {
      logger.debug(`Error parsing YAML file ${filePath}: ${error}`);
    }
  }
  return [
    {
      raw,
      label: prompt.label || `${labelPath}: ${json ? raw : raw?.slice(0, 80)}`,
      config: prompt.config,
    },
  ];
}
