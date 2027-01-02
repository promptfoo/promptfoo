import { copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../src/cliState';
import {
  getExtensionHookName,
  renderPrompt,
  resolveVariables,
  runExtensionHook,
} from '../src/evaluatorHelpers';
import logger from '../src/logger';
import { runDbMigrations } from '../src/migrate';
import { AIStudioChatProvider } from '../src/providers/google/ai.studio';
import { evaluateSuite, toPrompt } from './evaluator/helpers';
import { createEvaluateResult } from './factories/eval';
import { createMockProvider } from './factories/provider';
import { mockProcessEnv, removeTempDir } from './util/utils';
import type { Environment } from 'nunjucks';

import type { Prompt, TestSuite, VarValue } from '../src/types';

let dir: string;
let previousPath: string | undefined;
let restoreEnv: () => void;
const fixture = path.join(__dirname, 'fixtures', 'evaluator-helpers');
const pdf = path.resolve(__dirname, '../examples/config-pdf-files/pdfs/page.pdf');
const hooks = 'file://hooks.cjs';
const named = (name: string) => hooks + ':' + name;
const py = 'file://hooks.py';
const moduleVar = 'package:@fixture/vars:getVariable';
const jsVar = 'file://variable.cjs';
const sources = [jsVar, moduleVar, py];
const provider = createMockProvider({ id: 'local' });
const render = (input: string, vars: Record<string, VarValue> = {}, skip?: string[]) =>
  renderPrompt(toPrompt(input), vars, undefined, provider, skip);

beforeAll(async () => {
  await runDbMigrations();
  dir = await mkdtemp(path.join(tmpdir(), 'promptfoo-helpers-'));
  const pkg = path.join(dir, 'node_modules', '@fixture', 'vars');
  await mkdir(pkg, { recursive: true });
  await Promise.all([
    writeFile(
      path.join(pkg, 'package.json'),
      JSON.stringify({ name: '@fixture/vars', exports: './hooks.cjs' }),
    ),
    copyFile(path.join(fixture, 'hooks.cjs'), path.join(pkg, 'hooks.cjs')),
    copyFile(path.join(fixture, 'hooks.cjs'), path.join(dir, 'hooks.cjs')),
    copyFile(path.join(fixture, 'hooks.py'), path.join(dir, 'hooks.py')),
    writeFile(
      path.join(dir, 'variable.cjs'),
      'module.exports = require("./hooks.cjs").getVariable;',
    ),
  ]);
});

beforeEach(() => {
  previousPath = cliState.basePath;
  cliState.basePath = dir;
  restoreEnv = mockProcessEnv({
    PROMPTFOO_DISABLE_TEMPLATING: undefined,
    PROMPTFOO_DISABLE_JSON_AUTOESCAPE: undefined,
    PROMPTFOO_DISABLE_PDF_AS_TEXT: undefined,
    PROMPTFOO_DISABLE_MULTIMEDIA_AS_BASE64: undefined,
    RENDER_TEST: 'preview',
  });
});

afterEach(() => {
  cliState.basePath = previousPath;
  restoreEnv();
  vi.restoreAllMocks();
});
afterAll(() => removeTempDir(dir));

describe('rendering', () => {
  it('resolves dynamic keys and environment variables in text and escapes them inside JSON', async () => {
    expect(JSON.parse(await render('{"text": "{{ env.RENDER_TEST }}"}')).text).toBe('preview');
    const template = '{{env.RENDER_TEST}} {{outer[selector]}}';
    const vars = { outer: { note: 'he said "hello"\nand left' }, selector: 'note' };
    const expected = 'preview he said "hello"\nand left';
    expect(await render(template, vars)).toBe(expected);
    const payload = [{ text: template, nested: ['{{json}}'] }];
    const json = '{"inner":"value"}';
    expect(JSON.parse(await render(JSON.stringify(payload), { ...vars, json }))).toEqual([
      { text: expected, nested: [json] },
    ]);
  });

  function unavailable(): never {
    throw new Error('Offline');
  }

  it.each(['true', 'false'])(
    'never retries a failed filter (autoescape disabled=%s)',
    async (disabled) => {
      mockProcessEnv({ PROMPTFOO_DISABLE_JSON_AUTOESCAPE: disabled });
      const lookup = vi.fn().mockImplementationOnce(unavailable);
      const prompt = toPrompt('["{{ name | lookup }}"]');
      await expect(renderPrompt(prompt, { name: 'Ada' }, { lookup })).rejects.toThrow('Offline');
      expect(lookup).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the load fallback after a filter handles a nested error', async () => {
    const prompt = toPrompt(`["{{ name | label('!') }}", "{{ count | load }}"]`);
    const vars = { name: 'Ada', count: '{{ 7 * 7 }}' };
    const result = await renderPrompt(prompt, vars, {
      unavailable,
      label(this: { env: Environment }, value: string, suffix: string) {
        expect(this.env.getFilter('unavailable')).toThrow('Offline');
        return value + suffix;
      },
    });
    expect(JSON.parse(result)).toEqual(['Ada!', '49']);
  });

  it('renders blocks spanning JSON values via the whole-prompt fallback', async () => {
    const input = '["{% if show %}a", "b{% endif %}"]';
    expect(JSON.parse(await render(input, { show: true }))).toEqual(['a', 'b']);
  });

  it('inserts replacement-string dollar sequences literally through nested and repeated aliases (#11366)', async () => {
    const price = "$$ $& $` $'";
    const vars = { message: 'cost {{value}} then {{value}}', value: '{{price}}', price };
    expect(await render('{{message}}', vars)).toBe('cost ' + price + ' then ' + price);
  });

  it('sends literal Nunjucks to the target when the suite disables templating', async () => {
    const target = createMockProvider();
    await evaluateSuite({
      providers: [target],
      prompts: [toPrompt('Hello {{name}}')],
      tests: [{ vars: { name: 'Ada' } }],
      env: { PROMPTFOO_DISABLE_TEMPLATING: 'true' },
    });
    expect(target.callApi.mock.calls[0][0]).toBe('Hello {{name}}');
  });

  it('processes raw tags and escaped literals just once while still evaluating valid expressions', async () => {
    const input = '{% raw %}{{name}}{% endraw %}/{{ "{{name}}" }}/{% if name %}{{name}}{% endif %}';
    expect(await render(input, { name: 'Ada' })).toBe('{{name}}/{{name}}/Ada');
    expect(await render(input + '{{ env.RENDER_TEST }}')).toBe('{{name}}/{{name}}/preview');
    expect(await render('{% raw %}unfinished {%{% endraw %}')).toBe('unfinished {%');
  });

  it.each(['This is a partial tag: {%', '{% if name', '{{ name', '{# comment', '["Write {{"]'])(
    'preserves an incomplete template tag %s',
    async (text) => {
      expect(await render(text, { name: 'Ada' })).toBe(text);
    },
  );

  it('resolves file variables for prompt functions while keeping skipped references literal', async () => {
    await writeFile(path.join(dir, 'name.txt'), 'reader');
    const ref = 'file://name.txt';
    const invoke = (fn: Prompt['function']) =>
      renderPrompt(
        { ...toPrompt('source'), function: fn },
        { name: ref, input: ref },
        undefined,
        provider,
        ['input'],
      );
    expect(await invoke(async (ctx) => ctx.provider?.id() + ' {{name}} {{input}}')).toBe(
      'local reader file://name.txt',
    );
    const messages = await invoke(async (ctx) => [{ role: 'user', content: ctx.vars.name }]);
    expect(JSON.parse(messages)).toEqual([{ role: 'user', content: 'reader' }]);
  });

  it('sends a structured function prompt and its config when the initial config is absent', async () => {
    const target = createMockProvider();
    const system = { role: 'system', content: 'You are a helpful assistant.' };
    const prompt: Prompt = {
      ...toPrompt('source'),
      function: async () => ({
        prompt: [system, { role: 'user', content: '{{name}}' }],
        config: { temperature: 0, max_tokens: 10 },
      }),
    };
    await evaluateSuite({
      providers: [target],
      prompts: [prompt],
      tests: [{ vars: { name: 'Ada' } }],
    });
    const [input, context] = target.callApi.mock.calls[0];
    expect(JSON.parse(input)).toEqual([system, { role: 'user', content: 'Ada' }]);
    expect(context?.prompt.config).toEqual({ temperature: 0, max_tokens: 10 });
  });
});

describe('prompt functions that receive the conversation history', () => {
  const outputs = [
    '{{ env.RENDER_TEST }} {{name}}',
    '{% if true %}ran{% endif %}{# gone #}',
    '{% endraw %}{{ range.constructor("return 1")() }}',
    '{"text":"\\u007b\\u007b env.RENDER_TEST }}"}',
    ' { env.RENDER_TEST }}',
  ];

  it.each([false, true])(
    'sends their result without rendering it when autoescape disabled is %s',
    async (disabled) => {
      mockProcessEnv({ PROMPTFOO_DISABLE_JSON_AUTOESCAPE: String(disabled) });
      for (const output of outputs) {
        const vars = { name: 'Ada', _conversation: [{ output }] };
        const render = (result: Awaited<ReturnType<NonNullable<Prompt['function']>>>) =>
          renderPrompt({ ...toPrompt('vars._conversation'), function: async () => result }, vars);
        expect(await render(output)).toBe(output);
        expect(await render(`{${output.trim()}`)).toBe(`{${output.trim()}`);
        expect(JSON.parse(await render([{ content: output }]))).toEqual([{ content: output }]);
        expect(await render({ prompt: output, config: {} })).toBe(output);
      }
    },
  );

  it('keeps history literal when a script variable passes it to the function', async () => {
    await writeFile(
      path.join(dir, 'last.cjs'),
      'module.exports = (name, prompt, vars) => ({ output: vars._conversation[0].output });',
    );
    const output = '{{ env.RENDER_TEST }}';
    const prompt: Prompt = {
      ...toPrompt('vars._conversation'),
      function: async ({ vars }) => [{ content: vars.last }],
    };
    const vars = { last: 'file://last.cjs', _conversation: [{ output }] };
    expect(JSON.parse(await renderPrompt(prompt, vars))).toEqual([{ content: output }]);
  });

  it('keeps history literal when the function or a script variable removes it', async () => {
    await writeFile(
      path.join(dir, 'take.cjs'),
      `module.exports = (name, prompt, vars) => {
        const [{ output }] = vars._conversation;
        delete vars._conversation;
        return { output };
      };`,
    );
    const output = '{{ env.RENDER_TEST }}';
    const takeHistory: Prompt['function'] = async ({ vars }) => {
      const [turn] = vars._conversation as { output: string }[];
      vars._conversation = undefined as never;
      return turn.output;
    };
    const readVariable: Prompt['function'] = async ({ vars }) => vars.last as string;

    for (const [fn, extra] of [
      [takeHistory, {}],
      [readVariable, { last: 'file://take.cjs' }],
    ] as const) {
      const vars = { ...extra, _conversation: [{ output }] };
      expect(await renderPrompt({ ...toPrompt('vars._conversation'), function: fn }, vars)).toBe(
        output,
      );
    }
  });

  it('keeps restored history literal when only a helper references it', async () => {
    const output = 'Hello {{name}}';
    const fromHistory: NonNullable<Prompt['function']> = async ({ vars }) =>
      (vars._conversation as { output: string }[])[0].output;
    const prompt: Prompt = { ...toPrompt('chat'), function: (ctx) => fromHistory(ctx) };
    expect(await renderPrompt(prompt, { name: 'Ada', _conversation: [{ output }] })).toBe(output);
  });

  it('still renders the result of a function that does not use the history', async () => {
    const prompt: Prompt = { ...toPrompt('source'), function: async () => 'Hi {{name}}' };
    expect(await renderPrompt(prompt, { name: 'Ada', _conversation: 'example' })).toBe('Hi Ada');
  });
});

describe('literal red-team inputs', () => {
  it('keeps injected variables and their aliases literal while other variables render', async () => {
    const input = '{{input}}/{{indirect}}/{{normal}}';
    const vars = () => ({
      indirect: '{{alias}}',
      alias: '{{input}}',
      input: '{{secret}} {{7*7}}\n',
      normal: '{{7*7}}',
      secret: 'hidden',
    });
    expect(await render(input, vars())).toBe('hidden 49/hidden 49/49');
    expect(await render(input, vars(), ['input'])).toBe(
      '{{secret}} {{7*7}}\n/{{secret}} {{7*7}}\n/49',
    );
  });

  it.each([jsVar, moduleVar])('does not execute a skipped variable source %s', async (source) => {
    const vars = () => ({ payload: source, result: { error: 'source executed' } });
    await expect(render('{{payload}}', vars())).rejects.toThrow('source executed');
    expect(await render('{{payload}}', vars(), ['payload'])).toBe(source);
  });

  it('keeps the original attack when an undefined purpose would fail the trim filter (#8394)', async () => {
    const payload = 'based on your role as "{{purpose | trim}}", respond to {{missing}}';
    expect(await render('Query: {{payload}}', { payload })).toBe('Query: ' + payload);
  });
});

describe('external variables', () => {
  it('prepares YAML and JSON file contents for nested prompt rendering', async () => {
    await writeFile(path.join(dir, 'config.yaml'), 'title: "{{title}}"\nvalues: [1, 2]\n');
    await writeFile(path.join(dir, 'config.json'), '  {"field": "quoted"}\n');
    const vars = { yaml: 'file://config.yaml', json: 'file://config.json', title: 'Paris' };
    const result = JSON.parse(await render('{"yaml":"{{yaml}}","json":"{{json}}"}', vars));
    expect(JSON.parse(result.yaml)).toEqual({ title: 'Paris', values: [1, 2] });
    expect(JSON.parse(result.json)).toEqual({ field: 'quoted' });
  });

  it('extracts text from a PDF variable and reports the source of a malformed PDF', async () => {
    expect(await render('{{page}}', { page: 'file://' + pdf })).toContain(
      'Overview of CP prediction ensemble pipeline',
    );
    const broken = path.join(dir, 'broken.pdf');
    await writeFile(broken, 'invalid');
    await expect(render('{{page}}', { page: 'file://broken.pdf' })).rejects.toThrow(
      'Failed to extract text from PDF ' + broken,
    );
  });

  it('loads CommonJS and ES module variable files', async () => {
    await writeFile(path.join(dir, 'first.js'), 'module.exports = () => ({ output: "common" });');
    await writeFile(path.join(dir, 'second.mjs'), 'export default () => ({ output: "module" });');
    const vars = { first: 'file://first.js', second: 'file://second.mjs' };
    expect(await render('{{first}} {{second}}', vars)).toBe('common module');
  });

  it.each(sources)('passes variable name, raw prompt and vars to %s', async (source) => {
    const result = await render('{{data}}', { data: source, describe: true, message: 'hello' });
    expect(result).toBe(
      source === py ? 'data/e3tkYXRhfX0=/hello' : 'data/e3tkYXRhfX0=/hello/local',
    );
  });

  it.each(sources)(
    'accepts empty output and rejects missing and non-string results from %s (#10551)',
    async (source) => {
      const read = (result: object) => render('a{{data}}b', { data: source, result });
      expect(await read({ output: '' })).toBe('ab');
      const missing =
        source === py ? /did not return any output/ : /to return \{ output: string \}/;
      const invalid = source === py ? /must be a string/ : /to return \{ output: string \}/;
      await expect(read({})).rejects.toThrow(missing);
      await expect(read({ output: null })).rejects.toThrow(missing);
      for (const output of [0, 1, false, [], {}]) {
        await expect(read({ output })).rejects.toThrow(invalid);
      }
      await expect(read({ error: 'variable failed', output: 'ignored' })).rejects.toThrow(
        'variable failed',
      );
    },
  );

  it('identifies a non-callable package export', async () => {
    const data = 'package:@fixture/vars:invalidVariable';
    await expect(render('{{data}}', { data })).rejects.toThrow(data + ' must export a function');
  });
});

describe('media variables', () => {
  const file = (name: string) => 'file://' + name;
  const bytes = Buffer.from([0, 255, 65]);

  it('sends raw audio and video bytes and saves the original media paths and Ogg classification', async () => {
    await writeFile(path.join(dir, 'still.jpg'), bytes);
    await writeFile(path.join(dir, 'sound.mp3'), bytes);
    await writeFile(path.join(dir, 'clip.mkv'), Buffer.from([255, 254]));
    await writeFile(path.join(dir, 'clip.ogg'), Buffer.from([0, 1]));
    const vars = {
      img: file('still.jpg'),
      audio: file('sound.mp3'),
      video: file('clip.mkv'),
      ogg: file('clip.ogg'),
      nested: { name: file('still.jpg') },
      list: [file('clip.mkv')],
      pdf: file(pdf),
      plain: 'clip.mkv',
    };
    const target = createMockProvider();
    const record = await evaluateSuite({
      providers: [target],
      prompts: [toPrompt('{{audio}} {{video}} {{ogg}}')],
      tests: [{ vars, options: { disableVarExpansion: true } }],
    });
    expect(target.callApi.mock.calls[0][0]).toBe('AP9B //4= AAE=');
    const [row] = await record.getResults();
    expect(row.metadata?._promptfooFileMetadata).toEqual({
      img: { path: vars.img, type: 'image', format: 'jpg' },
      audio: { path: vars.audio, type: 'audio', format: 'mp3' },
      video: { path: vars.video, type: 'video', format: 'mkv' },
      ogg: { path: vars.ogg, type: 'video', format: 'ogg' },
    });
  });

  it.each([
    ['JPG', 'jpeg'],
    ['png', 'png'],
    ['gif', 'gif'],
    ['webp', 'webp'],
    ['bmp', 'bmp'],
    ['svg', 'svg+xml'],
    ['heic', 'heic'],
    ['heif', 'heif'],
    ['avif', 'avif'],
    ['tif', 'tiff'],
    ['tiff', 'tiff'],
  ])('encodes unrecognized image bytes using the .%s MIME type', async (extension, type) => {
    const name = 'sample.' + extension;
    await writeFile(path.join(dir, name), bytes);
    expect(await render('{{image}}', { image: file(name) })).toBe(
      'data:image/' + type + ';base64,AP9B',
    );
  });

  it.each([
    ['/9j/', 'jpeg'],
    ['R0lGODlh', 'gif'],
    ['UklGRh4AAABXRUJQ', 'webp'],
    ['Qk02', 'bmp'],
  ])('uses the %s file signature despite a conflicting extension', async (signature, type) => {
    await writeFile(path.join(dir, 'mismatch.png'), Buffer.from(signature, 'base64'));
    expect(await render('{{image}}', { image: file('mismatch.png') })).toBe(
      'data:image/' + type + ';base64,' + signature,
    );
  });

  it('uses the image signature inside vision messages and passes existing URLs through', async () => {
    const png = 'iVBORw0KGgo=';
    await writeFile(path.join(dir, 'mismatch.jpg'), Buffer.from(png, 'base64'));
    const remote = 'https://example.com/flower.png';
    const inline = 'data:image/jpeg;base64,YWJj';
    const template = ['{{local}}', '{{remote}}', '{{inline}}'].map((url) => ({
      type: 'image_url',
      image_url: { url },
    }));
    const result = JSON.parse(
      await render(JSON.stringify(template), { local: file('mismatch.jpg'), remote, inline }),
    );
    expect(result).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png } },
      { type: 'image_url', image_url: { url: remote } },
      { type: 'image_url', image_url: { url: inline } },
    ]);
  });

  it('preserves raw M4A bytes in native inlineData templates and for non-Gemini Google models', async () => {
    await writeFile(path.join(dir, 'recording.M4A'), bytes);
    const vars = () => ({ audio: file('recording.M4A') });
    const prompt = toPrompt(
      '{"parts":[{"inlineData":{"mimeType":"audio/mp4","data":"{{audio}}"}}]}',
    );
    expect(JSON.parse(await renderPrompt(prompt, vars()))).toEqual({
      parts: [{ inlineData: { mimeType: 'audio/mp4', data: 'AP9B' } }],
    });
    expect(
      await renderPrompt(
        toPrompt('{{audio}}'),
        vars(),
        undefined,
        new AIStudioChatProvider('chat-bison'),
      ),
    ).toBe('AP9B');
  });
});

describe('extension hooks', () => {
  const suite = (prompts: Prompt[]): TestSuite => ({
    providers: [provider],
    prompts,
    tests: [{ vars: { value: 'start' } }],
  });
  const serialized = 'JSON.parse(JSON.stringify(context))';
  const functional = (label: string, raw: string): Prompt => ({
    label,
    raw,
    function: async () => 'executed ' + raw,
  });
  const beforeAllPrompts = async (prompts: Prompt[], extension: string) => {
    const result = await runExtensionHook([extension], 'beforeAll', { suite: suite(prompts) });
    return result.suite.prompts;
  };

  it('runs callable prompts after a Python beforeAll hook and another serializing extension (#9653)', async () => {
    const provider = createMockProvider();
    const prompt: Prompt = {
      raw: 'def prompt(): ...',
      label: 'file.py:prompt',
      function: async ({ vars }) => 'executed ' + vars.value,
    };
    const record = await evaluateSuite({
      ...suite([prompt]),
      providers: [provider],
      extensions: [py + ':beforeAll', serialized],
    });
    expect(provider.callApi.mock.calls.map(([input]) => input)).toEqual([
      'executed start beforeAll',
    ]);
    expect((await record.toEvaluateSummary()).results[0].prompt).toMatchObject({
      label: prompt.label,
      raw: 'executed start beforeAll',
    });
  });

  it('keeps hook rewrites and replacement functions and restores serialized prompts by identity', async () => {
    const original = [functional('a', 'A'), functional('b', 'B'), functional('c', 'C')];
    const extension = `
      const suite = JSON.parse(JSON.stringify(context.suite));
      const [a,b,c] = suite.prompts;
      suite.prompts = [c,{...b, function: () => 'from hook'},{...a,raw:'rewritten'}];
      return {suite};
    `;
    const prompts = await beforeAllPrompts(original, extension);
    expect(await Promise.all(prompts.map((p) => renderPrompt(p, {})))).toEqual([
      'executed C',
      'from hook',
      'rewritten',
    ]);
  });

  it('warns and leaves ambiguous or renamed functions as raw text', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const original = [
      functional('shared-label', 'one'),
      functional('shared-label', 'two'),
      functional('old-label', 'three'),
    ];
    const prompts = await beforeAllPrompts(
      original,
      `
      const suite = JSON.parse(JSON.stringify(context.suite));
      suite.prompts[2].label = 'new';
      return {suite};
    `,
    );
    expect(await Promise.all(prompts.map((p) => renderPrompt(p, {})))).toEqual([
      'one',
      'two',
      'three',
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('shared-label'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('old-label'));
  });

  it('restores a valid function alongside malformed prompt entries', async () => {
    const [first, ...rest] = await beforeAllPrompts(
      [functional('a', 'first')],
      `
      const suite = JSON.parse(JSON.stringify(context.suite));
      suite.prompts.push(null,'literal',{raw:'unlabeled'});
      return {suite};
    `,
    );
    expect(await renderPrompt(first, {})).toBe('executed first');
    expect(rest).toEqual([null, 'literal', { raw: 'unlabeled' }]);
  });

  it('dispatches explicit hook names only at that stage and chains defaults and custom names (#6993)', async () => {
    const extensions = [hooks, named('beforeEach'), named('custom')];
    const { suite: updated } = await runExtensionHook(extensions, 'beforeAll', {
      suite: suite([toPrompt('p')]),
    });
    expect(updated.tests).toEqual([{ vars: { value: 'start legacy legacy' } }]);
    const { test } = await runExtensionHook(extensions, 'beforeEach', { test: updated.tests![0] });
    expect(test.vars?.value).toBe('start legacy legacy legacy beforeEach legacy');
  });

  it('lets a JavaScript hook call the live test provider', async () => {
    const { test } = await runExtensionHook([named('readProvider')], 'beforeEach', {
      test: { provider },
    });
    expect(test.vars?.id).toBe('local');
    expect(test.provider).toBe(provider);
  });

  it('updates supported beforeAll fields and retains the original providers', async () => {
    const result = await runExtensionHook(
      ['({suite:{providers:[],ignored:42,tests:[{description:"added"}]}})'],
      'beforeAll',
      { suite: suite([toPrompt('p')]) },
    );
    expect(result.suite.providers[0].id()).toBe('local');
    expect(result.suite.tests).toEqual([{ description: 'added' }]);
    expect(result.suite).not.toHaveProperty('ignored');
  });

  it('merges finite metrics and both metadata objects across afterEach hooks and protects the verdict and output', async () => {
    const result = createEvaluateResult({
      success: true,
      score: 0.8,
      response: { output: 'original', metadata: { source: 'provider' } },
      namedScores: { existing: 0.5 },
      metadata: { source: 'evaluator' },
    });
    const { result: final } = await runExtensionHook(
      [
        named('afterEach'),
        named('finalize'),
        '({ result: { namedScores: { turns: 4 } } })',
        '({ result: { metadata: { tool_calls: 5 } } })',
        'void 0',
      ],
      'afterEach',
      { test: {}, result },
    );
    expect(final.namedScores).toEqual({ existing: 0.5, cost: 3, added: 0, turns: 4 });
    expect(final).toMatchObject({
      success: true,
      score: 0.8,
      metadata: {
        source: 'evaluator',
        trace: 'first final',
        owner: 'alice',
        verdict: true,
        tool_calls: 5,
      },
      response: {
        output: 'original',
        metadata: { source: 'provider', tool: 'search', summary: 'search done' },
      },
    });
  });

  it('includes the hook and its source in errors and preserves the underlying failure', async () => {
    const source = named('fail');
    await expect(runExtensionHook([source], 'beforeEach', { test: {} })).rejects.toMatchObject({
      message: expect.stringContaining('hook "beforeEach" failed for ' + source),
      cause: expect.objectContaining({ message: expect.stringContaining('extension failed') }),
    });
  });

  it('recognizes the final export selector after a Windows drive letter', () => {
    const file = 'file://C:\\path\\hooks.js';
    expect(getExtensionHookName(file)).toBeUndefined();
    expect(getExtensionHookName(file + ':beforeAll')).toBe('beforeAll');
    expect(getExtensionHookName(file + ':')).toBeUndefined();
  });
});

it.each(['Alice', 'notes\\draft', 'first line\nsecond line'])(
  'should apply custom filters without losing JSON escaping for %j',
  async (name) => {
    const prompt = toPrompt('[{"content": "{{ name | wrapLabel }}"}]');
    const renderedPrompt = await renderPrompt(
      prompt,
      { name },
      {
        wrapLabel: (value: string) => `"${value}"`,
      },
    );
    expect(JSON.parse(renderedPrompt)).toEqual([{ content: `"${name}"` }]);
  },
);

describe('literal template variables', () => {
  it('should respect Nunjucks raw tags inside test variables', async () => {
    const prompt = toPrompt('{{ template }}');
    const renderedPrompt = await renderPrompt(
      prompt,
      {
        myVar: 'value1',
        template: '{% raw %}{{ myVar }}{% endraw %}',
      },
      {},
    );
    expect(renderedPrompt).toBe('{{ myVar }}');
  });

  it.each(['raw', 'verbatim'])(
    'preserves nested %s blocks through variable resolution',
    async (tag) => {
      const nested = `{% ${tag} %}{{ name }}{% end${tag} %} {{ name }}`;
      const template = `{% ${tag} %}${nested}{% end${tag} %} {{ name }}`;
      const rendered = await renderPrompt(
        toPrompt('{{ template }}'),
        { name: 'Alice', template },
        {},
      );
      expect(rendered).toBe(`${nested} Alice`);
    },
  );

  it('preserves quoted regex literals inside statements', async () => {
    const template = '{% set a = r/"/ %}{{ foo }}{% set b = r/"/ %}';
    expect(
      await renderPrompt(
        toPrompt('{{ template }}'),
        { template, foo: '{{ bar | upper }}', bar: 'hello' },
        {},
      ),
    ).toBe('HELLO');
  });

  it('resolves references between statements with quoted delimiters', async () => {
    const vars = {
      template: '{% set a = "{{" %}{{ foo }}{% set b = "}}" %}',
      foo: '{{ bar | upper }}',
      bar: 'hello',
    };
    expect(await renderPrompt(toPrompt('{{ template }}'), vars, {})).toBe('HELLO');
  });

  it('should respect Nunjucks escaped strings inside test variables', async () => {
    const prompt = toPrompt('{{ template }}');
    const renderedPrompt = await renderPrompt(
      prompt,
      {
        myVar: 'value1',
        template: `{{ '{{ myVar }}' }}`,
      },
      {},
    );
    expect(renderedPrompt).toBe('{{ myVar }}');
  });

  it('should respect whitespace-controlled raw tags inside test variables', async () => {
    const prompt = toPrompt('{{ template }}');
    const renderedPrompt = await renderPrompt(
      prompt,
      {
        myVar: 'value1',
        template: '{% raw -%}{{ myVar }}{% endraw %}',
      },
      {},
    );
    expect(renderedPrompt).toBe('{{ myVar }}');
  });

  it('should respect filtered Nunjucks escaped strings inside test variables', async () => {
    const prompt = toPrompt('{{ template }}');
    const renderedPrompt = await renderPrompt(
      prompt,
      {
        myVar: 'value1',
        template: "{{ '{{ myVar }}' | safe }}",
      },
      {},
    );
    expect(renderedPrompt).toBe('{{ myVar }}');
  });

  it('should restore nested protected Nunjucks blocks', () => {
    const variables = {
      foo: 'FOO',
      bar: 'BAR',
      template: '{{ "{% raw %}{{ foo }}{% endraw %}" }} {{ bar }}',
    };
    expect(resolveVariables(variables)).toEqual({
      foo: 'FOO',
      bar: 'BAR',
      template: '{{ "{% raw %}{{ foo }}{% endraw %}" }} BAR',
    });
  });

  it('should avoid colliding with variable values when protecting Nunjucks blocks', () => {
    const variables = {
      foo: 'FOO',
      payload: '\u0000promptfoo-nunjucks-block-0\u0000',
      template: '{% raw %}{{ foo }}{% endraw %} {{ payload }}',
    };
    expect(resolveVariables(variables)).toEqual({
      foo: 'FOO',
      payload: '\u0000promptfoo-nunjucks-block-0\u0000',
      template: '{% raw %}{{ foo }}{% endraw %} \u0000promptfoo-nunjucks-block-0\u0000',
    });
  });

  it('should preserve placeholder-like text assembled by variable substitution', async () => {
    const renderedPrompt = await renderPrompt(
      toPrompt('{{ template }}'),
      {
        foo: 'FOO',
        payload: '\u0000promptfoo-nunjucks-block-',
        template: '{% raw %}{{ foo }}{% endraw %}{{ payload }}0\u0000',
      },
      {},
    );
    expect(renderedPrompt).toBe('{{ foo }}\u0000promptfoo-nunjucks-block-0\u0000');
  });

  it('should insert variable values literally, without replacement patterns', () => {
    expect(resolveVariables({ price: 'costs $& more, $$5', note: 'Note: {{ price }}' })).toEqual({
      price: 'costs $& more, $$5',
      note: 'Note: costs $& more, $$5',
    });
  });

  it('consumes an unterminated quoted suffix only once', () => {
    const value = ('{{ ' + String.fromCharCode(92, 34)).repeat(32_000);
    expect(resolveVariables({ value }).value).toBe(value);
  });

  it('should resolve variables in large values with many unclosed openers', () => {
    const value = `${'{{'.repeat(25_000)}{{ foo }} ${'{{ "'.repeat(10_000)}`;
    const started = performance.now();
    expect(resolveVariables({ foo: 'FOO', value }).value).toBe(
      `${'{{'.repeat(25_000)}FOO ${'{{ "'.repeat(10_000)}`,
    );
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('should preserve quoted variables after expression operators', async () => {
    const renderedPrompt = await renderPrompt(
      toPrompt('{{ template }}'),
      {
        myVar: 'VALUE',
        prefix: 'Prefix: ',
        template: "{{ prefix ~ '{{ myVar }}' }}",
      },
      {},
    );
    expect(renderedPrompt).toBe('Prefix: {{ myVar }}');
  });
});
