import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { getGradingProvider } from '../../src/matchers/providers';
import { doEval } from '../../src/node/doEval';
import * as cloud from '../../src/util/cloud';
import { resolveConfigs } from '../../src/util/config/load';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-script-'));
afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
  cliState.config = undefined;
});
it('preserves inline cloud aliases and uses only local sources for prompt files and paths', async () => {
  const cloud = {
    basePath: tempDir,
    prompts: { 'Hello {{name}}': 'Greeting' },
    providers: ['echo'],
  };
  const inline = await resolveConfigs({}, {}, undefined, cloud);
  expect(inline.basePath).toBe(process.cwd());
  expect(inline.testSuite.prompts[0]).toMatchObject({ raw: 'Hello {{name}}', label: 'Greeting' });
  const local = path.join(tempDir, 'prompt.txt');
  fs.writeFileSync(local, 'Local prompt');
  const override = await resolveConfigs({ prompts: [local] }, {}, undefined, {
    ...cloud,
    prompts: ['file://ignored.txt'],
  });
  expect(override.testSuite.prompts[0].raw).toBe('Local prompt');
  expect(override.config.metadata?.__promptfoo).toMatchObject({
    inlinePrompts: false,
    cloudOrigin: true,
  });
});

it('keeps path-like text literal even on replay', async () => {
  const raw = 'What is 2 * 2? Return pass/fail. See https://example.invalid/';
  const prompts = [{ id: 'question', label: 'Math', raw }, 'package.json'];
  const { config, testSuite } = await resolveConfigs({}, {}, undefined, {
    providers: ['echo'],
    metadata: { __promptfoo: { inlinePrompts: false } },
    prompts,
  });
  const replay = await resolveConfigs({}, JSON.parse(JSON.stringify(config)));
  await expect(getGradingProvider('text', 'exec:fixture', null)).rejects.toThrow(
    'disabled for cloud configurations',
  );
  for (const suite of [testSuite, replay.testSuite]) {
    expect(suite.prompts).toMatchObject([prompts[0], { raw: 'package.json' }]);
  }
});

it.each([
  { prompts: ['exec:fixture'], providers: ['echo'] },
  { prompts: ['file://fixture.txt'], providers: ['echo'] },
  { prompts: [{ id: './fixture-*', label: 'Named file' }], providers: ['echo'] },
  { prompts: ['Fixture'], providers: ['exec:fixture'] },
])(
  'rejects local prompt or command selection in a fetched eval configuration (case %#)',
  async (config) => {
    vi.spyOn(cloud, 'getEvalConfigFromCloud').mockResolvedValue({
      ...config,
      tests: [{ vars: {} }],
    });
    await expect(
      doEval(
        { config: ['11111111-1111-4111-8111-111111111111'], write: false, share: false },
        {},
        undefined,
        { eventSource: 'mcp' },
      ),
    ).rejects.toThrow('disabled for cloud configurations');
  },
);
