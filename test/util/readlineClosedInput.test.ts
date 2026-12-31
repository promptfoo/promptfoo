import { once } from 'node:events';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promptUser, promptYesNo } from '../../src/util/readline';

describe('prompts on closed input', () => {
  const createInterface = readline.createInterface;
  let input: PassThrough;
  let output: PassThrough;
  let rl: readline.Interface;

  beforeEach(() => {
    input = new PassThrough();
    output = new PassThrough();
    vi.spyOn(readline, 'createInterface').mockImplementation(() => {
      rl = createInterface({ input, output, terminal: false });
      return rl;
    });
  });

  afterEach(() => {
    rl?.close();
    input.destroy();
    output.destroy();
    vi.restoreAllMocks();
  });

  it.each(['eof', 'close'] as const)('settles an unanswered question after %s', async (event) => {
    let outcome: PromiseSettledResult<string> | undefined;
    const pending = promptUser('Answer?').then(
      (value) => {
        outcome = { status: 'fulfilled', value };
      },
      (reason) => {
        outcome = { status: 'rejected', reason };
      },
    );
    const closed = once(rl, 'close');
    if (event === 'eof') {
      input.end();
    } else {
      rl.close();
    }
    await closed;
    // Drain the real readline event and the async function's promise adoption.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(outcome).toMatchObject({
      status: 'rejected',
      reason: new Error('Input closed before an answer was received'),
    });
    await pending;
  });

  it('does not accept a default-yes confirmation when input ends', async () => {
    let outcome: PromiseSettledResult<boolean> | undefined;
    const pending = promptYesNo('Open login page?', true).then(
      (value) => {
        outcome = { status: 'fulfilled', value };
      },
      (reason) => {
        outcome = { status: 'rejected', reason };
      },
    );
    const closed = once(rl, 'close');
    input.end();
    await closed;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(outcome?.status).toBe('rejected');
    await pending;
  });

  it.each(['actual answer', ''])('keeps an answered question successful: %j', async (answer) => {
    const pending = promptUser('Answer?');
    input.end(`${answer}\n`);
    await expect(pending).resolves.toBe(answer);
  });

  it('retains the original input error when closing the interface', async () => {
    const error = new Error('input failed');
    const pending = promptUser('Answer?');
    input.emit('error', error);
    await expect(pending).rejects.toBe(error);
  });
});
