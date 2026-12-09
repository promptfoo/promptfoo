import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import readline from 'readline';

import { afterEach, expect, it, vi } from 'vitest';
import { promptUser, promptYesNo } from '../../src/util/readline';

afterEach(() => vi.restoreAllMocks());

function stubReadline(answer?: string) {
  const rl = Object.assign(new EventEmitter(), {
    close: vi.fn(),
    question: vi.fn((_text: string, respond: (answer: string) => void) => {
      if (answer !== undefined) {
        respond(answer);
      }
    }),
  });
  vi.spyOn(readline, 'createInterface').mockReturnValue(rl as unknown as readline.Interface);
  return rl;
}

it('asks on stdin/stdout and closes the interface after receiving the answer', async () => {
  const rl = stubReadline('  Paris  ');
  await expect(promptUser('City?')).resolves.toBe('  Paris  ');
  expect(readline.createInterface).toHaveBeenCalledWith(
    expect.objectContaining({ input: process.stdin, output: process.stdout }),
  );
  expect(rl.question.mock.calls[0][0]).toBe('City?');
  expect(rl.close).toHaveBeenCalledOnce();
});

it('rejects and closes the interface on an input error', async () => {
  const rl = stubReadline();
  const error = new Error('Input failed');
  const answer = promptUser('City?');
  rl.emit('error', error);
  await expect(answer).rejects.toBe(error);
  expect(rl.close).toHaveBeenCalledOnce();
});

it('propagates interface creation failures', async () => {
  const error = new Error('Creation failed');
  vi.spyOn(readline, 'createInterface').mockImplementation(() => {
    throw error;
  });
  await expect(promptUser('City?')).rejects.toBe(error);
});

it.each([
  [undefined, 'y', true],
  [true, 'n', false],
  [false, '  YeS  ', true],
  [true, '  nO  ', false],
  [undefined, '', false],
  [true, '', true],
  [false, 'maybe', false],
  [true, 'maybe', true],
] as const)('prompts with default %s and interprets %j', async (defaultYes, answer, expected) => {
  const rl = stubReadline(answer);
  await expect(promptYesNo('Continue?', defaultYes)).resolves.toBe(expected);
  expect(rl.question.mock.calls[0][0]).toBe(defaultYes ? 'Continue? (Y/n): ' : 'Continue? (y/N): ');
});

it.each(['', 'unfinished'])(
  'rejects incomplete input %j and subsequent questions after EOF',
  async (line) => {
    const input = new PassThrough();
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin);
    const pending = promptUser('City?');
    input.end(line);
    await expect(pending).rejects.toThrow('Input closed before an answer was received');
    await expect(promptUser('Again?')).rejects.toThrow(
      'Input closed before an answer was received',
    );
    expect(input.listenerCount('data')).toBe(0);
  },
);
