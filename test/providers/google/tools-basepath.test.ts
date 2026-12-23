import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import cliState from '../../../src/cliState';
import { loadGoogleTools } from '../../../src/providers/google/util';
import { createTempDir, removeTempDir } from '../../util/utils';

describe('loadGoogleTools basePath', () => {
  it('loads a literal-# Python tools file from the provided basePath, not cliState.basePath', async () => {
    const root = createTempDir('pf-google-tools-root-');
    const other = createTempDir('pf-google-tools-other-');
    const previousBasePath = cliState.basePath;
    cliState.basePath = other;
    try {
      writeFileSync(
        path.join(root, 'tools#1.py'),
        'def get_tools():\n' +
          '    return [{"type": "function", "function": {"name": "lookup", "parameters": {"type": "object", "properties": {}}}}]\n',
      );
      await expect(
        loadGoogleTools('file://tools#1.py:get_tools', undefined, { basePath: root }),
      ).resolves.toEqual([
        {
          functionDeclarations: [
            { name: 'lookup', parameters: { type: 'OBJECT', properties: {} } },
          ],
        },
      ]);
    } finally {
      cliState.basePath = previousBasePath;
      removeTempDir(root);
      removeTempDir(other);
    }
  });

  it('uses the cliState fallback for both stripping and loading literal-# Python tools', async () => {
    const root = createTempDir('pf-google-tools-cli-');
    const previousBasePath = cliState.basePath;
    cliState.basePath = root;
    try {
      writeFileSync(
        path.join(root, 'tools#1.py'),
        'def get_tools():\n' +
          '    return [{"type": "function", "function": {"name": "lookup", "parameters": {"type": "object", "properties": {}}}}]\n',
      );
      await expect(
        loadGoogleTools('file://tools#1.py:get_tools', undefined, {
          skipExecutableToolFiles: true,
        }),
      ).resolves.toEqual([]);
      await expect(loadGoogleTools('file://tools#1.py:get_tools')).resolves.toEqual([
        {
          functionDeclarations: [
            { name: 'lookup', parameters: { type: 'OBJECT', properties: {} } },
          ],
        },
      ]);
    } finally {
      cliState.basePath = previousBasePath;
      removeTempDir(root);
    }
  });
});
