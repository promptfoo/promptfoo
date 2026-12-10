import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import telemetry from '../../src/telemetry';
import { createMockProvider } from '../factories/provider';
import { evaluateSuite, toPrompt } from './helpers';

beforeAll(() => runDbMigrations());
afterEach(() => vi.restoreAllMocks());

async function runAndReload(label: unknown) {
  const provider = createMockProvider({
    label: label as string,
    response: { output: 'Hello world' },
  });
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [toPrompt('Hello {{name}}')],
    tests: [{ vars: { name: 'world' }, assert: [{ type: 'contains', value: 'world' }] }],
  });
  expect(provider.callApi).toHaveBeenCalledOnce();
  expect(record.getStats().successes).toBe(1);
  const saved = await Eval.findById(record.id);
  // Duration is persisted during finalization, after telemetry.
  expect(saved?.durationMs).toEqual(expect.any(Number));
}

it.each([2.5, 3, true, { name: 'not-a-string' }, 'My Example Target'])(
  'saves results and records telemetry for label %j',
  async (label) => {
    const events = vi.spyOn(telemetry, 'record');
    await runAndReload(label);
    expect(events).toHaveBeenCalledWith(
      'eval_ran',
      expect.objectContaining({
        numPasses: 1,
        usesExampleProvider: label === 'My Example Target',
      }),
    );
  },
);

it('still saves completed results if evaluation telemetry throws', async () => {
  const events = vi.spyOn(telemetry, 'record').mockImplementation((event) => {
    if (event === 'eval_ran') {
      throw new Error('telemetry fixture failure');
    }
  });
  await runAndReload('label');
  expect(events).toHaveBeenCalledWith('eval_ran', expect.any(Object));
});
