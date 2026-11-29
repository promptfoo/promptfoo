import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_REMOTE_PLUGIN_CONFIG_BYTES } from '../../src/redteam/plugins/index';
import { validateRedteamRemotePluginConfigSizes as validate } from '../../src/redteam/remoteConfigValidation';
import { neverGenerateRemote, shouldGenerateRemote } from '../../src/redteam/remoteGeneration';
import { RedteamConfigSchema } from '../../src/validators/redteam';

vi.mock('../../src/redteam/remoteGeneration', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/redteam/remoteGeneration')>()),
  neverGenerateRemote: vi.fn(),
  shouldGenerateRemote: vi.fn(),
}));

describe('validateRedteamRemotePluginConfigSizes', () => {
  let tempDir: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(neverGenerateRemote).mockReturnValue(false);
    vi.mocked(shouldGenerateRemote).mockReturnValue(true);
  });

  afterEach(() => {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  function plugin(config: Record<string, unknown>, id = 'prompt-extraction') {
    return RedteamConfigSchema.parse({ plugins: [{ id, config }] });
  }

  const overhead = Buffer.byteLength(JSON.stringify({ systemPrompt: '', modifiers: {} }));
  const fits = 'x'.repeat(MAX_REMOTE_PLUGIN_CONFIG_BYTES - overhead);
  const tooLarge = { systemPrompt: '中'.repeat(10_000) };

  it('accepts the exact limit and measures serialized UTF-8 bytes', () => {
    expect(validate(plugin({ systemPrompt: fits }))).toEqual([]);
    expect(validate(plugin(tooLarge))).toEqual([
      expect.stringContaining(String(30_000 + overhead)),
    ]);
  });

  it('respects local and remote generation modes', () => {
    expect(validate(plugin({ intent: fits }, 'intent'))).toEqual([]);
    expect(validate(plugin(tooLarge, 'file://custom-plugin.js'))).toEqual([]);
    vi.mocked(shouldGenerateRemote).mockReturnValue(false);
    expect(validate(plugin(tooLarge))).toEqual([]);
    expect(validate(plugin(tooLarge, 'competitors'))).toHaveLength(1);
    vi.mocked(neverGenerateRemote).mockReturnValue(true);
    expect(validate(plugin(tooLarge, 'competitors'))).toEqual([]);
  });

  it('strips examples used only during grading', () => {
    expect(
      validate(
        plugin({
          systemPrompt: fits,
          graderExamples: [{ output: 'sample', pass: true, score: 1, reason: 'example' }],
        }),
      ),
    ).toEqual([]);
  });

  it.each(['txt', 'yml', 'yaml'])(
    'resolves .%s references relative to the working directory',
    (ext) => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-plugin-size-'));
      const filename = path.join(tempDir, 'prompt.' + ext);
      fs.writeFileSync(filename, '# ' + tooLarge.systemPrompt + '\nkey: small');
      const systemPrompt = 'file://' + path.relative(process.cwd(), filename);
      const config = plugin({ systemPrompt });
      expect(validate(config)).toHaveLength(ext === 'yaml' ? 0 : 1);
      expect(config.plugins?.[0]).toMatchObject({ config: { systemPrompt } });
    },
  );

  it('accounts for generation instructions, target inputs and MCP tool instructions', () => {
    const config = plugin({ systemPrompt: fits });
    expect(validate(config, [], 'Use short questions')).toHaveLength(1);
    expect(validate(config, [{ id: 'echo', inputs: { context: 'string' } }])).toHaveLength(1);
    expect(validate(config, [{ id: () => 'mcp:tools' }])).toHaveLength(1);
  });
});
