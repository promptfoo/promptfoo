import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import * as yaml from 'js-yaml';
import { afterAll, beforeAll, expect } from 'vitest';
import { createTempDir, removeTempDir } from '../util/utils';

import type { Assertion, Vars } from '../../src/types';

export type Skill = 'provider' | 'redteam';

interface GeneratedProvider {
  config: Record<string, unknown> & { transformResponse: string };
  inputs: Record<string, string>;
}

interface GeneratedConfig {
  providers?: GeneratedProvider[];
  targets?: GeneratedProvider[];
  tests?: { vars: Vars; assert: Assertion[] }[];
  defaultTest?: { vars: Record<string, unknown> };
  redteam?: { plugins: { id: string; config?: { policy: string } }[] };
}

let installDir: string;

beforeAll(() => {
  installDir = createTempDir('promptfoo-installed-plugin-');
  const bundle = path.resolve(__dirname, '../../plugins/promptfoo');
  fs.cpSync(bundle, path.join(installDir, 'promptfoo'), { recursive: true });
});
afterAll(() => removeTempDir(installDir));

export function installedConverter(kind: Skill) {
  const skill = path.join(installDir, 'promptfoo/skills', `promptfoo-${kind}-setup`);
  const instructions = fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8');
  const script = instructions.match(/[`(](scripts\/openapi-[\w-]+\.mjs)[`)]/)?.[1];
  if (!script) {
    throw new Error(`Missing OpenAPI helper in ${skill}/SKILL.md`);
  }
  const file = path.join(skill, script);
  expect(fs.existsSync(file), file).toBe(true);
  return file;
}

export function tempConfigPath() {
  return path.join(installDir, randomUUID() + '.yaml');
}

export function generateConfig(
  kind: Skill,
  spec: string | object,
  operationId: string,
  args: string[] = [],
  outputFile?: string,
) {
  const file = path.join(installDir, 'spec.yaml');
  fs.writeFileSync(file, typeof spec === 'string' ? spec : yaml.dump(spec));
  const flags = [
    '--spec',
    file,
    '--operation-id',
    operationId,
    '--base-url-env',
    'INVOICE_API_URL',
    ...args,
  ];
  if (outputFile) {
    flags.push('--output', outputFile);
  }
  const stdout = execFileSync(process.execPath, [installedConverter(kind), ...flags], {
    cwd: installDir,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  if (outputFile) {
    expect(stdout).toBe('');
  }
  const result = outputFile ? fs.readFileSync(outputFile, 'utf8') : stdout;
  return yaml.load(result) as GeneratedConfig;
}
