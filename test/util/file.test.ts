import fs from 'node:fs';
import path from 'node:path';
import { readFileSync as readConfigFile } from 'fs';
import { access } from 'fs/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import {
  getNunjucksEngineForFilePath,
  getResolvedRelativePath,
  maybeLoadConfigFromExternalFile,
  maybeLoadFromExternalFile,
  maybeLoadFromExternalFileWithVars,
  maybeLoadResponseFormatFromExternalFile,
  maybeLoadResponseSchemaFromExternalFileWithVars,
  maybeLoadStructuredConfigFromExternalFileWithVars,
  maybeLoadToolsFromExternalFile,
  parsePathOrGlob,
  pathExists,
  readFilters,
  readOutput,
} from '../../src/util/file';
import {
  isAudioFile,
  isImageFile,
  isJavascriptFile,
  isVideoFile,
} from '../../src/util/fileExtensions';
import { setupTempFiles } from './tempFiles';
import { mockProcessEnv } from './utils';

vi.mock('fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, access: vi.fn(actual.access) };
});

describe('file type detection', () => {
  it.each([
    {
      type: 'script',
      matches: isJavascriptFile,
      extensions: ['JS', 'cjs', 'mjs', 'Ts', 'cts', 'mts'],
    },
    {
      type: 'image',
      matches: isImageFile,
      extensions: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'heif', 'svg'],
    },
    {
      type: 'audio',
      matches: isAudioFile,
      extensions: ['wav', 'mp3', 'ogg', 'aac', 'm4a', 'flac', 'wma', 'aiff', 'aif', 'aifc', 'opus'],
    },
    {
      type: 'video',
      matches: isVideoFile,
      extensions: [
        'mp4',
        'webm',
        'ogg',
        'mov',
        'avi',
        'wmv',
        'mkv',
        'm4v',
        'mpeg',
        'mpg',
        'flv',
        '3gp',
        '3gpp',
      ],
    },
  ])('recognizes supported $type extensions', ({ matches, extensions }) => {
    for (const extension of extensions) {
      expect(matches(`file.${extension}`), extension).toBe(true);
    }
    expect(matches('file')).toBe(false);
    expect(matches('file.pdf')).toBe(false);
  });
  it('excludes Python from JS module loading', () => {
    expect(isJavascriptFile('test.py')).toBe(false);
  });
});

let base: string;
let restoreEnv: (() => void) | undefined;
const originalBasePath = cliState.basePath;
const files = setupTempFiles();
const { write } = files;

beforeEach(() => {
  base = files.directory;
  cliState.basePath = base;
});
afterEach(() => {
  cliState.basePath = originalBasePath;
  restoreEnv?.();
  restoreEnv = undefined;
  vi.resetAllMocks();
});

describe('maybeLoadFromExternalFile', () => {
  it('loads only file:// entries, resolving relative and absolute paths and preserving the list', () => {
    write('config.json', '\uFEFF{"limit":0}');
    const yaml = write('config.yml', '- café');
    write('ids.csv', 'id\n1\n2');
    write('cases.csv', '\uFEFFid,name\n3,blue\n4,red');
    expect(
      maybeLoadFromExternalFile([
        { nested: 'file://missing' },
        null,
        undefined,
        yaml,
        `file://${yaml}`,
        'file://config.json',
        'file://ids.csv',
        'file://cases.csv',
      ]),
    ).toEqual([
      { nested: 'file://missing' },
      null,
      undefined,
      yaml,
      ['café'],
      { limit: 0 },
      ['1', '2'],
      [
        { id: '3', name: 'blue' },
        { id: '4', name: 'red' },
      ],
    ]);
  });

  it('combines objects and array elements from glob matches without including empty YAML', () => {
    const suite = path.join(base, 'suite[blue]');
    write('suite[blue]/1.yaml', '- first\n- second');
    write('suite[blue]/2.yml', 'color: blue');
    write('suite[blue]/3.yaml', '');
    write('suite[blue]/4.json', '\uFEFF["third"]');
    write('suite[blue]/5.json', '{"id":4}');
    write('suite[blue]/6.csv', 'color\nred\nyellow');
    write('suite[blue]/7.csv', '\uFEFFcolor,id\ngreen,5\npurple,6');
    write('suite[blue]/8.txt', 'raw');
    write('suite[blue]/9.json', 'null');
    const result = cliState.withBasePath(suite, () => maybeLoadFromExternalFile('file://*'));
    const expected = [
      'first',
      'second',
      { color: 'blue' },
      'third',
      { id: 4 },
      'red',
      'yellow',
      { color: 'green', id: '5' },
      { color: 'purple', id: '6' },
      'raw',
      null,
    ];
    expect(result).toEqual(expect.arrayContaining(expected));
    expect(result).toHaveLength(expected.length);
    expect(result.indexOf('second')).toBe(result.indexOf('first') + 1);
  });

  it('treats braces in the base directory literally when expanding external files', () => {
    write('suite{a,b}/item.json', '"local"');
    write('suitea/item.json', '"sibling"');
    cliState.basePath = path.join(base, 'suite{a,b}');
    expect(maybeLoadFromExternalFile('file://*.json')).toEqual(['local']);
  });

  it('recognizes glob patterns with Windows separators', () => {
    write('suite/case.yaml', 'description: example');
    expect(maybeLoadFromExternalFile(String.raw`file://suite\*.yaml`)).toEqual([
      { description: 'example' },
    ]);
  });

  it('prefers an existing literal file over a matching glob', () => {
    write('cases[ab].json', '"literal"');
    write('casesa.json', '"other"');
    expect(maybeLoadFromExternalFile('file://cases[ab].json')).toBe('literal');
  });

  it('distinguishes an unreadable path, a missing file and an unmatched glob', () => {
    expect(() => maybeLoadFromExternalFile(`file://${base}`)).toThrow(
      `Failed to read file ${base}:`,
    );
    expect(() => maybeLoadFromExternalFile('file://none.yaml')).toThrow(
      `File does not exist: ${path.join(base, 'none.yaml')}`,
    );
    expect(() => maybeLoadFromExternalFile('file://*.yaml')).toThrow(
      `No files found matching pattern: ${path.join(base, '*.yaml')}`,
    );
  });

  it.each([undefined, true])(
    'loads scalar and array paths with skipPathRendering=%s',
    (skipPathRendering) => {
      restoreEnv = mockProcessEnv({ TEST_FILE: 'rendered' });
      write('rendered/data.txt', 'rendered');
      write('{{ env.TEST_FILE }}/data.txt', 'literal');
      const input = 'file://{{ env.TEST_FILE }}/data.txt';
      const options = skipPathRendering ? { skipPathRendering } : undefined;
      const expected = skipPathRendering ? 'literal' : 'rendered';
      expect(maybeLoadFromExternalFile(input, undefined, options)).toBe(expected);
      expect(maybeLoadFromExternalFile([input], undefined, options)).toEqual([expected]);
    },
  );

  it('renders the reference using the process environment before loading', () => {
    restoreEnv = mockProcessEnv({ TEST_FILE: 'content.txt' });
    write('content.txt', 'loaded');
    expect(maybeLoadFromExternalFile('file://{{ env.TEST_FILE }}')).toBe('loaded');
  });

  it.each([
    { disabled: false, suiteValue: undefined, expected: 'file' },
    { disabled: false, suiteValue: '', expected: '' },
    { disabled: false, suiteValue: 'suite', expected: 'suite' },
    { disabled: true, suiteValue: undefined, expected: '' },
  ])(
    'uses scoped env-file paths with restriction $disabled and suite value $suiteValue',
    ({ disabled, suiteValue, expected }) => {
      restoreEnv = mockProcessEnv({
        TEST_ROOT_PATH: 'host',
        PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: String(disabled),
      });
      const rendered = cliState.withEnvFileOverrides(
        { TEST_ROOT_PATH: 'file', PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: 'false' },
        () =>
          cliState.withEnv({ TEST_ROOT_PATH: suiteValue }, () =>
            getNunjucksEngineForFilePath().renderString('{{ env.TEST_ROOT_PATH }}', {}),
          ),
      );
      expect(rendered).toBe(expected);
      expect(process.env.TEST_ROOT_PATH).toBe('host');
    },
  );

  it('preserves named scripts even in general configs, but loads scripts without a function name as text', () => {
    write('script.py', 'python source');
    write('script.js', 'javascript source');
    const callbacks = ['file://C:/path/test.py:check', 'file://script.ts:validate', () => 1];
    expect(
      maybeLoadConfigFromExternalFile({
        callbacks,
        util: ['file://script.py', 'file://script.js'],
      }),
    ).toEqual({ callbacks, util: ['python source', 'javascript source'] });
  });

  it('keeps colons in ordinary filenames', () => {
    write('data:test.json', '{"id":1}');
    expect(maybeLoadFromExternalFile('file://data:test.json')).toEqual({ id: 1 });
  });

  it('propagates assertion context through lists, preserving bare scripts and loading assertion data', () => {
    write('expected.txt', 'blue');
    expect(
      maybeLoadFromExternalFile(
        ['file://C:/path/check.py', 'file://check.ts', 'file://expected.txt'],
        'assertion',
      ),
    ).toEqual(['file://C:/path/check.py', 'file://check.ts', 'blue']);
  });
});

describe('maybeLoadConfigFromExternalFile', () => {
  it('treats __proto__ as an own data key when resolving nested config', () => {
    write('value.json', '{"injected":true}');
    const result = maybeLoadConfigFromExternalFile({
      ['__proto__']: 'file://value.json',
      constructor: 'label',
      prototype: ['data'],
    });
    expect(result.constructor).toBe('label');
    expect(result.prototype).toEqual(['data']);
    expect(Object.hasOwn(result, '__proto__')).toBe(true);
    expect(result['__proto__']).toEqual({ injected: true });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  });
});

it('rebases only relative paths from cloud configs against the working directory', () => {
  expect(getResolvedRelativePath('file.txt', true)).toBe(path.join(process.cwd(), 'file.txt'));
  expect(getResolvedRelativePath('file.txt', false)).toBe('file.txt');
  expect(getResolvedRelativePath(base, true)).toBe(base);
});

describe('maybeLoadToolsFromExternalFile', () => {
  it.each([
    '{{ second }}',
    '{{ env.PROMPTFOO_TEST_TOOL_CANARY }}',
    '{% if true %}tool-marker{% endif %}',
    '{{ range.constructor("return \'tool-marker\'")() }}',
  ])('renders tools exactly once with substituted description %s', async (description) => {
    restoreEnv = mockProcessEnv({ PROMPTFOO_TEST_TOOL_CANARY: 'synthetic-tool-canary' });
    const tool = {
      type: 'function',
      function: { name: '{{ name }}', description: '{{ description }}' },
    };
    const vars = { name: 'calculator', description, second: 'tool-marker' };
    const expected = { type: 'function', function: { name: 'calculator', description } };
    await expect(maybeLoadToolsFromExternalFile(tool, vars)).resolves.toEqual(expected);
    await expect(maybeLoadToolsFromExternalFile([tool], vars)).resolves.toEqual([expected]);
    expect(tool.function.description).toBe('{{ description }}');
  });

  it('does not substitute inherited properties as structured schemas', async () => {
    const schema = { type: 'object' };
    const vars = Object.create({ schema });
    const tools = [{ type: 'function', function: { name: 'example', parameters: '{{ schema }}' } }];
    const result = await maybeLoadToolsFromExternalFile(tools, vars);
    expect(typeof result[0].function.parameters).toBe('string');
    expect(result[0].function.parameters).not.toBe(schema);
  });

  it('keeps dump-only filters textual and respects disabled templating', async () => {
    const schema = { type: 'object' };
    const tools = [
      { type: 'function', function: { name: 'example', parameters: '{{ schema | dump }}' } },
    ];
    const rendered = await maybeLoadToolsFromExternalFile(tools, { schema });
    expect(rendered[0].function.parameters).toBe(JSON.stringify(schema));
    const restore = mockProcessEnv({ PROMPTFOO_DISABLE_TEMPLATING: 'true' });
    try {
      expect(await maybeLoadToolsFromExternalFile(tools, { schema })).toEqual(tools);
    } finally {
      restore();
    }
  });

  it('preserves Bedrock schemas in the inputSchema.json field', async () => {
    const schema = { type: 'object' };
    const tools = [
      { toolSpec: { name: 'example', inputSchema: { json: '{{ schema | dump | safe }}' } } },
    ];
    const result = await maybeLoadToolsFromExternalFile(tools, { schema });
    expect(result[0].toolSpec.inputSchema.json).toEqual(schema);
  });

  it('preserves an inserted schema with an own __proto__ data property', async () => {
    const schema = JSON.parse('{"type":"object","__proto__":{"type":"string"}}');
    const result = await maybeLoadToolsFromExternalFile(
      [{ type: 'function', function: { name: 'example', parameters: '{{ schema }}' } }],
      { schema },
    );
    const parameters = result[0].function.parameters;
    expect(Object.hasOwn(parameters, '__proto__')).toBe(true);
    expect(parameters.__proto__).toEqual({ type: 'string' });
    expect(Object.getPrototypeOf(parameters)).toBe(Object.prototype);
  });

  it('renders array variables in descriptions as text', async () => {
    const tools = [
      { type: 'function', function: { name: 'example', description: '{{ choices }}' } },
    ];
    const result = await maybeLoadToolsFromExternalFile(tools, { choices: ['one', 'two'] });
    expect(result[0].function.description).toBe('one,two');
  });

  it.each(['{{literal}}', 'file://literal.json'])(
    'rejects string elements in inserted tool lists without interpreting them: %s',
    async (text) => {
      const read = vi.mocked(readConfigFile).mockClear();
      const sharedTools = [{ type: 'function', function: { name: 'example' } }, text];
      for (const tools of ['{{ sharedTools }}', ['{{ sharedTools }}'], [['{{ sharedTools }}']]]) {
        await expect(
          maybeLoadToolsFromExternalFile(tools, { sharedTools, literal: 'replacement' }),
        ).rejects.toThrow('A substituted tool list must contain tool objects');
      }
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('flattens a substituted tool list alongside an inline tool', async () => {
    const sharedTools = [{ type: 'function', function: { name: 'shared' } }];
    const inlineTool = { type: 'function', function: { name: 'inline' } };
    expect(
      await maybeLoadToolsFromExternalFile(['{{ sharedTools }}', inlineTool], { sharedTools }),
    ).toEqual([...sharedTools, inlineTool]);
  });

  it('should scope dump-safe object templates to schema-like tool fields', async () => {
    const schema = { type: 'object', properties: { query: { type: 'string' } } };
    const tools = [
      {
        type: 'function',
        function: {
          name: 'search',
          description: '{{ schema | dump | safe }}',
          parameters: '{{ schema | dump | safe }}',
        },
      },
    ];

    expect(await maybeLoadToolsFromExternalFile(tools, { schema })).toEqual([
      {
        type: 'function',
        function: {
          name: 'search',
          description: JSON.stringify(schema),
          parameters: schema,
        },
      },
    ]);
  });

  it('should preserve literal template text inside injected tool schemas', async () => {
    const schema = {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Must include {{literal}} braces',
          enum: ['{{literal}}'],
        },
      },
    };
    const tools = [
      {
        type: 'function',
        function: {
          name: 'search',
          description: '{{ schema | dump | safe }}',
          parameters: '{{ schema }}',
        },
      },
    ];

    expect(await maybeLoadToolsFromExternalFile(tools, { schema, literal: 'rewritten' })).toEqual([
      {
        type: 'function',
        function: {
          name: 'search',
          description: JSON.stringify(schema),
          parameters: schema,
        },
      },
    ]);
  });

  it('preserves Responses output schemas and custom tool formats without changing ordinary text', async () => {
    const schema = { type: 'object' };
    const format = { type: 'text' };
    const tools = [
      { type: 'function', name: 'lookup', output_schema: '{{ schema }}' },
      { type: 'custom', name: 'write', format: '{{ format | dump | safe }}' },
      { type: 'other', format: '{{ format | dump | safe }}' },
    ];
    expect(await maybeLoadToolsFromExternalFile(tools, { schema, format })).toEqual([
      { ...tools[0], output_schema: schema },
      { ...tools[1], format },
      { ...tools[2], format: JSON.stringify(format) },
    ]);
  });

  it.each([undefined, true])(
    'loads scalar and array tool paths with skipPathRendering=%s',
    async (skipPathRendering) => {
      restoreEnv = mockProcessEnv({ TEST_TOOLS_FILE: 'rendered' });
      write('rendered.json', '{"name":"rendered"}');
      write('{{ env.TEST_TOOLS_FILE }}.json', '{"name":"literal"}');
      const input = 'file://{{ env.TEST_TOOLS_FILE }}.json';
      const options = skipPathRendering ? { skipPathRendering } : undefined;
      const tool = { name: skipPathRendering ? 'literal' : 'rendered' };
      await expect(
        maybeLoadToolsFromExternalFile(input, undefined, undefined, options),
      ).resolves.toEqual(tool);
      await expect(
        maybeLoadToolsFromExternalFile([input], undefined, undefined, options),
      ).resolves.toEqual([tool]);
    },
  );

  it('loads and flattens templated data and function references with literal tool definitions', async () => {
    write('tools.json', '[{"name":"json","description":"{{ name }}"}]');
    write('tools.yaml', '- name: yaml\n  description: "{{ name }}"');
    write(
      'tools.mjs',
      'export async function getTools(...args) { return [{ name:"script", args, description:"{{ name }}" }]; }',
    );
    write('tools.py', 'def build():\n    return [{"name":"python", "description":"{{ name }}"}]');
    const result = await maybeLoadToolsFromExternalFile(
      [
        'file://{{ name }}.json',
        'file://{{ name }}.yaml',
        'file://{{ name }}.mjs:getTools',
        'file://{{ name }}.py:build',
      ],
      { name: 'tools' },
    );
    expect(result).toEqual([
      { name: 'json', description: '{{ name }}' },
      { name: 'yaml', description: '{{ name }}' },
      { name: 'script', args: [], description: '{{ name }}' },
      { name: 'python', description: '{{ name }}' },
    ]);
  });

  it('accepts a single tool definition in a templated file', async () => {
    write('tools.json', '{"name":"calc"}');
    await expect(
      maybeLoadToolsFromExternalFile('file://{{ name }}.json', { name: 'tools' }),
    ).resolves.toEqual({ name: 'calc' });
  });

  it('passes through absent tool definitions', async () => {
    await expect(maybeLoadToolsFromExternalFile(undefined)).resolves.toBeUndefined();
    await expect(maybeLoadToolsFromExternalFile(null)).resolves.toBeNull();
  });

  it.each([
    ['py', 'Python'],
    ['js', 'JavaScript'],
  ])('explains how to name a .%s tool function', async (ext, language) => {
    await expect(maybeLoadToolsFromExternalFile(`file://tools.${ext}`)).rejects.toThrow(
      new RegExp(`${language} files require a function name.*file://tools\\.${ext}:get_tools`, 's'),
    );
  });

  it.each([
    [
      'tools.py:get_tools',
      'invalid syntax here',
      /Failed to load tools from file:\/\/tools.py:get_tools[\s\S]*SyntaxError/,
    ],
    ['tools.txt', 'text', /expected an array or object, but got a string/],
    ['tools.mjs:get', 'export const get = () => 42;', /must return an array or object/],
    ['tools.mjs:get', 'export const get = () => true;', /must return an array or object/],
    ['tools.mjs:get', 'export const available = () => [];', /Available exports: available/],
    ['tools.mjs:get', 'export default {};', /Available exports: \(none\)/],
    [
      'tools.mjs:get',
      'throw new SyntaxError("invalid tool");',
      /Failed to load tools[\s\S]*invalid tool/,
    ],
  ] as const)(
    'reports invalid tools from %s containing %s',
    async (reference, contents, message) => {
      write(reference.split(':')[0], contents);
      await expect(maybeLoadToolsFromExternalFile(`file://${reference}`)).rejects.toThrow(message);
    },
  );
});

it('renders variables in inline config and file references before loading', () => {
  write('fn.json', '{"name":"lookup"}');
  const vars = { name: 'fn' };
  expect(maybeLoadFromExternalFileWithVars('file://{{ name }}.json', vars)).toEqual({
    name: 'lookup',
  });
  expect(maybeLoadFromExternalFileWithVars({ name: '{{ name }}' }, vars)).toEqual({ name: 'fn' });
  expect(maybeLoadFromExternalFileWithVars(undefined)).toBeUndefined();
  expect(maybeLoadFromExternalFileWithVars(null)).toBeNull();
});

describe('maybeLoadResponseFormatFromExternalFile', () => {
  const schema = { type: 'object', required: ['id'] };
  it('renders nested schema variables when the response format is loaded from a file', () => {
    write(
      'format.json',
      JSON.stringify({
        type: 'json_schema',
        json_schema: {
          name: 'example',
          schema: { type: 'object', description: '{{ description }}' },
        },
      }),
    );
    const result = maybeLoadResponseFormatFromExternalFile('file://format.json', {
      description: 'Trusted file template',
    });
    expect(result.json_schema.schema.description).toBe('Trusted file template');
  });

  it.each(['{{literal}}', 'file://literal.json'])(
    'does not interpret nested schema text in an inserted response format: %s',
    (schema) => {
      const read = vi.mocked(readConfigFile).mockClear();
      const format = { type: 'json_schema', json_schema: { name: 'example', schema } };
      expect(
        maybeLoadResponseFormatFromExternalFile('{{ format }}', {
          format,
          literal: 'replacement',
        }),
      ).toEqual(format);
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('renders inline schema strings only once', () => {
    const format = { type: 'json_schema', schema: '{{ schema }}' };
    expect(
      maybeLoadResponseFormatFromExternalFile(format, {
        schema: '{{literal}}',
        literal: 'replacement',
      }),
    ).toEqual({ type: 'json_schema', schema: '{{literal}}' });
  });

  it.each(['flat', 'nested'])('keeps a %s response schema literal', (shape) => {
    const schema = {
      type: 'object',
      properties: { name: { type: 'string', description: 'Return {{literal}} exactly' } },
    };
    const format = (value: unknown) => {
      const fields = { name: 'literal_schema', schema: value };
      return { type: 'json_schema', ...(shape === 'flat' ? fields : { json_schema: fields }) };
    };
    expect(
      maybeLoadResponseFormatFromExternalFile(format('{{ schema }}'), {
        schema,
        literal: 'rewritten',
      }),
    ).toEqual(format(schema));
  });

  it('renders and follows both the outer format and its nested schema path', () => {
    write('format.json', '{"type":"json_schema","name":"item","schema":"file://{{ key }}.json"}');
    write('item.json', JSON.stringify(schema));
    expect(
      maybeLoadResponseFormatFromExternalFile('file://{{ outer }}.json', {
        outer: 'format',
        key: 'item',
      }),
    ).toEqual({ type: 'json_schema', name: 'item', schema });
  });

  it('loads a schema inside json_schema alongside rendered properties', () => {
    write('schema.json', JSON.stringify(schema));
    const format = {
      type: 'json_schema',
      json_schema: { name: '{{ name }}', strict: true, schema: 'file://schema.json' },
    };
    expect(maybeLoadResponseFormatFromExternalFile(format, { name: 'item' })).toEqual({
      type: 'json_schema',
      json_schema: { name: 'item', strict: true, schema },
    });
  });

  it('limits nested file loading to schema references in json_schema formats', () => {
    const other = { type: 'json_object', schema: 'file://missing.json' };
    expect(maybeLoadResponseFormatFromExternalFile(other)).toEqual(other);
    expect(() =>
      maybeLoadResponseFormatFromExternalFile({ ...other, type: 'json_schema' }),
    ).toThrow('missing.json');
    const inline = { type: 'json_schema', schema };
    expect(maybeLoadResponseFormatFromExternalFile(inline)).toEqual(inline);
    expect(maybeLoadResponseFormatFromExternalFile(undefined)).toBeUndefined();
    expect(maybeLoadResponseFormatFromExternalFile(null)).toBeNull();
  });
});

it('reads JSON output and rejects unsupported output formats', () => {
  expect(readOutput(write('result.json', '{"evalId":"eval-1"}'))).toEqual({ evalId: 'eval-1' });
  expect(readOutput(write('mixed.JsOn', '\uFEFF{"evalId":"eval-1"}'))).toEqual({
    evalId: 'eval-1',
  });
  expect(() => readOutput(write('result.csv', '{}'))).toThrow(
    'Unsupported output file format: csv',
  );
});

it('loads callable filters under the configured names and skips unmatched patterns', async () => {
  write('uppercase.cjs', 'module.exports = text => text.toUpperCase();');
  const filters = await readFilters({ shout: 'upper*.cjs', missing: 'missing.js' }, base);
  expect(filters.shout('hello')).toBe('HELLO');
  expect(filters).not.toHaveProperty('missing');
});

it('preserves the last filter export for wildcard and literal brace patterns', async () => {
  write('filters/alpha.cjs', 'module.exports = () => "alpha";');
  write('filters/omega.cjs', 'module.exports = () => "omega";');
  const first = fs.readdirSync(path.join(base, 'filters'), { withFileTypes: true })[0].name;
  const filters = await readFilters(
    { wildcard: 'filters/*.cjs', explicit: 'filters/{alpha,omega}.cjs' },
    base,
  );
  expect(filters.wildcard('hello')).toBe(path.parse(first).name);
  expect(filters.explicit('hello')).toBe('omega');
});

it('propagates errors importing a matched filter', async () => {
  write('broken.mjs', 'throw new Error("broken filter");');
  await expect(readFilters({ filter: 'broken.mjs' }, base)).rejects.toThrow('broken filter');
});

describe('parsePathOrGlob', () => {
  it('checks the script path without its function suffix in strict mode', () => {
    restoreEnv = mockProcessEnv({ PROMPTFOO_STRICT_FILES: 'true' });
    const python = write('nested/file.py', '');
    expect(parsePathOrGlob(base, 'file://./nested/file.py:func')).toEqual({
      extension: '.py',
      functionName: 'func',
      isPathPattern: false,
      filePath: python,
    });
    const go = write('script.go', '');
    expect(parsePathOrGlob(path.join(base, 'nested'), `file://${go}:CallApi`)).toEqual({
      extension: '.go',
      functionName: 'CallApi',
      isPathPattern: false,
      filePath: go,
    });
  });

  it('preserves a relative base and empty extension for a literal path', () => {
    expect(parsePathOrGlob('relative/base', 'file://./nested/file')).toEqual({
      extension: '',
      isPathPattern: false,
      filePath: path.join('relative/base', 'nested/file'),
    });
    expect(parsePathOrGlob('', 'file://test.customext')).toEqual({
      extension: '.customext',
      isPathPattern: false,
      filePath: 'test.customext',
    });
  });

  it('identifies both directories and globs as patterns without a single extension', () => {
    fs.mkdirSync(path.join(base, 'prompts.js'));
    for (const name of ['prompts.js', '*.js']) {
      expect(parsePathOrGlob(base, name)).toEqual({
        isPathPattern: true,
        filePath: path.join(base, name),
      });
    }
  });

  it('requires file existence only in strict mode', () => {
    expect(parsePathOrGlob(base, 'missing.js').extension).toBe('.js');
    restoreEnv = mockProcessEnv({ PROMPTFOO_STRICT_FILES: 'true' });
    expect(() => parsePathOrGlob(base, 'missing.js')).toThrow('missing.js');
  });
});

describe('pathExists', () => {
  it('recognizes files and directories and reports missing paths', async () => {
    const file = write('present.txt', '');
    await expect(pathExists(file)).resolves.toBe(true);
    await expect(pathExists(base)).resolves.toBe(true);
    await expect(pathExists(path.join(base, 'missing'))).resolves.toBe(false);
    await expect(pathExists(path.join(file, 'nested'))).resolves.toBe(false);
  });

  it('propagates permission failures', async () => {
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    vi.mocked(access).mockRejectedValueOnce(denied);
    await expect(pathExists(base)).rejects.toBe(denied);
  });
});

describe('structured config file boundaries', () => {
  it.each([
    maybeLoadStructuredConfigFromExternalFileWithVars,
    maybeLoadResponseSchemaFromExternalFileWithVars,
    maybeLoadResponseFormatFromExternalFile,
  ])('preserves inserted arrays through %s', (load) => {
    const read = vi.mocked(readConfigFile).mockClear();
    const value = ['file://literal.json', '{{literal}}'];
    for (const config of ['{{value}}', ['{{value}}'], [['{{value}}']]]) {
      const result = load(config, { value, literal: 'replacement' });
      expect(result).toEqual(
        typeof config === 'string' ? value : Array.isArray(config[0]) ? [[value]] : [value],
      );
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('preserves an inserted response-format schema array', () => {
    const read = vi.mocked(readConfigFile).mockClear();
    const value = ['file://literal.json', '{{literal}}'];
    expect(
      maybeLoadResponseFormatFromExternalFile(
        { type: 'json_schema', json_schema: { name: 'fixture', schema: '{{value}}' } },
        { value, literal: 'replacement' },
      ),
    ).toEqual({ type: 'json_schema', json_schema: { name: 'fixture', schema: value } });
    expect(read).not.toHaveBeenCalled();
  });

  it('loads authored array file references while preserving inserted arrays', () => {
    const value = ['file://literal.json'];

    const read = vi.mocked(readConfigFile).mockClear();
    write('authored.json', '{"type":"object"}');
    expect(
      maybeLoadStructuredConfigFromExternalFileWithVars(['file://authored.json', '{{value}}'], {
        value,
      }),
    ).toEqual([{ type: 'object' }, value]);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('maybeLoadResponseSchemaFromExternalFileWithVars', () => {
  it('should preserve literal template text inside injected response schemas', () => {
    const schema = {
      type: 'object',
      properties: {
        answer: {
          type: 'string',
          description: 'Return {{literal}} exactly',
        },
      },
    };

    expect(
      maybeLoadResponseSchemaFromExternalFileWithVars('{{ schema }}', {
        schema,
        literal: 'rewritten',
      }),
    ).toEqual(schema);
  });

  it.each(['{{literal}}', 'a "quoted" value', 'two\nlines'])(
    'parses schema files before rendering values: %s',
    (choice) => {
      write('schema.txt', '{"type":"string","enum":["{{ choice }}"]}');
      expect(
        maybeLoadResponseSchemaFromExternalFileWithVars('file://schema.txt', {
          choice,
          literal: 'replacement',
        }),
      ).toEqual({ type: 'string', enum: [choice] });
    },
  );

  it('should render variables in schemas loaded from files', () => {
    write(
      'schema.json',
      JSON.stringify({
        type: 'object',
        properties: {
          answer: {
            type: 'string',
            description: '{{ description }}',
          },
        },
      }),
    );

    expect(
      maybeLoadResponseSchemaFromExternalFileWithVars('file://schema.json', {
        description: 'A concise answer',
      }),
    ).toEqual({
      type: 'object',
      properties: {
        answer: {
          type: 'string',
          description: 'A concise answer',
        },
      },
    });
  });
});
