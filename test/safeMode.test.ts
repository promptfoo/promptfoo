import fs from 'node:fs';
import path from 'node:path';

import { beforeEach, expect, it, onTestFinished } from 'vitest';
import { runAssertion } from '../src/assertions/index';
import cliState from '../src/cliState';
import { isSafeMode, SafeModeError } from '../src/util/safeMode';
import { TransformInputType, transform } from '../src/util/transform';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from './util/utils';

import type { Assertion } from '../src/types/index';

const context = { vars: {}, prompt: { id: 'test' } };
const inline = 'output.toUpperCase()';
beforeEach(() => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_SAFE_MODE: undefined }));
});

it.each([
  ['CLI flag', true, 'false', 'false'],
  ['host environment', false, 'yes', 'false'],
  ['suite environment', false, 'false', '1'],
] as const)(
  'enforces %s safe mode despite conflicting settings',
  async (_source, flag, host, suite) => {
    onTestFinished(mockProcessEnv({ PROMPTFOO_SAFE_MODE: host }));
    await cliState.withSafeMode(flag, () =>
      cliState.withEnv({ PROMPTFOO_SAFE_MODE: suite }, async () => {
        await expect(transform(inline, 'test', context)).rejects.toThrow(SafeModeError);
        await expect(
          transform(
            'JSON.stringify(vars)',
            { key: 'value' },
            context,
            true,
            TransformInputType.VARS,
          ),
        ).rejects.toThrow(SafeModeError);
      }),
    );
  },
);

it('isolates overlapping evaluations and preserves an enabled outer scope', async () => {
  const gate = createDeferred<void>();
  const protectedEval = cliState.withSafeMode(true, async () => {
    await gate.promise;
    await cliState.withSafeMode(false, async () => {
      await expect(transform(inline, 'test', context)).rejects.toThrow(SafeModeError);
    });
  });
  await cliState.withSafeMode(false, async () => {
    expect(await transform(inline, 'first', context)).toBe('FIRST');
    gate.resolve();
    await protectedEval;
    expect(await transform(inline, 'second', context)).toBe('SECOND');
  });
  expect(isSafeMode()).toBe(false);
});

function grade(value: Assertion['value'], output = 'correct') {
  return runAssertion({
    assertion: { type: 'javascript', value },
    test: {},
    providerResponse: { output },
  });
}
it('blocks inline assertions while allowing functions and actual file callbacks', async () => {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const file = path.join(dir, 'grader.cjs');
  fs.writeFileSync(file, 'module.exports = output => output === "correct"');
  const code = 'output === "correct"';
  expect((await grade(code)).pass).toBe(true);
  await cliState.withSafeMode(true, async () => {
    const result = await grade(code);
    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.reason).toContain('safe mode');
    expect(result.reason).toContain('file://');
    expect(await transform((output) => String(output) + '!', 'test', context)).toBe('test!');
    const direct = (output: string) => output === 'correct';
    await cliState.withBasePath(dir, async () => {
      for (const callback of [direct, 'file://grader.cjs']) {
        expect((await grade(callback)).pass).toBe(true);
        expect((await grade(callback, 'wrong')).pass).toBe(false);
      }
    });
  });
});
