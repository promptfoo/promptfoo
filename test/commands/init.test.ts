import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import confirm from '@inquirer/confirm';
import select from '@inquirer/select';
import { Command } from 'commander';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { downloadDirectory, initCommand } from '../../src/commands/init';
import { VERSION } from '../../src/constants';
import logger from '../../src/logger';
import telemetry from '../../src/telemetry';
import { createTempDir, removeTempDir } from '../util/utils';

vi.mock('@inquirer/confirm');
vi.mock('@inquirer/select');
vi.mock('../../src/telemetry');

const repo = 'https://api.github.com/repos/promptfoo/promptfoo/';
const docs = 'https://github.com/promptfoo/promptfoo/tree/';
const config = 'promptfooconfig.yaml';
const routes = new Map<string, Response | Error>();
const location = (dir: string, ref = VERSION) => repo + 'contents/examples/' + dir + '?ref=' + ref;
const tree = (ref: string) => repo + 'git/trees/' + ref + '?recursive=1';
const raw = (ref: string, dir: string, name: string) =>
  'https://raw.example/' + ref + '/' + dir + '/' + name;
function directory(dir: string, files: string[], ref = VERSION, children: string[] = []) {
  const entries = files.map((name) => {
    const download_url = raw(ref, dir, name);
    routes.set(download_url, new Response(ref + '/' + dir + '/' + name));
    return { type: 'file', name, download_url };
  });
  routes.set(
    location(dir, ref),
    Response.json([...entries, ...children.map((name) => ({ type: 'dir', name }))]),
  );
}
const read = (...parts: string[]) => fs.readFileSync(path.join(...parts), 'utf8');
const logs = (level: 'info' | 'warn' | 'error') =>
  stripVTControlCharacters(
    vi
      .mocked(logger[level])
      .mock.calls.map(([text]) => text)
      .join('\n'),
  );
function run(name?: string, dir = '.') {
  const program = new Command();
  initCommand(program);
  return program.parseAsync(
    ['init', dir, '--no-interactive', '--example', ...(name ? [name] : [])],
    { from: 'user' },
  );
}
const visited = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));

beforeEach(() => {
  const root = createTempDir();
  const cwd = process.cwd();
  const saved = process.exitCode;
  process.exitCode = 0;
  onTestFinished(() => {
    process.exitCode = saved;
    process.chdir(cwd);
    removeTempDir(root);
    vi.restoreAllMocks();
  });
  process.chdir(root);
  routes.clear();
  vi.spyOn(logger, 'info');
  vi.spyOn(logger, 'warn');
  vi.spyOn(logger, 'error');
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const response = routes.get(String(input));
    if (response instanceof Error) {
      throw response;
    }
    return response?.clone() ?? new Response(null, { status: 404, statusText: 'Not Found' });
  });
});

const examples = [
  'zeta/nested/promptfooconfig.js',
  'zeta/nested/promptfooconfig.yaml',
  'http-provider/promptfooconfig.js',
  'provider-github-models/promptfooconfig.yaml',
  'github-models/nested/promptfooconfig.yml',
  'missing/README.md',
].map((name) => ({ type: 'blob', path: 'examples/' + name }));
function choose(ref: string, selected: string) {
  routes.set(
    tree(ref),
    Response.json({
      tree: [
        ...examples,
        { type: 'tree', path: 'examples/other/promptfooconfig.yml' },
        { type: 'blob', path: 'outside/else/promptfooconfig.yaml' },
      ],
    }),
  );
  vi.mocked(select).mockImplementationOnce(async ({ choices }) => {
    expect(choices).toMatchObject([{ value: '' }, 'http-provider', 'zeta/nested']);
    return selected;
  });
}

it('offers only runnable current examples and writes the selected nested project and support files', async () => {
  choose(VERSION, 'zeta/nested');
  directory('zeta/nested', [config], VERSION, ['lib']);
  directory('zeta/nested/lib', ['value.json']);
  await run();
  expect(read('zeta/nested', config)).toBe(VERSION + '/zeta/nested/' + config);
  expect(read('zeta/nested/lib/value.json')).toBe(VERSION + '/zeta/nested/lib/value.json');
  expect(logs('info')).toContain(docs + 'main/examples/zeta/nested');
  expect(fs.existsSync(config)).toBe(false);
});

it('preserves the audio bytes when downloading a transcription example', async () => {
  const audio = new Uint8Array([0x49, 0x44, 0x33, 0, 0xff, 0xfb, 0x80]);
  directory('azure-mai', [config, 'sample-audio.mp3']);
  routes.set(raw(VERSION, 'azure-mai', 'sample-audio.mp3'), new Response(audio));

  await downloadDirectory('azure-mai', '.');

  expect(fs.readFileSync('sample-audio.mp3')).toEqual(Buffer.from(audio));
  expect(read(config)).toBe(VERSION + '/azure-mai/' + config);
});

it('reports discovery failure and still offers to create a starter project', async () => {
  routes.set(tree('main'), new Response('', { status: 403, statusText: 'Forbidden' }));
  vi.mocked(select).mockImplementationOnce(async ({ choices }) => {
    expect(choices).toMatchObject([{ value: '' }]);
    return '';
  });
  await run();
  expect(logs('error')).toContain('Forbidden');
  expect(read(config)).toContain('prompts:');
});

it.each([
  'github-models',
  'provider-github-models',
  'provider-github-models/nested',
  './github-models',
  'config-js/../provider-github-models',
  '.\\provider-github-models',
  'config-js\\..\\github-models',
  '%70rovider-github-models',
  '%67ithub-models%2Fnested',
])('fails init before download or retry for retired path %s (#10876)', async (name) => {
  await run(name);
  expect(process.exitCode).toBe(1);
  expect(fetch).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  expect(fs.existsSync(config)).toBe(false);
  expect(logs('error')).toContain('GitHub Models has been retired');
  expect(logs('info')).not.toMatch(/written to|promptfoo eval/);
});

it.each([
  ['provider-github-models/../config-js', 'config-js'],
  ['provider-http\\basic', 'provider-http/basic'],
  ['%63onfig-js', '%63onfig-js'],
])('requests the supported effective directory for %s', async (input, expected) => {
  directory(expected, [config], '0.122.2');
  await downloadDirectory(input, '.', ['0.122.2']);
  expect(read(config)).toBe('0.122.2/' + expected + '/' + config);
});
it('blocks retired projects even when explicitly requesting a historical release', async () => {
  await expect(
    downloadDirectory('%70rovider-github-models%2FREADME.md', '.', ['0.122.2']),
  ).rejects.toThrow('retired');
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['custom-provider', 'provider-custom/basic'],
  ['amazon-bedrock', 'amazon-bedrock/models'],
  ['xai', 'xai/chat'],
  ['open-source-comparison', 'compare-open-source-models'],
  ['opencode-sdk', 'provider-opencode-sdk/basic'],
  ['anthropic/opus-4-6-coding', 'anthropic/opus-5-coding'],
  ['anthropic/opus-4-8-coding', 'anthropic/opus-5-coding'],
  ['compare-gpt-4o-vs-4o-mini', 'compare-gpt-model-tiers'],
  ['gpt-4o-vs-4o-mini', 'compare-gpt-model-tiers'],
  ['compare-gpt-5-vs-gpt-5-mini-mmlu', 'compare-gpt-model-tiers-mmlu-pro'],
  ['compare-gpt-mmlu-pro', 'compare-gpt-model-tiers-mmlu-pro'],
  ['gpt-mmlu-pro', 'compare-gpt-model-tiers-mmlu-pro'],
  ['gpt-model-tiers-mmlu-pro', 'compare-gpt-model-tiers-mmlu-pro'],
  [
    'integration-hermeneutic',
    'eval-python-assert',
    'maintained Python assertion',
    'promptfooconfig-external.yaml',
  ],
  ['dbrx-benchmark', 'provider-databricks', 'DBRX is no longer available'],
])(
  'resolves alias %s to a downloadable %s',
  async (alias, current, notice?: string, filename = config) => {
    directory(current, [filename]);
    await run(alias);
    expect(read(current, filename)).toBe(VERSION + '/' + current + '/' + filename);
    expect(logs('info')).toContain(notice ?? alias);
    expect(telemetry.record).toHaveBeenCalledWith(
      'command_used',
      expect.objectContaining({ example: current }),
    );
  },
);

const oldOpenAi = '31b566872971532e6d428c0cbad4487d22d936c5';
it.each([
  ['assistant-cli', '0.120.26', 'removed'],
  ['openai-deep-research', oldOpenAi, 'cannot run against the current OpenAI API'],
  ['redteam-dalle', oldOpenAi, 'cannot run against the current OpenAI API'],
])(
  'pins %s, its supporting files and documentation to the historical release',
  async (name, ref, warning) => {
    directory(name, [config], ref, ['lib']);
    directory(name + '/lib', ['value.json'], ref);
    await run(name);
    expect(visited()[0]).toBe(location(name, ref));
    expect(read(name, config)).toBe(ref + '/' + name + '/' + config);
    expect(read(name, 'lib/value.json')).toBe(ref + '/' + name + '/lib/value.json');
    expect(logs('warn')).toContain(warning);
    expect(logs('info')).toContain(docs + ref + '/examples/' + name);
  },
);

it('uses a selected catalog name literally and resets refs after a failed legacy download', async () => {
  vi.mocked(confirm).mockResolvedValueOnce(true);
  choose('main', 'http-provider');
  directory('http-provider', [config], 'main');
  await run('assistant-cli');
  expect(read('http-provider', config)).toBe('main/http-provider/' + config);
  expect(fs.existsSync('assistant-cli')).toBe(false);
  expect(visited().filter((url) => url.includes('contents/examples/'))).toEqual([
    location('assistant-cli', '0.120.26'),
    location('http-provider'),
    location('http-provider', 'main'),
  ]);
});

it('points Vercel users to the SDK installation instructions', async () => {
  directory('integration-vercel/ai-gateway', [config, 'README.md']);
  await run('vercel-ai-gateway');
  expect(logs('info')).toContain('README.md');
  expect(logs('info')).not.toContain('promptfoo eval');
});

it('reports a post-download instruction failure without offering another download', async () => {
  directory('config-js', [config]);
  const failure = new Error('Cannot display instructions');
  vi.mocked(logger.info).mockImplementation((message) => {
    if (String(message).includes('to get started')) {
      throw failure;
    }
    return logger;
  });
  await expect(run('config-js')).rejects.toBe(failure);
  expect(read('config-js', config)).toBe(VERSION + '/config-js/' + config);
  expect(confirm).not.toHaveBeenCalled();
});

it.each([
  [false, true],
  [false, false],
  [true, true],
  [true, false],
])('prints literal path advice (runnable %s, readme %s)', async (runnable, readme) => {
  const name = 'provider-http\\basic';
  const dir = 'workspace\\branch';
  const target = path.join(dir, name);
  directory('provider-http/basic', [
    ...(runnable ? [config] : []),
    ...(readme ? ['README.md'] : []),
  ]);
  await run(name, dir);
  const info = logs('info');
  expect(info).toContain(readme ? path.join(target, 'README.md') : docs + 'main/examples/' + name);
  if (runnable) {
    expect(info).toContain('cd ' + target + ' && promptfoo eval');
  } else {
    expect(info).not.toContain('promptfoo eval');
  }
  expect(info).not.toContain('\u0008');
});

it.each(['config-pdf-variables', 'eval-sql-validation'])(
  'points to the parser setup in the README for %s',
  async (name) => {
    directory(name, [config, 'README.md']);
    await run(name);
    expect(logs('info')).toContain(path.join(name, 'README.md'));
    expect(logs('info')).not.toContain('promptfoo eval');
  },
);

it('reports both failed refs and offers alternatives after declining to retry a malformed escape', async () => {
  vi.mocked(confirm).mockResolvedValueOnce(false);
  await run('config-%ZZ');
  expect(visited()).toEqual([location('config-%ZZ'), location('config-%ZZ', 'main')]);
  expect(confirm).toHaveBeenCalledOnce();
  expect(logs('error')).toContain(VERSION + ' (404');
  expect(logs('error')).toContain('main (404');
  expect(logs('info')).toContain('promptfoo init --example');
  expect(logs('info')).not.toMatch(/written to|renamed|promptfoo eval/);
  expect(fs.existsSync(config)).toBe(false);
});

it.each([false, true])(
  'cleans up a partial download only if the destination was newly created (existing %s)',
  async (existing) => {
    if (existing) {
      fs.mkdirSync('project');
      fs.writeFileSync('project/local', 'keep');
    }
    directory('project', ['first', 'second']);
    routes.set(
      raw(VERSION, 'project', 'second'),
      existing
        ? new Error('network offline')
        : new Response(null, { status: 403, statusText: 'Forbidden' }),
    );
    await run('project');
    expect(logs('error')).toContain(existing ? 'network offline' : 'Forbidden');
    if (existing) {
      expect(read('project/local')).toBe('keep');
      expect(fs.existsSync('project/second')).toBe(false);
    } else {
      expect(fs.existsSync('project')).toBe(false);
    }
  },
);

it('preserves a conflicting destination file and reports failure before fetching', async () => {
  fs.writeFileSync('config-js', 'mine');
  await run('config-js');
  expect(logs('error')).toContain('Failed to download');
  expect(read('config-js')).toBe('mine');
  expect(fetch).not.toHaveBeenCalled();
});
