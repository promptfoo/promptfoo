// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { reactCompilerPlugin } from './vite.shared';

const component = 'export function Card({name}: {name: string}) { return <div>{name}</div> }';
const transform = (
  plugin: ReturnType<typeof reactCompilerPlugin>,
  id: string,
  code = component,
) => {
  if (typeof plugin.transform !== 'function') {
    throw new Error('Missing transform');
  }
  return plugin.transform.call({} as never, code, id);
};

async function compileCard(code: string, id = '/project/Card.tsx') {
  const result = await transform(reactCompilerPlugin(), id, code);
  if (!result || typeof result === 'string') {
    throw new Error('Missing transform result');
  }
  expect(result.code).toContain('react/compiler-runtime');
  expect(JSON.parse(String(result.map))).toMatchObject({
    sources: ['Card.tsx'],
    sourcesContent: [code],
    mappings: expect.any(String),
  });
  return result.code;
}

it.each([
  ['ordinary', '{name}: {name: string}'],
  ['defaulted', '{name = "Guest"}: {name?: string}'],
])(
  'memoizes %s typed props, preserving the dynamic import and source map',
  async (_name, props) => {
    const code = `const load = () => import('./dialog');
export function Card(${props}) { return <button onClick={load}>{name}</button> }`;
    expect(await compileCard(code, '/project/Card.tsx?query=1')).toMatch(
      /import\(["']\.\/dialog["']\)/,
    );
  },
);

describe.each([
  [
    'type-only eval',
    'type eval = string;',
    'name',
    '{name}: {name: eval}',
    '{name = "Guest"}: {name?: eval}',
  ],
  [
    'negative-literal suffix',
    'type Values = -1[];',
    'values[0]',
    '{values}: {values: Values}',
    '{values = [-1]}: {values?: Values}',
  ],
  [
    'generic-default TSX',
    'const identity = <T = string>(value: T) => value;',
    'identity(name)',
    '{name}: {name: string}',
    '{name = "Guest"}: {name?: string}',
  ],
])('%s', (_name, setup, value, ordinary, defaulted) => {
  it.each([
    ['ordinary', ordinary],
    ['defaulted', defaulted],
  ])('compiles %s props with memoization and the original source map', async (_kind, props) => {
    await compileCard(`${setup}
export function Card(${props}) { return <div>{${value}}</div> }`);
  });
});

it.each([
  '/project/node_modules/pkg/Card.tsx',
  'C:\\project\\node_modules\\pkg\\Card.tsx',
  '/project/src/app/src/pages/eval/components/ResultsTable.tsx?query=1',
])('leaves excluded file %s out of the compiler', async (file) => {
  expect(await transform(reactCompilerPlugin(), file)).toBeNull();
});

it.each(['initialize', 'extract'])(
  'warns and skips compilation when the preset fails to %s',
  async (stage) => {
    const fail = () => {
      throw new Error('preset unavailable');
    };
    vi.resetModules();
    vi.doMock('@vitejs/plugin-react', () => ({
      reactCompilerPreset: stage === 'initialize' ? fail : () => ({ preset: fail }),
    }));
    try {
      const { reactCompilerPlugin } = await import('./vite.shared');
      const plugin = reactCompilerPlugin();
      const warn = vi.fn();
      if (typeof plugin.buildStart === 'function') {
        plugin.buildStart.call({ warn } as never, {} as never);
      }
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/compiler.*disabled/i));
      expect(await transform(plugin, '/project/Card.tsx')).toBeNull();
    } finally {
      vi.doUnmock('@vitejs/plugin-react');
      vi.resetModules();
    }
  },
);
