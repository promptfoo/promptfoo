import input from '@inquirer/input';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as envars from '../../src/envars';
import {
  checkEmailStatus,
  clearUserEmail,
  EmailValidationError,
  ensureEmailForRemoteGeneration,
  getAuthMethod,
  getAuthor,
  getUserAuthInfo,
  getUserEmail,
  getUserEmailValidated,
  isLoggedIntoCloud,
  setUserEmail,
} from '../../src/globalConfig/accounts';
import { cloudConfig } from '../../src/globalConfig/cloud';
import * as settings from '../../src/globalConfig/globalConfig';
import { readGlobalConfig, writeGlobalConfig } from '../../src/globalConfig/globalConfig';
import logger from '../../src/logger';
import { doEval } from '../../src/node/doEval';
import telemetry from '../../src/telemetry';
import { mockHttp } from '../providers/mockHttp';

vi.mock('@inquirer/input');
const send = mockHttp('PROMPTFOO_API_KEY');
const email = 'author+review@example.com';
const query = '/api/users/status?email=author%2Breview%40example.com';
const host = 'https://tenant.example/company';
beforeEach(() => {
  writeGlobalConfig({ id: 'old' });
  cloudConfig.delete();
  vi.spyOn(envars, 'isCI').mockReturnValue(false);
  vi.stubEnv('PROMPTFOO_CLOUD_API_URL', host + '///');
  vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  vi.mocked(input).mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const reply = (status: string, message?: string) =>
  send.mockResolvedValueOnce(Response.json({ status, message }));
const requests = () => send.mock.calls.map(([{ method, url }]) => [method, url]);
const consent = ['POST', 'https://api.promptfoo.dev/consent'];

it('keeps email and credentials from the same snapshot when the profile changes between reads', () => {
  const read = vi
    .spyOn(settings, 'readGlobalConfig')
    .mockReturnValueOnce({ account: { email } })
    .mockReturnValue({ cloud: { apiKey: 'another-account' } });
  expect(getUserAuthInfo()).toEqual({ email, authMethod: 'email', isLoggedIntoCloud: false });
  read.mockReturnValueOnce({ account: { email } });
  expect(getAuthor('override')).toBe('override');
});

it('tracks a local email and cloud keys independently when choosing the author', () => {
  vi.stubEnv('PROMPTFOO_AUTHOR', undefined);
  expect(getAuthor()).toBeNull();
  expect(getAuthMethod()).toBe('none');
  expect(getUserAuthInfo()).toEqual({ email: null, authMethod: 'none', isLoggedIntoCloud: false });
  vi.stubEnv('PROMPTFOO_AUTHOR', 'environment');
  expect(getAuthor()).toBe('environment');
  setUserEmail(email);
  expect(getAuthMethod()).toBe('email');
  expect(getAuthor()).toBe(email);
  expect(getAuthor('override')).toBe('override');

  vi.mocked(envars.isCI).mockRestore();
  vi.stubEnv('CI', 'true');
  cloudConfig.setApiKey('');
  vi.stubEnv('PROMPTFOO_API_KEY', 'environment-key');
  expect(getUserAuthInfo()).toEqual({ email, authMethod: 'api-key', isLoggedIntoCloud: true });
  expect(getAuthor('override')).toBe(email);

  vi.stubEnv('PROMPTFOO_API_KEY', undefined);
  cloudConfig.setApiKey('stored-key');
  expect(getAuthor()).toBe(email);
  expect(getAuthor('override')).toBe(email);
  clearUserEmail();
  expect(isLoggedIntoCloud()).toBe(true);
  expect(getAuthMethod()).toBe('api-key');
  expect(readGlobalConfig().account).not.toHaveProperty('email');
  expect(getUserAuthInfo().email).toBeNull();
  expect(getAuthor('override')).toBe('override');
  expect(getAuthor()).toBe('environment');
  vi.stubEnv('PROMPTFOO_AUTHOR', undefined);
  expect(getAuthor()).toBeNull();
});

it.each([null, email])(
  'bypasses prompts and status requests in CI with saved email %s',
  async (saved) => {
    vi.mocked(envars.isCI).mockRestore();
    vi.stubEnv('CI', 'true');
    if (saved) {
      setUserEmail(saved);
    }
    expect(isLoggedIntoCloud()).toBe(false);
    expect(await checkEmailStatus({ validate: true })).toEqual({
      email: 'ci-placeholder@promptfoo.dev',
      status: 'ok',
      hasEmail: true,
    });
    await expect(ensureEmailForRemoteGeneration()).resolves.toBeUndefined();
    expect(input).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(getUserEmail()).toBe(saved);
  },
);

it('saves a prompted address as unverified even if interrupted after the first write', async () => {
  writeGlobalConfig({ id: 'old', account: { emailValidated: true } });
  vi.mocked(input).mockResolvedValueOnce(email);
  const save = settings.writeGlobalConfigPartial;
  vi.spyOn(settings, 'writeGlobalConfigPartial').mockImplementationOnce((profile) => {
    save(profile);
    throw new Error('interrupted');
  });
  await expect(ensureEmailForRemoteGeneration()).rejects.toThrow('interrupted');
  const pending = { email, emailNeedsValidation: true, emailValidated: false };
  expect(readGlobalConfig().account).toEqual(pending);
  expect(send).not.toHaveBeenCalled();
});

it.each(['disposable_email', 'risky_email'])(
  'replaces a %s address before starting the scan',
  async (status) => {
    const rejected = 'first@example.com';
    const saved = status === 'risky_email';
    if (saved) {
      writeGlobalConfig({
        account: { email: rejected, emailValidated: false, emailNeedsValidation: true },
      });
    } else {
      vi.mocked(input).mockResolvedValueOnce(rejected);
    }
    vi.mocked(input).mockResolvedValueOnce(email);
    let pending;
    send.mockImplementationOnce(async () => {
      pending = readGlobalConfig().account;
      return Response.json({ status });
    });
    send.mockResolvedValueOnce(new Response(null, { status: 204 }));
    reply('ok');
    send.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const redteam = { plugins: [{ id: 'harmful' }] };
    const config = { prompts: ['hello'], providers: ['echo'], tests: [{ vars: {} }], redteam };
    const scan = await doEval({ write: false }, config, undefined, {});
    expect(scan.getStats().successes).toBe(1);
    expect(scan.author).toBe(email);
    const validate = vi.mocked(input).mock.calls[0][0].validate!;
    expect(await validate('missing-domain@')).toEqual(expect.any(String));
    expect(await validate(email)).toBe(true);
    expect(pending).toEqual({
      email: rejected,
      emailValidated: false,
      emailNeedsValidation: true,
    });

    expect(requests()).toEqual([
      ['GET', host + '/api/users/status?email=first%40example.com&validate=true'],
      consent,
      ['GET', host + query + '&validate=true'],
      consent,
    ]);
    expect(await send.mock.calls[1][0].json()).toEqual({
      email: rejected,
      metadata: { source: 'filteredInvalidEmail' },
    });
    expect(await send.mock.calls[3][0].json()).toEqual({
      email,
      metadata: { source: 'promptForEmailValidated' },
    });
    expect(readGlobalConfig().account?.emailValidated).toBe(true);
    reply('ok');
    await ensureEmailForRemoteGeneration();
    expect(requests().slice(4)).toEqual([['GET', host + query]]);
    expect(input).toHaveBeenCalledTimes(saved ? 1 : 2);
  },
);

async function expectRecoverable(pending: Promise<unknown>, reason: string, message: string) {
  await expect(pending).rejects.toBeInstanceOf(EmailValidationError);
  await expect(pending).rejects.toMatchObject({
    name: 'EmailValidationError',
    reason,
    message: expect.stringContaining(message),
  });
  expect(process.exitCode).toBeUndefined();
}

it.each(['ExitPromptError', 'AbortPromptError'])(
  'turns %s into recoverable cancellation',
  async (name) => {
    vi.mocked(input).mockRejectedValue({ name });
    await expectRecoverable(
      ensureEmailForRemoteGeneration(),
      'prompt_cancelled',
      'Email prompt cancelled',
    );
    expect(getUserEmail()).toBeNull();
    expect(send).not.toHaveBeenCalled();
  },
);

it('warns on the fallback host and rejects an exhausted account on its authenticated host', async () => {
  setUserEmail(email);
  cloudConfig.setApiHost('https://stored.example/prefix/');
  const warning = vi.spyOn(logger, 'warn');
  send.mockResolvedValueOnce(Response.json({ status: 'show_usage_warning', error: 'almost full' }));
  await expect(ensureEmailForRemoteGeneration()).resolves.toBeUndefined();
  expect(warning).toHaveBeenCalledWith(expect.stringContaining('almost full'));
  cloudConfig.setApiKey('key');
  reply('exceeded_limit');
  await expectRecoverable(
    ensureEmailForRemoteGeneration(),
    'exceeded_limit',
    'contact inquiries@promptfoo.dev',
  );
  expect(requests()).toEqual([
    ['GET', host + query],
    ['GET', 'https://stored.example/prefix' + query],
  ]);
  expect(getUserEmail()).toBe(email);
  expect(getUserEmailValidated()).toBe(false);
});

it('stops the CLI and marks the previous address for revalidation', async () => {
  writeGlobalConfig({ account: { email, emailValidated: true } });
  reply('email_verification_required', 'check your inbox');
  await expectRecoverable(
    ensureEmailForRemoteGeneration(),
    'email_verification_required',
    'check your inbox',
  );
  expect(requests()).toEqual([['GET', host + query]]);
  expect(readGlobalConfig().account).toEqual({
    email,
    emailValidated: false,
    emailNeedsValidation: true,
  });
});

it('allows a scan to proceed after a failed request without marking the account verified', async () => {
  setUserEmail(email);
  send.mockRejectedValueOnce(new Error('offline'));
  expect(await checkEmailStatus({ validate: true })).toMatchObject({
    status: 'ok',
    email,
    hasEmail: true,
    message: expect.stringContaining('Unable to verify'),
  });
  expect(getUserEmailValidated()).toBe(false);
  expect(requests()).toEqual([['GET', host + query + '&validate=true']]);
});

it('does not verify an address replaced while a status request is in flight', async () => {
  writeGlobalConfig({ account: { email, emailValidated: true } });
  send.mockImplementationOnce(async () => {
    setUserEmail('replacement@example.com');
    return Response.json({ status: 'ok' });
  });
  await checkEmailStatus({ validate: true });
  expect(getUserEmail()).toBe('replacement@example.com');
  expect(getUserEmailValidated()).toBe(false);
});

it('does not save verification or consent for an error response without a status', async () => {
  setUserEmail(email);
  send.mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503 }));
  await checkEmailStatus({ validate: true });
  expect(getUserEmailValidated()).toBe(false);
  expect(send).toHaveBeenCalledOnce();
});
