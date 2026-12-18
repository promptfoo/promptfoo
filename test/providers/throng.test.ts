import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThrongProvider } from '../../src/providers/throng';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: execute }));

const provider = new ThrongProvider('throng:plan:ollama/qwen3.5:9b');
const root = process.cwd();

afterEach(() => {
  vi.unstubAllEnvs();
  execute.mockReset();
});

describe('Throng plan evaluation', () => {
  it('requires the operator to approve an absolute checkout path', async () => {
    vi.stubEnv('PROMPTFOO_THRONG_ROOT', '.');
    expect((await provider.callApi('test')).error).toContain('PROMPTFOO_THRONG_ROOT');
    expect(execute).not.toHaveBeenCalled();
  });

  it('sends the prompt only through stdin and returns only final plan text', async () => {
    vi.stubEnv('PROMPTFOO_THRONG_ROOT', root);
    const prompt = '--yes\n$(example)';
    const end = vi.fn();
    execute.mockImplementation((_cmd, _args, _opts, callback) => {
      callback(
        null,
        '{"event":"hidden"}\n{"type":"result","exit_code":0,"outcome":{"text":"plan"}}\n',
      );
      return { stdin: { on: vi.fn(), end } };
    });
    expect(await provider.callApi(prompt)).toEqual({ output: 'plan' });
    expect(execute).toHaveBeenCalledWith(
      'mise',
      [
        '--no-config',
        'x',
        'aqua:Mattbusel/throng@0.5.20',
        '--',
        'throng',
        '--mode',
        'plan',
        '--model',
        'ollama/qwen3.5:9b',
        '--repo',
        root,
        '--json',
        '-p',
        '-',
      ],
      expect.objectContaining({ timeout: 120_000 }),
      expect.any(Function),
    );
    expect(end).toHaveBeenCalledWith(prompt);
  });

  it.each([
    'bad record',
    '{"type":"result","exit_code":0,"outcome":{"text":"partial","stopped":"budget"}}',
  ])('rejects an incomplete result', async (line) => {
    vi.stubEnv('PROMPTFOO_THRONG_ROOT', root);
    execute.mockImplementation((_cmd, _args, _opts, callback) => {
      callback(null, line);
      return {};
    });
    expect((await provider.callApi('test')).error).toContain('no complete plan');
  });

  it('omits child diagnostics on a timeout', async () => {
    vi.stubEnv('PROMPTFOO_THRONG_ROOT', root);
    execute.mockImplementation((_cmd, _args, _opts, callback) => {
      callback(new Error('secret'));
      return {};
    });
    expect(await provider.callApi('test')).toEqual({
      error: 'Throng process failed or timed out.',
    });
  });

  it('stops active processes on shutdown', async () => {
    vi.stubEnv('PROMPTFOO_THRONG_ROOT', root);
    execute.mockImplementation((_cmd, _args, { signal }, callback) => {
      signal.addEventListener('abort', () => callback(new Error('cancelled')));
      return {};
    });
    const pending = provider.callApi('test');
    provider.cleanup();
    expect((await pending).error).toContain('cancelled');
  });
});
