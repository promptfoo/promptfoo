import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { ConfigurationError } from '../../../../src/commands/mcp/lib/errors';
import { validateFilePath, validateProviderId } from '../../../../src/commands/mcp/lib/security';

describe('MCP output destinations', () => {
  it('rejects traversal before normalization and names the rejected path', () => {
    const configPath = 'data/../out.yaml';
    try {
      validateFilePath(configPath);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      expect(error).toMatchObject({ statusCode: 400 });
      expect(JSON.parse(JSON.stringify(error))).toEqual({
        code: 'CONFIGURATION_ERROR',
        message: expect.stringContaining('traversal'),
        details: { configPath },
      });
      return;
    }
    throw new Error('traversal allowed');
  });

  it('rejects home expansion and protected system directories', () => {
    const paths =
      process.platform === 'win32'
        ? ['C:\\Windows\\System32\\config', 'C:\\Program Files\\app', 'C:\\ProgramData\\secret']
        : ['/etc/passwd', '/sys/kernel', '/proc/self/environ', '/dev/null', '/var/run/docker.sock'];
    for (const file of ['~/.ssh/id_rsa', ...paths]) {
      expect(() => validateFilePath(file), file).toThrow(ConfigurationError);
    }
  });

  it('allows paths within a base directory and rejects siblings with its prefix', () => {
    const base = path.resolve('data');
    validateFilePath('results/file.yaml', base);
    validateFilePath(path.join(base, 'result.yaml'), base);
    const sibling = path.resolve('data-external', 'file.yaml');
    expect(() => validateFilePath(sibling, base)).toThrow('within base directory');
  });
});

describe('MCP generation provider selectors', () => {
  it('accepts fine-tuned IDs, namespaced revisions and Bedrock ARNs', () => {
    for (const id of [
      'openai:chat:ft:gpt-4.1-mini-2025-04-14:company-name::ID:ckpt-step-2000',
      'openai:chat:team/served-model::revision-1',
      'bedrock:converse:arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-pro-v1:0',
    ]) {
      validateProviderId(id);
    }
  });

  it('allows existing local paths, single-colon selectors and HTTP providers', () => {
    for (const id of [
      'exec:script',
      'python:script.py',
      'unknown:provider.js',
      'dir/provider.js',
      'provider.ts',
      'provider.mjs',
      'script.py',
      'http://localhost:8080/api',
      'https://example.org',
    ]) {
      validateProviderId(id);
    }
  });

  it('rejects malformed namespace boundaries and traversal segments', () => {
    for (const id of [
      'missing-prefix',
      'openai::model',
      'openai:chat:model::',
      'openai:chat:model::/revision',
      'openai:chat:team//model',
      'openai:chat:team/::model',
      'openai:chat:team::../model',
      'openai:chat:team/./model',
      'openai:chat:~/model',
      'openai:chat:team/model name',
    ]) {
      expect(() => validateProviderId(id), id).toThrow(ConfigurationError);
    }
  });

  it('keeps executable providers, URLs and local modules outside the extended model syntax', () => {
    for (const id of [
      'file:dir::provider',
      'exec:bin/script',
      'python:dir/script.py:call_api',
      'golang:dir::script.go',
      'ruby:dir/script.rb',
      'package:module:Provider',
      'http:host/path',
      'https:host::path',
      'unknown:dir::provider.mjs',
      'unknown:dir/provider.CTS',
    ]) {
      expect(() => validateProviderId(id), id).toThrow(ConfigurationError);
    }
  });
});
