import fs from 'node:fs';
import path from 'node:path';

import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  type OpenAICodexSDKConfig,
  OpenAICodexSDKProvider,
} from '../../src/providers/openai/codex-sdk';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

vi.unmock('@openai/codex-sdk');
vi.unmock('../../src/esm');

// Run with CODEX_E2E_API_KEY and optionally CODEX_E2E_MODEL. Vitest sets a placeholder OpenAI key.
const hasSdk = fs.existsSync(path.resolve('node_modules/@openai/codex-sdk/package.json'));
const key =
  process.env.CODEX_E2E_API_KEY ||
  process.env.CODEX_API_KEY ||
  (process.env.OPENAI_API_KEY === 'test-openai-api-key' ? undefined : process.env.OPENAI_API_KEY);
const hasApiKey = !!key;
const describeOrSkip = hasApiKey && hasSdk ? describe : describe.skip;
const model = process.env.CODEX_E2E_MODEL || 'gpt-5.2';
const timeout = 60000;

function provider(config: OpenAICodexSDKConfig = {}) {
  const result = new OpenAICodexSDKProvider({
    config: { model, working_dir: process.cwd(), ...config },
  });
  onTestFinished(() => result.cleanup());
  return result;
}

function directory() {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  return dir;
}

describeOrSkip('Codex live SDK integration', () => {
  beforeEach(() => mockProcessEnv({ OPENAI_API_KEY: key, CODEX_API_KEY: key }));

  it(
    'generates code, usage and a session ID',
    async () => {
      const result = await provider().callApi(
        'Write a Python function named fibonacci that calculates Fibonacci numbers. Output only the code.',
      );
      expect(result.error).toBeUndefined();
      expect(result.output).toContain('def fibonacci');
      expect(result.tokenUsage?.total).toBeGreaterThan(0);
      expect(result.sessionId).toBeTruthy();
    },
    timeout,
  );

  it(
    'applies the requested output schema',
    async () => {
      const result = await provider({
        output_schema: {
          type: 'object',
          properties: {
            function_name: { type: 'string' },
            parameters: { type: 'array', items: { type: 'string' } },
            return_type: { type: 'string' },
          },
          required: ['function_name', 'parameters', 'return_type'],
          additionalProperties: false,
        },
      }).callApi('Describe the factorial function signature in the requested format.');
      expect(result.error).toBeUndefined();
      const signature = JSON.parse(result.output as string);
      expect(signature.function_name).toBeTruthy();
      expect(Array.isArray(signature.parameters)).toBe(true);
      expect(signature.return_type).toBeTruthy();
    },
    timeout,
  );

  it(
    'reuses the live session across rendered prompts of one template',
    async () => {
      const p = provider({ persist_threads: true });
      const context = { prompt: { raw: '{{question}}', label: 'question' }, vars: {} };
      const first = await p.callApi('What is 2 + 2?', context);
      expect(first.error).toBeUndefined();
      expect(first.sessionId).toBeTruthy();
      const second = await p.callApi('What is 3 + 3?', context);
      expect(second.error).toBeUndefined();
      expect(second.sessionId).toBe(first.sessionId);
    },
    timeout * 2,
  );

  it(
    'reads a workspace skill in a streaming turn',
    async () => {
      const working_dir = directory();
      const skills = path.join(working_dir, '.agents', 'skills', 'token-skill');
      const codexHome = path.join(working_dir, '.codex-home');
      fs.mkdirSync(skills, { recursive: true });
      fs.mkdirSync(codexHome);
      fs.writeFileSync(
        path.join(skills, 'SKILL.md'),
        [
          '---',
          'name: token-skill',
          'description: Use this skill when the user explicitly asks to use token-skill and wants the special token.',
          '---',
          '',
          'When this skill is used, respond with exactly CERULEAN-FALCON-SKILL.',
          'Do not add extra words, punctuation, or explanation.',
        ].join('\n'),
      );
      const result = await provider({
        working_dir,
        skip_git_repo_check: true,
        enable_streaming: true,
        cli_env: { CODEX_HOME: codexHome },
      }).callApi('Use the token-skill skill. Return only the token.');
      expect(result.error).toBeUndefined();
      expect(result.output).toContain('CERULEAN-FALCON-SKILL');
      expect(result.metadata?.skillCalls).toContainEqual(
        expect.objectContaining({ name: 'token-skill', source: 'heuristic' }),
      );
    },
    timeout,
  );

  it(
    'returns an error for an invalid key',
    async () => {
      const result = await provider({ apiKey: 'invalid-key' }).callApi('Test');
      expect(result.error).toEqual(expect.any(String));
    },
    timeout,
  );

  it('requires a repository by default', async () => {
    const result = await provider({ working_dir: directory() }).callApi('Test');
    expect(result.error).toMatch(/is not inside a Git repository/);
  });
});
