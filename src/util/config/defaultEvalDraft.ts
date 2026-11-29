import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type ConfigDraft,
  normalizeConfigDraft,
  UnifiedConfigDraftSchema,
} from '../../types/configDraft';
import { sanitizeConfigForOutput } from '../sanitizer';
import { loadYaml } from '../yamlLoad';

/** Read the conventional eval YAML without resolving environment references. */
export async function readDefaultEvalDraft() {
  for (const extension of ['yaml', 'yml']) {
    let content: string;
    try {
      content = await readFile(path.resolve(`promptfooconfig.${extension}`), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = loadYaml(content);
    } catch {
      // YAML parser errors can include source lines with credentials.
      throw new Error('Invalid default eval YAML');
    }
    if (!UnifiedConfigDraftSchema.safeParse(parsed).success) {
      throw new Error('Invalid default eval draft');
    }

    // As in the YAML editor, retain custom provider env names stripped by the schema.
    const config = normalizeConfigDraft(parsed as ConfigDraft);
    const { basePath: _basePath, ...draft } = sanitizeConfigForOutput(config, {
      preserveDraftCredentialReferences: true,
    });
    return draft;
  }

  return null;
}
