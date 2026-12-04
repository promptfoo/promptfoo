const { createErrorFirstLoggerModule } = await vi.hoisted(
  async () => import('../../factories/logger'),
);

import { execFileSync } from 'node:child_process';
import fs from 'fs/promises';

import confirm from '@inquirer/confirm';
import editor from '@inquirer/editor';
import input from '@inquirer/input';
import select from '@inquirer/select';
import * as yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readGlobalConfig } from '../../../src/globalConfig/globalConfig';
import { validatePythonPath } from '../../../src/python/pythonUtils';
import { doGenerateRedteam } from '../../../src/redteam/commands/generate';
import { redteamInit, renderRedteamConfig } from '../../../src/redteam/commands/init';
import { type Strategy } from '../../../src/redteam/constants';
import { ProbeLimitExceededError } from '../../../src/redteam/types';

import type { RedteamFileConfig } from '../../../src/redteam/types';

vi.mock('fs/promises');
vi.mock('@inquirer/confirm');
vi.mock('@inquirer/editor');
vi.mock('@inquirer/input');
vi.mock('@inquirer/select');
vi.mock('../../../src/globalConfig/accounts', () => ({
  getUserEmail: vi.fn(),
  setUserEmail: vi.fn(),
}));
vi.mock('../../../src/globalConfig/globalConfig', () => ({
  readGlobalConfig: vi.fn(),
  writeGlobalConfigPartial: vi.fn(),
}));
vi.mock('../../../src/logger', () => createErrorFirstLoggerModule());
vi.mock('../../../src/redteam/commands/generate', () => ({
  doGenerateRedteam: vi.fn(),
}));
vi.mock('../../../src/telemetry', () => ({
  default: {
    record: vi.fn(),
    saveConsent: vi.fn(),
  },
}));

describe('renderRedteamConfig', () => {
  it('should generate valid YAML that conforms to RedteamFileConfig', () => {
    const input = {
      purpose: 'Test chatbot security',
      numTests: 5,
      plugins: [{ id: 'rbac', numTests: 2 }],
      strategies: ['prompt-injection'] as Strategy[],
      prompts: ['Hello {{prompt}}'],
      providers: ['openai:gpt-4'],
      descriptions: {
        'math-prompt': 'Basic prompt injection test',
        rbac: 'Basic RBAC test',
      },
    };

    const renderedConfig = renderRedteamConfig(input);
    expect(renderedConfig).toBeDefined();

    const parsedConfig = yaml.load(renderedConfig) as {
      description: string;
      prompts: string[];
      targets: string[];
      redteam: RedteamFileConfig;
    };

    expect(parsedConfig.redteam.purpose).toBe(input.purpose);
    expect(parsedConfig.redteam.numTests).toBe(input.numTests);
    expect(parsedConfig.redteam.plugins).toHaveLength(1);
    expect(parsedConfig.redteam.plugins?.[0]).toMatchObject({
      id: 'rbac',
      numTests: 2,
    });
  });

  it('should handle minimal configuration', () => {
    const input = {
      purpose: 'Basic test',
      numTests: 1,
      plugins: [],
      strategies: [],
      prompts: [],
      providers: [],
      descriptions: {},
    };

    const renderedConfig = renderRedteamConfig(input);
    const parsedConfig = yaml.load(renderedConfig) as {
      redteam: RedteamFileConfig;
    };

    expect(parsedConfig.redteam.purpose).toBe(input.purpose);
    expect(parsedConfig.redteam.numTests).toBe(input.numTests);
    expect(parsedConfig.redteam.plugins || []).toEqual([]);
    expect(parsedConfig.redteam.strategies || []).toEqual([]);
  });

  it('should include all provided plugins and strategies', () => {
    const input = {
      purpose: 'Test all plugins',
      numTests: 3,
      plugins: [
        { id: 'prompt-injection', numTests: 1 },
        { id: 'policy', numTests: 2 },
      ],
      strategies: ['basic', 'jailbreak'] as Strategy[],
      prompts: ['Test {{prompt}}'],
      providers: ['openai:gpt-4'],
      descriptions: {
        'basic-injection': 'Basic test',
        'advanced-injection': 'Advanced test',
      },
    };

    const renderedConfig = renderRedteamConfig(input);
    const parsedConfig = yaml.load(renderedConfig) as {
      redteam: RedteamFileConfig;
    };

    expect(parsedConfig.redteam.plugins).toHaveLength(2);
    expect(parsedConfig.redteam.strategies).toHaveLength(2);
    expect(parsedConfig.redteam.plugins).toEqual(
      expect.arrayContaining([
        { id: 'prompt-injection', numTests: 1 },
        { id: 'policy', numTests: 2 },
      ]),
    );
    expect(parsedConfig.redteam.strategies).toEqual(expect.arrayContaining(['basic', 'jailbreak']));
  });

  it('should handle custom provider configuration', () => {
    const input = {
      purpose: 'Test custom provider',
      numTests: 1,
      plugins: [],
      strategies: [],
      prompts: ['Test'],
      providers: [
        {
          id: 'custom-provider',
          label: 'Custom API: preview\n# generated target',
          config: {
            apiKey: '{{CUSTOM_API_KEY}}',
            baseUrl: 'https://api.custom.com',
          },
        },
      ],
      descriptions: {},
    };

    const renderedConfig = renderRedteamConfig(input);
    const parsedConfig = yaml.load(renderedConfig) as {
      targets: Array<{
        id: string;
        label: string;
        config: Record<string, string>;
      }>;
    };

    expect(parsedConfig.targets).toBeDefined();
    expect(parsedConfig.targets[0]).toMatchObject({
      id: 'custom-provider',
      label: 'Custom API: preview\n# generated target',
      config: {
        apiKey: '{{CUSTOM_API_KEY}}',
        baseUrl: 'https://api.custom.com',
      },
    });
  });

  it('serializes YAML-significant custom provider labels', () => {
    const renderedConfig = renderRedteamConfig({
      purpose: 'Test custom provider',
      numTests: 1,
      plugins: [],
      strategies: [],
      prompts: ['Test'],
      providers: [{ id: 'custom-provider', label: 'Custom: API #1', config: {} }],
      descriptions: {},
    });

    const parsedConfig = yaml.load(renderedConfig) as {
      targets: Array<{ label: string }>;
    };

    expect(parsedConfig.targets[0].label).toBe('Custom: API #1');
  });
});

describe('redteamInit', () => {
  let originalExitCode: number | string | null | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'clear').mockImplementation(() => {});
    originalExitCode = process.exitCode;
    process.exitCode = 0;

    vi.mocked(input).mockResolvedValue('target');
    vi.mocked(select)
      .mockReset()
      .mockResolvedValueOnce('prompt_model_chatbot')
      .mockResolvedValueOnce('now')
      .mockResolvedValueOnce('openai:gpt-5.6')
      .mockResolvedValueOnce('default')
      .mockResolvedValueOnce('default');
    vi.mocked(editor).mockReset().mockResolvedValue('User query: {{prompt}}');
    vi.mocked(confirm).mockResolvedValue(true);
    vi.mocked(readGlobalConfig).mockReturnValue({ hasHarmfulRedteamConsent: true } as any);
    vi.mocked(fs.writeFile).mockResolvedValue(undefined);
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it('keeps validating edited prompts until one includes an injectable variable', async () => {
    vi.mocked(editor)
      .mockResolvedValueOnce('First prompt without a variable')
      .mockResolvedValueOnce('Second prompt without a variable')
      .mockResolvedValueOnce('User query: {{- question -}}');
    vi.mocked(confirm).mockResolvedValue(false);

    await redteamInit(undefined);

    expect(editor).toHaveBeenCalledTimes(3);
    expect(editor).toHaveBeenNthCalledWith(2, {
      message: 'Enter the prompt you want to test against:',
      default: 'First prompt without a variable',
    });
    expect(editor).toHaveBeenNthCalledWith(3, {
      message: 'Enter the prompt you want to test against:',
      default: 'Second prompt without a variable',
    });
    const config = yaml.load(vi.mocked(fs.writeFile).mock.calls[0][1] as string) as {
      prompts: string[];
    };
    expect(config.prompts).toEqual(['User query: {{- question -}}']);
  });

  it('removes the instructional note before validating every edit', async () => {
    const note =
      'NOTE: your prompt must include one or more injectable variables like {{prompt}} or {{name}} as a placeholder for user input (REMOVE THIS LINE)';
    vi.mocked(editor)
      .mockResolvedValueOnce('No variable')
      .mockResolvedValueOnce(note)
      .mockResolvedValueOnce(`User query: {{question}}\n${note}`);
    vi.mocked(confirm).mockResolvedValue(false);

    await redteamInit(undefined);

    expect(editor).toHaveBeenCalledTimes(3);
    const config = yaml.load(vi.mocked(fs.writeFile).mock.calls[0][1] as string) as {
      prompts: string[];
    };
    expect(config.prompts).toEqual(['User query: {{question}}\n']);
  });

  it('accepts an external prompt reference when retrying the editor', async () => {
    vi.mocked(editor)
      .mockResolvedValueOnce('No variable')
      .mockResolvedValueOnce('file:///tmp/prompt.json\n');
    vi.mocked(confirm).mockResolvedValue(false);

    await redteamInit(undefined);

    expect(editor).toHaveBeenCalledTimes(2);
    const config = yaml.load(vi.mocked(fs.writeFile).mock.calls[0][1] as string) as {
      prompts: string[];
    };
    expect(config.prompts).toEqual(['file:///tmp/prompt.json']);
  });

  it('propagates editor cancellation after repeated invalid prompts without writing a config', async () => {
    const cancellation = new Error('User cancelled the editor');
    vi.mocked(editor)
      .mockResolvedValueOnce('First invalid prompt')
      .mockResolvedValueOnce('Second invalid prompt')
      .mockRejectedValueOnce(cancellation);

    await expect(redteamInit(undefined)).rejects.toBe(cancellation);

    expect(editor).toHaveBeenCalledTimes(3);
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(doGenerateRedteam).not.toHaveBeenCalled();
  });

  it('should treat probe-limit exhaustion as an expected CLI failure', async () => {
    vi.mocked(doGenerateRedteam).mockRejectedValueOnce(new ProbeLimitExceededError(100, 100));

    await expect(redteamInit(undefined)).resolves.toBeUndefined();

    expect(process.exitCode).toBe(1);
  });

  it('offers current OpenAI, AI Studio, and Vertex targets', async () => {
    await redteamInit(undefined);

    const modelPrompt = vi
      .mocked(select)
      .mock.calls.find(([options]) => options.message.includes('Choose a model to target'));

    expect(modelPrompt?.[0].choices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: 'openai:gpt-6.2-sol' }),
        expect.objectContaining({ value: 'openai:gpt-6.2-astra' }),
        expect.objectContaining({ value: 'google:gemini-4-argon' }),
        expect.objectContaining({ value: 'google:gemini-4-hydrogen' }),
        expect.objectContaining({ value: 'google:gemini-3.8-flash' }),
        expect.objectContaining({ value: 'google:gemini-3.7-flash' }),
        expect.objectContaining({ value: 'google:gemini-3.6-flash' }),
        expect.objectContaining({ value: 'google:gemini-3.5-flash-lite' }),
        expect.objectContaining({ value: 'vertex:gemini-4-argon' }),
        expect.objectContaining({ value: 'vertex:gemini-4-hydrogen' }),
        expect.objectContaining({ value: 'vertex:gemini-3.8-flash' }),
        expect.objectContaining({ value: 'vertex:gemini-3.7-flash' }),
        expect.objectContaining({ value: 'vertex:gemini-3.6-flash' }),
        expect.objectContaining({ value: 'vertex:gemini-3.5-flash-lite' }),
        expect.objectContaining({ value: 'vertex:gemini-3.1-pro-preview' }),
      ]),
    );
    expect(modelPrompt?.[0].choices).not.toContainEqual(
      expect.objectContaining({ value: 'vertex:gemini-2.5-pro' }),
    );
  });

  it('writes a syntactically valid Python custom provider template', async () => {
    vi.mocked(input).mockReset().mockResolvedValueOnce('target').mockResolvedValueOnce('purpose');
    vi.mocked(select)
      .mockReset()
      .mockResolvedValueOnce('agent')
      .mockResolvedValueOnce('default')
      .mockResolvedValueOnce('default');

    await redteamInit(undefined);

    const chatProvider = vi
      .mocked(fs.writeFile)
      .mock.calls.find(([path]) => path === 'chat.py')?.[1] as string;
    expect(chatProvider).toContain("urllib.parse.urlparse('https://example.com/api/chat')");
    const python = await validatePythonPath('python', false);
    execFileSync(
      python,
      ['-c', 'import ast, sys; ast.parse(sys.stdin.read(), filename="chat.py")'],
      {
        input: chatProvider,
        encoding: 'utf8',
      },
    );
  });

  it.each([
    'vertex:gemini-4-argon',
    'vertex:gemini-4-hydrogen',
    'vertex:gemini-3.8-flash',
    'vertex:gemini-3.7-flash',
    'vertex:gemini-3.6-flash',
    'vertex:gemini-3.5-flash-lite',
    'vertex:gemini-3.1-pro-preview',
  ])('configures the global Vertex region for %s', async (modelName) => {
    vi.mocked(select)
      .mockReset()
      .mockResolvedValueOnce('prompt_model_chatbot')
      .mockResolvedValueOnce('now')
      .mockResolvedValueOnce(modelName)
      .mockResolvedValueOnce('default')
      .mockResolvedValueOnce('default');

    await redteamInit(undefined);

    const config = yaml.load(vi.mocked(fs.writeFile).mock.calls[0][1] as string) as {
      targets: Array<{ id: string; config: { region: string } }>;
    };

    expect(config.targets[0]).toMatchObject({ id: modelName, config: { region: 'global' } });
  });

  it('offers supported Anthropic targets instead of retired Opus 4.1', async () => {
    vi.mocked(confirm).mockResolvedValue(false);

    await redteamInit(undefined);

    const providerPrompt = vi
      .mocked(select)
      .mock.calls.find(([options]) => options.message === 'Choose a model to target:');
    const choices = providerPrompt?.[0].choices as Array<{ value: string }>;

    expect(choices).toEqual(
      expect.arrayContaining([
        { name: 'anthropic:claude-opus-4-6', value: 'anthropic:messages:claude-opus-4-6' },
      ]),
    );
    expect(choices.map((choice) => choice.value)).not.toContain(
      'anthropic:messages:claude-opus-4-1-20250805',
    );
  });
});
