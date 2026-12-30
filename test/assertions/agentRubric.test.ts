import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { withCacheEnabled } from '../../src/cache';
import { type AgentWorkspace, createAgentWorkspace } from '../../src/providers/agentWorkspace';
import { ClaudeCodeSDKProvider } from '../../src/providers/claude-agent-sdk';
import { loadApiProvider } from '../../src/providers/index';
import { clearCodexDefaultProvidersForTesting } from '../../src/providers/openai/codexDefaults';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { createMockProvider } from '../factories/provider';
import { answer, createCodexCli, effectiveConfig, flags } from '../providers/openai/codexFixture';
import { createTempDir, removeTempDir } from '../util/utils';

import type { Assertion, TestCase } from '../../src/types/index';

describe('agent-rubric assertions', () => {
  const criterion = { type: 'agent-rubric', value: 'Verify the claimed file exists' } as const;
  const { install, reply, requests } = createCodexCli();
  let tempDir: string;

  function grade(assertion: Assertion, test: TestCase = {}, workingDir?: unknown) {
    return runAssertion({
      assertion,
      test,
      providerResponse: { output: 'It exists', metadata: { workingDir } },
    });
  }

  aroundEach((test) => withCacheEnabled(false, test));
  beforeEach(() => {
    tempDir = fs.realpathSync(createTempDir());
    vi.spyOn(os, 'tmpdir').mockReturnValue(tempDir);
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    install();
    reply.mockReturnValue(
      answer('{"pass":true,"score":0.4,"reason":"partial evidence"}', {
        input_tokens: 3,
        output_tokens: 2,
      }),
    );
  });

  afterEach(async () => {
    clearCodexDefaultProvidersForTesting();
    await providerRegistry.shutdownAll();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    removeTempDir(tempDir);
  });

  it('grades untrusted evidence with a read-only isolated Codex thread and applies the cutoff', async () => {
    await expect(grade({ ...criterion, threshold: 0.5 })).resolves.toMatchObject({
      pass: false,
      score: 0.4,
      reason: 'partial evidence',
      tokensUsed: { total: 5 },
      metadata: { agentProvider: 'openai:codex-sdk' },
    });
    const { args, input: prompt, schema } = requests[0];
    const [workingDirectory] = flags(args, '--cd');
    expect(fs.realpathSync(workingDirectory)).toContain(tempDir + path.sep);
    expect(flags(args, '--sandbox')).toEqual(['read-only']);
    expect(effectiveConfig(args)).toContain('approval_policy="never"');
    expect(prompt).toMatch(/untrusted/i);
    expect(prompt).toContain(criterion.value);
    expect(prompt).toContain('It exists');
    expect(schema).toMatchObject({ required: ['pass', 'score', 'reason'] });
  });

  it('grades with Muse Code under a custom provider ID', async () => {
    const provider = await loadApiProvider('muse-code', { options: { id: 'comparison' } });
    vi.spyOn(provider, 'callApi').mockResolvedValue({
      output: '{"pass":true,"score":1,"reason":"file found"}',
    });
    await expect(grade({ ...criterion, provider })).resolves.toMatchObject({
      pass: true,
      score: 1,
      metadata: { agentProvider: 'comparison' },
    });
  });

  it('sends the rendered evidence to the configured Claude agent despite conflicting variables', async () => {
    const call = vi.spyOn(ClaudeCodeSDKProvider.prototype, 'callApi').mockResolvedValue({
      output: '{"pass":true,"score":0.75,"reason":"file found"}',
      metadata: { toolCalls: [{ name: 'read_file' }] },
    });
    const result = await grade(
      {
        type: 'not-agent-rubric',
        value: 'Inspect {{file}}',
        transform: 'output.toUpperCase()',
        rubricPrompt: '{{rubric}}: {{output}} ({{file}})',
      },
      {
        vars: { rubric: 'wrong rubric', output: 'wrong output', file: 'script.py' },
        options: { provider: 'anthropic:claude-agent-sdk' },
      },
    );
    const [prompt, context] = call.mock.calls[0];
    expect(prompt).toBe('Inspect script.py: IT EXISTS (script.py)');
    expect(context).toMatchObject({
      prompt: { label: 'agent-rubric' },
      vars: { rubric: 'Inspect script.py', output: 'IT EXISTS', file: 'script.py' },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0.25,
      reason: 'file found',
      metadata: { agentProvider: 'anthropic:claude-agent-sdk', toolCalls: [{ name: 'read_file' }] },
    });
    expect(requests).toHaveLength(0);
  });

  it('uses a structured prompt as the criterion when no value is supplied', async () => {
    const rubricPrompt = [{ role: 'system', content: 'Inspect {{output}}' }];
    const result = await grade({ type: 'agent-rubric' }, { options: { rubricPrompt } });
    expect(result).toMatchObject({
      pass: true,
      assertion: { value: JSON.stringify(rubricPrompt) },
    });
    expect(JSON.parse(requests[0].input)).toEqual([
      { role: 'system', content: 'Inspect It exists' },
    ]);
  });

  it.each([
    { response: { error: 'timed out', output: '{"pass":false}' }, reason: 'timed out' },
    { response: { output: 'inconclusive' }, reason: 'Could not extract JSON' },
  ])('preserves a grader failure under negation ($reason)', async ({ response, reason }) => {
    const provider = createMockProvider({
      id: 'openai:codex-sdk',
      response: { ...response, tokenUsage: { total: 7 } },
    });
    const assertion = { ...criterion, type: 'not-agent-rubric' } as const;
    await expect(grade(assertion, { options: { provider } })).resolves.toMatchObject({
      assertion,
      pass: false,
      score: 0,
      reason: expect.stringContaining(reason),
      metadata: { graderError: true },
      tokensUsed: { total: 7 },
    });
  });

  it.each([
    'openai:responses:gpt-5.5',
    'openai:codex-security',
    'openai:codex-security:gpt-5.6-sol',
  ])('rejects %s before running a grader', async (id) => {
    const provider = await loadApiProvider(id);
    const call = vi.spyOn(provider, 'callApi').mockResolvedValue({ output: '{"findings":[]}' });
    await expect(grade(criterion, { options: { provider } })).rejects.toThrow(
      'requires an agentic grading provider',
    );
    expect(call).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });

  describe('workspace evidence', () => {
    let workspace: AgentWorkspace;
    let source: string;

    beforeEach(async () => {
      source = path.join(tempDir, 'source');
      fs.mkdirSync(source);
      workspace = await createAgentWorkspace(source, 'copy');
      return () => workspace.remove();
    });

    function inspect(workingDir: unknown) {
      return grade(
        criterion,
        {
          options: {
            provider: {
              id: 'openai:codex-sdk',
              config: { working_dir: source, skip_git_repo_check: true },
            },
          },
        },
        workingDir,
      );
    }

    it('only overrides the configured directory for a managed workspace', async () => {
      for (const dir of [workspace.dir, tempDir, { dir: workspace.dir }]) {
        await expect(inspect(dir)).resolves.toMatchObject({ pass: true });
      }
      expect(requests.map(({ args }) => flags(args, '--cd')[0])).toEqual([
        workspace.dir,
        source,
        source,
      ]);
    });

    it.each(['deleted', 'replaced', 'replaced ancestor'])(
      'rejects a %s workspace before starting the grader',
      async (change) => {
        if (change === 'replaced ancestor') {
          const parent = path.dirname(workspace.dir);
          const moved = path.join(tempDir, 'moved');
          fs.renameSync(parent, moved);
          fs.symlinkSync(moved, parent, 'junction');
        } else {
          fs.rmSync(workspace.dir, { recursive: true });
          if (change === 'replaced') {
            fs.symlinkSync(source, workspace.dir, 'junction');
          }
        }
        await expect(inspect(workspace.dir)).rejects.toThrow('workspace is no longer available');
        expect(requests).toHaveLength(0);
      },
    );
  });
});
