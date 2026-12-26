import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import cliState from '../../src/cliState';
import { loadRubricPrompt } from '../../src/matchers/rubric';
import { createTempDir, removeTempDir } from '../util/utils';

describe('loadRubricPrompt with colon-containing data files', () => {
  it.skipIf(process.platform === 'win32')(
    'loads a text prompt whose filename contains colons instead of treating it as a JavaScript callback',
    async () => {
      const root = createTempDir('pf-rubric-colon-');
      const previousBasePath = cliState.basePath;
      cliState.basePath = root;
      try {
        const content = 'You are grading the assistant response against the rubric.\n';
        writeFileSync(path.join(root, 'rubric.cjs:backup:prompt.txt'), content);
        await expect(
          loadRubricPrompt('file://rubric.cjs:backup:prompt.txt', 'fallback'),
        ).resolves.toBe(content);
      } finally {
        cliState.basePath = previousBasePath;
        removeTempDir(root);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'loads a JSON rubric whose filename contains colons under the configured base path',
    async () => {
      const root = createTempDir('pf-rubric-colon-json-');
      const previousBasePath = cliState.basePath;
      cliState.basePath = root;
      try {
        const content = JSON.stringify({ rubric: 'Check factual accuracy' });
        writeFileSync(path.join(root, 'rubric.cjs:backup:rubric.json'), content);
        await expect(
          loadRubricPrompt('file://rubric.cjs:backup:rubric.json', 'fallback'),
        ).resolves.toBe(content);
      } finally {
        cliState.basePath = previousBasePath;
        removeTempDir(root);
      }
    },
  );
});
