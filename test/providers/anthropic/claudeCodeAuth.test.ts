import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import {
  isCredentialExpired,
  loadClaudeCodeCredential,
} from '../../../src/providers/anthropic/claudeCodeAuth';
import { AnthropicMessagesProvider } from '../../../src/providers/anthropic/messages';
import { checkProviderApiKeys } from '../../../src/util/provider';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { textResponse } from './wireMessage';

const security = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFileSync: security,
}));

const credential = {
  accessToken: 'access',
  refreshToken: 'refresh',
  expiresAt: 2_000_000_000_000,
  subscriptionType: 'max',
};
const blob = JSON.stringify({ claudeAiOauth: credential });

describe('Claude Code credentials', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let profileRoot: string;
  let restoreEnv: () => void;

  function setPlatform(platform: NodeJS.Platform) {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  }

  function writeProfile(folder: string, data: string) {
    const dir = path.join(profileRoot, folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.credentials.json'), data);
    return dir;
  }

  beforeEach(() => {
    profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-profile-'));
    vi.spyOn(os, 'homedir').mockReturnValue(profileRoot);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    restoreEnv = mockProcessEnv({ CLAUDE_CONFIG_DIR: undefined });
    security.mockReset();
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', originalPlatform);
    restoreEnv();
    vi.restoreAllMocks();
    fs.rmSync(profileRoot, { force: true, recursive: true });
  });

  describe('macOS keychain', () => {
    beforeEach(() => setPlatform('darwin'));

    // Captured from Claude Code 2.1.310. A trailing slash selects a different profile.
    it.each([
      [undefined, undefined, 'Claude Code-credentials'],
      ['/custom/profile', undefined, 'Claude Code-credentials-2b1f7986'],
      ['/custom/profile', '/custom/profile/', 'Claude Code-credentials-baf90729'],
    ] as const)(
      'uses the CLI keychain service for ambient profile %j and override %j',
      (ambient, override, service) => {
        mockProcessEnv({ CLAUDE_CONFIG_DIR: ambient });
        security.mockReturnValue(blob + '\n');
        writeProfile('.claude', '{"claudeAiOauth":{"accessToken":"from-file"}}');
        const read = vi.spyOn(fs, 'readFileSync');
        expect(loadClaudeCodeCredential({ CLAUDE_CONFIG_DIR: override })).toEqual(credential);
        expect(security).toHaveBeenCalledWith(
          'security',
          ['find-generic-password', '-s', service, '-w'],
          expect.objectContaining({ encoding: 'utf-8', timeout: 5000 }),
        );
        expect(read).not.toHaveBeenCalled();
      },
    );

    it('falls back silently to the selected profile file for a missing entry (exit 44)', () => {
      security.mockImplementation(() => {
        throw Object.assign(new Error('missing'), { status: 44 });
      });
      const dir = writeProfile('work', blob);
      mockProcessEnv({ CLAUDE_CONFIG_DIR: dir });
      expect(loadClaudeCodeCredential()).toEqual(credential);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('reports a denied keychain lookup and recovers from the default file', () => {
      security.mockImplementation(() => {
        throw new Error('user denied keychain access');
      });
      writeProfile('.claude', blob);
      expect(loadClaudeCodeCredential()).toEqual(credential);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to read Claude Code credential from macOS keychain'),
        expect.objectContaining({ error: 'user denied keychain access' }),
      );
    });

    it.each([
      ['  \n', 'keychain entry is empty'],
      ['{"claudeAiOauth":{}}', 'missing `claudeAiOauth.accessToken` string'],
    ])('reports corrupt keychain item %j', (data, warning) => {
      security.mockReturnValue(data);
      expect(loadClaudeCodeCredential()).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(warning));
    });
  });

  describe('credentials file', () => {
    const http = mockHttp('ANTHROPIC_');
    beforeEach(() => setPlatform('linux'));

    it('uses the provider profile before the ambient profile, falling back to ~/.claude by default', async () => {
      writeProfile('.claude', blob);
      const work = writeProfile('work', '{"claudeAiOauth":{"accessToken":"work"}}');
      const personal = writeProfile('personal', '{"claudeAiOauth":{"accessToken":"personal"}}');

      expect(loadClaudeCodeCredential()).toEqual(credential);
      mockProcessEnv({ CLAUDE_CONFIG_DIR: '' });
      expect(loadClaudeCodeCredential()).toEqual(credential);
      mockProcessEnv({ CLAUDE_CONFIG_DIR: work });
      expect(loadClaudeCodeCredential()?.accessToken).toBe('work');
      const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
        config: { apiKeyRequired: false },
        env: { CLAUDE_CONFIG_DIR: personal },
      });
      http.mockResolvedValueOnce(Response.json(textResponse()));
      expect(checkProviderApiKeys([provider]).size).toBe(0);
      expect((await provider.callApi('Which profile?')).output).toBe('ok');
      const { headers } = http.mock.calls[0][0];
      expect(headers.get('authorization')).toBe('Bearer personal');
      expect(headers.has('x-api-key')).toBe(false);
      expect(security).not.toHaveBeenCalled();
    });

    it('treats a missing credential as signed out', () => {
      expect(loadClaudeCodeCredential()).toBeNull();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each([
      ['{"claudeAiOauth":{}}', 'missing `claudeAiOauth.accessToken` string'],
      ['{not json', 'invalid JSON'],
    ])('reports malformed credentials in %s', (data, warning) => {
      writeProfile('.claude', data);
      expect(loadClaudeCodeCredential()).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(warning));
    });

    it('reports an unreadable credential file', () => {
      writeProfile('.claude', blob);
      vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      });
      expect(loadClaudeCodeCredential()).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('could not be read'),
        expect.objectContaining({ error: expect.stringContaining('EACCES') }),
      );
    });
  });
});

it('expires credentials at expiresAt when provided', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(credential.expiresAt - 1);
  try {
    expect(isCredentialExpired(credential)).toBe(false);
    now.mockReturnValue(credential.expiresAt);
    expect(isCredentialExpired(credential)).toBe(true);
    expect(isCredentialExpired({ accessToken: 'access' })).toBe(false);
  } finally {
    now.mockRestore();
  }
});
