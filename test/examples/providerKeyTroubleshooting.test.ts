import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const shell =
  process.platform === 'win32'
    ? execFileSync('git', ['var', 'GIT_SHELL_PATH'], { encoding: 'utf8' }).trim()
    : '/bin/sh';

const fixtureKey = 'synthetic-provider-key-123';
const guides = [
  ['site/docs/providers/mistral.md', '#### Authentication Errors', 'MISTRAL_API_KEY'],
  ['site/docs/providers/elevenlabs.md', '### API Key Issues', 'ELEVENLABS_API_KEY'],
  ['examples/provider-elevenlabs/stt/README.md', '### API Key Issues', 'ELEVENLABS_API_KEY'],
];

describe.each(guides)('%s', (file, heading, variable) => {
  it.each([
    { scenario: 'unset', value: undefined, expected: 'missing' },
    { scenario: 'empty', value: '', expected: 'missing' },
    { scenario: 'populated', value: fixtureKey, expected: 'set' },
  ])('reports key status without disclosure ($scenario)', ({ value, expected }) => {
    const markdown = readFileSync(path.resolve(__dirname, '../..', file), 'utf8').replaceAll(
      '\r\n',
      '\n',
    );
    const section = markdown.split(`\n${heading}\n`)[1]?.split(/\n#{2,6} /)[0];
    const block = section?.match(/^```(?:sh|bash)\n([\s\S]*?)^```/m)?.[1];
    // Only the first paragraph checks the key. Later commands can set it or edit a shell profile.
    const check = block?.trim().split(/\n\s*\n/)[0];
    if (!check) {
      throw new Error(`Missing key check under "${heading}" in ${file}`);
    }

    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
    if (value !== undefined) {
      env[variable] = value;
    }
    const result = spawnSync(shell, ['-uxc', check], { env, encoding: 'utf8' });
    expect(result.error).toBeUndefined();
    expect(result.stdout).not.toContain(fixtureKey);
    expect(result.stderr).not.toContain(fixtureKey);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(`${variable} is ${expected}`);
  });
});
