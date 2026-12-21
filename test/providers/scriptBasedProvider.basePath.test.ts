import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';
import { loadApiProviders } from '../../src/providers/index';
import { PythonProvider } from '../../src/providers/pythonCompletion';

it('matches provider scripts against options.config.basePath instead of the suite basePath', async () => {
  const providerDir = await mkdtemp(path.join(tmpdir(), 'provider-config-'));
  const suiteDir = await mkdtemp(path.join(tmpdir(), 'suite-config-'));
  let provider: PythonProvider | undefined;
  try {
    await writeFile(
      path.join(providerDir, 'provider#1.py'),
      'def call_api(prompt, options, context):\n    return {"output": prompt}\n',
    );
    const [loaded] = await loadApiProviders(
      [{ id: 'file://provider#1.py', config: { basePath: providerDir } }],
      { basePath: suiteDir },
    );
    provider = loaded as PythonProvider;
    expect(provider).toBeInstanceOf(PythonProvider);
    expect(provider.id()).toContain('provider#1.py');
    await expect(provider.callApi('ping')).resolves.toMatchObject({ output: 'ping' });
  } finally {
    await provider?.shutdown();
    await rm(providerDir, { recursive: true, force: true });
    await rm(suiteDir, { recursive: true, force: true });
  }
});
