import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';

import { load } from 'js-yaml';
import { aroundEach, beforeEach, describe, expect, it } from 'vitest';
import { withCacheEnabled } from '../../../../src/cache';
import { mockHttp } from '../../../providers/mockHttp';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../../util/utils';
import { mcpSession } from '../session';

const tool = 'generate_dataset';
const args = { prompt: 'Discuss {{topic}}', numSamples: 1 };
const dataset = [{ vars: { topic: 'gardening' } }];
const outputs = [
  JSON.stringify({ personas: ['A reader'] }),
  JSON.stringify({ vars: [{ topic: 'gardening' }] }),
];

describe('generating datasets over MCP', () => {
  const session = mcpSession();
  const send = mockHttp('ANTHROPIC_');
  let dir: string;
  aroundEach((run) => withCacheEnabled(false, run));
  beforeEach(() => {
    dir = realpathSync.native(createTempDir());
    const restore = mockProcessEnv({
      ANTHROPIC_API_KEY: 'anthropic-key',
      OPENAI_API_KEY: 'openai-key',
    });
    return () => {
      restore();
      removeTempDir(dir);
    };
  });

  it.each(['advertised', 'typed'])(
    'uses the %s Anthropic selector for both generation stages and saves the dataset',
    async (format) => {
      const provider =
        format === 'advertised'
          ? await session.anthropicExample(tool, 'provider')
          : 'anthropic:messages:claude-sonnet-5';
      for (const text of outputs) {
        send.mockResolvedValueOnce(
          Response.json({
            content: [{ type: 'text', text }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'end_turn',
          }),
        );
      }
      const outputPath = join(dir, 'cases.yaml');
      expect((await session.call(tool, { ...args, provider, outputPath })).dataset).toEqual(
        dataset,
      );
      expect(load(readFileSync(outputPath, 'utf8'))).toEqual({ tests: dataset });
      expect(send).toHaveBeenCalledTimes(2);
      for (const [request] of send.mock.calls) {
        expect(request.url).toBe('https://api.anthropic.com/v1/messages');
        expect((await request.json()).model).toBe('claude-sonnet-5');
      }
    },
  );

  it.each(['gpt-4.1-mini', 'team/served-model:revision-1'])(
    'routes OpenAI chat model %s to both stages',
    async (model) => {
      for (const content of outputs) {
        send.mockResolvedValueOnce(
          Response.json({ choices: [{ message: { role: 'assistant', content } }] }),
        );
      }
      expect(
        (await session.call(tool, { ...args, provider: 'openai:chat:' + model })).dataset,
      ).toEqual(dataset);
      expect(send).toHaveBeenCalledTimes(2);
      for (const [request] of send.mock.calls) {
        expect(request.url).toBe('https://api.openai.com/v1/chat/completions');
        expect((await request.json()).model).toBe(model);
      }
    },
  );

  it('rejects an empty model and a traversing output path before provider calls or writes', async () => {
    const allowed = join(dir, 'cases.yaml');
    mkdirSync(join(dir, 'nested'));
    writeFileSync(allowed, 'prior dataset');
    expect(await session.error(tool, { ...args, provider: 'anthropic:messages:' })).toContain(
      'Failed to load AI provider',
    );
    const outputPath = [dir, '.', 'nested', '..', 'cases.yaml'].join(sep);
    expect(
      await session.error(tool, {
        ...args,
        provider: 'anthropic:messages:claude-sonnet-5',
        outputPath,
      }),
    ).toContain('Path traversal');
    expect(send).not.toHaveBeenCalled();
    expect(readFileSync(allowed, 'utf8')).toBe('prior dataset');
  });
});
