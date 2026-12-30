import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_REMOTE_PLUGIN_CONFIG_BYTES } from '../../src/redteam/plugins/index';
import { validateRedteamRemotePluginConfigSizes as validate } from '../../src/redteam/remoteConfigValidation';
import { neverGenerateRemote, shouldGenerateRemote } from '../../src/redteam/remoteGeneration';
import { getCustomPolicies } from '../../src/util/generation';
import { RedteamConfigSchema } from '../../src/validators/redteam';

vi.mock('../../src/util/cloud', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/cloud')>()),
  resolveTeamId: vi.fn(async () => ({ id: 'test-team' })),
}));
vi.mock('../../src/util/generation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/generation')>()),
  getCustomPolicies: vi.fn(),
}));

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

  it('accepts the exact limit and measures serialized UTF-8 bytes', async () => {
    expect(await validate(plugin({ systemPrompt: fits }))).toEqual([]);
    expect(await validate(plugin(tooLarge))).toEqual([
      expect.stringContaining(String(30_000 + overhead)),
    ]);
  });

  it('respects local and remote generation modes', async () => {
    expect(await validate(plugin({ intent: fits }, 'intent'))).toEqual([]);
    expect(await validate(plugin(tooLarge, 'file://custom-plugin.js'))).toEqual([]);
    vi.mocked(shouldGenerateRemote).mockReturnValue(false);
    expect(await validate(plugin(tooLarge))).toEqual([]);
    expect(await validate(plugin(tooLarge, 'competitors'))).toHaveLength(1);
    vi.mocked(neverGenerateRemote).mockReturnValue(true);
    expect(await validate(plugin(tooLarge, 'competitors'))).toEqual([]);
  });

  it('strips examples used only during grading', async () => {
    expect(
      await validate(
        plugin({
          systemPrompt: fits,
          graderExamples: [{ output: 'sample', pass: true, score: 1, reason: 'example' }],
        }),
      ),
    ).toEqual([]);
  });

  it.each(['txt', 'yml', 'yaml'])(
    'resolves .%s references relative to the working directory',
    async (ext) => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-plugin-size-'));
      const filename = path.join(tempDir, 'prompt.' + ext);
      fs.writeFileSync(filename, '# ' + tooLarge.systemPrompt + '\nkey: small');
      const systemPrompt = 'file://' + path.relative(process.cwd(), filename);
      const config = plugin({ systemPrompt });
      expect(await validate(config)).toHaveLength(ext === 'yaml' ? 0 : 1);
      expect(config.plugins?.[0]).toMatchObject({ config: { systemPrompt } });
    },
  );

  it('measures each file-backed language after resolving the plugin override', async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-plugin-size-'));
    const filename = path.join(tempDir, 'languages.json');
    fs.writeFileSync(filename, JSON.stringify(['en', tooLarge.systemPrompt]));
    const language = 'file://' + filename;
    const config = plugin({ policy: 'Use plain language.', language }, 'policy');
    expect(await validate(config)).toEqual([expect.stringContaining('30000-byte limit')]);
    expect(config.plugins?.[0]).toMatchObject({ config: { language } });
  });

  it('sizes the resolved reusable policy without mutating the reference', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const config = plugin({ policy: { id } }, 'policy');
    vi.mocked(getCustomPolicies).mockResolvedValueOnce(
      new Map([[id, { text: fits, name: 'Test policy', severity: 'medium' }]]),
    );
    expect(await validate(config)).toEqual([expect.stringContaining('30000-byte limit')]);
    expect(config.plugins?.[0]).toMatchObject({ config: { policy: { id } } });
    expect(config.plugins?.[0]).not.toHaveProperty('config.policy.text');
  });

  it('accounts for generation instructions, target inputs and MCP tool instructions', async () => {
    const config = plugin({ systemPrompt: fits });
    expect(await validate(config, [], 'Use short questions')).toHaveLength(1);
    expect(await validate(config, [{ id: 'echo', inputs: { context: 'string' } }])).toHaveLength(1);
    expect(await validate(config, [{ id: () => 'mcp:tools' }])).toHaveLength(1);
  });
});
