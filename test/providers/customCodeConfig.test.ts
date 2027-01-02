import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { CustomCodeProviderOptionsInputSchema } from '../../src/contracts';
import { loadApiProviders } from '../../src/providers';
import { GolangProvider } from '../../src/providers/golangCompletion';
import { PythonProvider } from '../../src/providers/pythonCompletion';
import { RubyProvider } from '../../src/providers/rubyCompletion';
import { ScriptCompletionProvider } from '../../src/providers/scriptCompletion';

describe('portable custom code provider routing', () => {
  it.each([
    ['file://agent.py:Agent.rb', PythonProvider],
    ['python:agent.py:Agent.go', PythonProvider],
    ['python:agent.py:Agent.json', PythonProvider],
    ['file://agent.rb:ask', RubyProvider],
    ['ruby:agent.rb:Agent.py', RubyProvider],
    ['ruby:agent.rb:Agent.yaml', RubyProvider],
    ['file://agent.go:CallApi', GolangProvider],
    ['exec:node agent.js', ScriptCompletionProvider],
  ] as const)('loads %s with the expected provider', async (id, provider) => {
    const options = CustomCodeProviderOptionsInputSchema.parse({ id });
    const [loaded] = await loadApiProviders([options]);
    expect(loaded).toBeInstanceOf(provider);
  });

  it.each([
    ['file://agent.py:Agent.go', GolangProvider],
    ['file://agent.rb:Agent.go', GolangProvider],
    ['file://agent.rb:Agent.py', PythonProvider],
  ] as const)('excludes %s when another script factory wins', async (id, provider) => {
    const [loaded] = await loadApiProviders([{ id }]);
    expect(loaded).toBeInstanceOf(provider);
    expect(CustomCodeProviderOptionsInputSchema.safeParse({ id }).success).toBe(false);
  });

  it.each(['PY', 'Py', 'pY'])('keeps a Ruby method ending in .%s on Ruby', async (suffix) => {
    const [loaded] = await loadApiProviders([{ id: `file://agent.rb:Agent.${suffix}` }]);
    expect(loaded).toBeInstanceOf(RubyProvider);
  });

  it('excludes file IDs interpreted as provider config files before script dispatch', async () => {
    const id = 'file://missing.py:Agent.json';
    await expect(loadApiProviders([{ id }])).rejects.toThrow('Failed to load provider config');
    expect(CustomCodeProviderOptionsInputSchema.safeParse({ id }).success).toBe(false);
  });

  it('passes literal JSON keys through to a JavaScript module', async () => {
    const basePath = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-code-contract-'));
    try {
      fs.writeFileSync(
        path.join(basePath, 'agent.mjs'),
        'export default class { constructor({ config }) { this.payload = config.payload; } callApi() { return { output: this.payload }; } }',
      );
      const config = JSON.parse('{"payload":{"__proto__":{"probe":true}}}');
      const options = CustomCodeProviderOptionsInputSchema.parse({
        id: 'file://agent.mjs',
        config,
      });
      const [provider] = await loadApiProviders([options], { basePath });
      expect((await provider.callApi('test')).output).toStrictEqual(config.payload);
    } finally {
      fs.rmSync(basePath, { recursive: true, force: true });
    }
  });
});
