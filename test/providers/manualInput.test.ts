import editor from '@inquirer/editor';
import input from '@inquirer/input';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManualInputProvider } from '../../src/providers/manualInput';

vi.mock('@inquirer/editor', () => ({ default: vi.fn() }));
vi.mock('@inquirer/input', () => ({ default: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('ManualInputProvider', () => {
  it.each([
    { multiline: false, prompt: input },
    { multiline: true, prompt: editor },
  ])('cancels a pending prompt when multiline is $multiline', async ({ multiline, prompt }) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const controller = new AbortController();
    const reason = new DOMException('Evaluation cancelled', 'AbortError');
    vi.mocked(prompt).mockImplementation((_config, context) => {
      const signal = context?.signal;
      const answer = signal
        ? new Promise<string>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(new Error('Prompt was aborted', { cause: signal.reason })),
              { once: true },
            );
          })
        : Promise.resolve('prompt was not cancelled');
      return Object.assign(answer, { cancel: vi.fn() });
    });

    const pending = new ManualInputProvider({ config: { multiline } }).callApi(
      'Write a response',
      undefined,
      { abortSignal: controller.signal },
    );
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });
});

it('does not display a prompt when the caller already cancelled', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const reason = new Error('paused');
  await expect(
    new ManualInputProvider().callApi('hello', undefined, {
      abortSignal: AbortSignal.abort(reason),
    }),
  ).rejects.toBe(reason);
  expect(input).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
});

it('preserves an independent input failure even when cancellation races it', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const controller = new AbortController();
  const failure = new Error('input closed');
  vi.mocked(input).mockRejectedValueOnce(failure);
  const pending = new ManualInputProvider().callApi('hello', undefined, {
    abortSignal: controller.signal,
  });
  controller.abort();
  await expect(pending).rejects.toBe(failure);
});
