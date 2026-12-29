// @vitest-environment node
import { expect, it, vi } from 'vitest';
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

it.each([
  ['ordinary', '{name}: {name: string}'],
  ['defaulted', '{name = "Guest"}: {name?: string}'],
])(
  'memoizes %s typed props, preserving the dynamic import and source map',
  async (_name, props) => {
    const code = `const load = () => import('./dialog');
export function Card(${props}) { return <button onClick={load}>{name}</button> }`;
    const result = await transform(reactCompilerPlugin(), '/project/Card.tsx?query=1', code);
    if (!result || typeof result === 'string') {
      throw new Error('Missing transform result');
    }
    expect(result.code).toContain('react/compiler-runtime');
    expect(result.code).toMatch(/import\(["']\.\/dialog["']\)/);
    expect(JSON.parse(String(result.map))).toMatchObject({
      sources: ['Card.tsx'],
      sourcesContent: [code],
      mappings: expect.any(String),
    });
  },
);

it.each([
  ['type-only eval with ordinary props', 'type eval = string;', '{name}: {name: eval}', 'name'],
  [
    'type-only eval with defaulted props',
    'type eval = string;',
    '{name = "Guest"}: {name?: eval}',
    'name',
  ],
  [
    'negative-literal suffix with ordinary props',
    'type Values = -1[];',
    '{values}: {values: Values}',
    'values[0]',
  ],
  [
    'negative-literal suffix with defaulted props',
    'type Values = -1[];',
    '{values = [-1]}: {values?: Values}',
    'values[0]',
  ],
  [
    'generic-default TSX with ordinary props',
    'const identity = <T = string>(value: T) => value;',
    '{name}: {name: string}',
    'identity(name)',
  ],
  [
    'generic-default TSX with defaulted props',
    'const identity = <T = string>(value: T) => value;',
    '{name = "Guest"}: {name?: string}',
    'identity(name)',
  ],
])(
  'compiles %s with memoization and the original source map',
  async (_name, setup, props, value) => {
    const code = `${setup}
export function Card(${props}) { return <div>{${value}}</div> }`;
    const result = await transform(reactCompilerPlugin(), '/project/Card.tsx', code);
    if (!result || typeof result === 'string') {
      throw new Error('Missing transform result');
    }
    expect(result.code).toContain('react/compiler-runtime');
    expect(JSON.parse(String(result.map))).toMatchObject({
      sources: ['Card.tsx'],
      sourcesContent: [code],
      mappings: expect.any(String),
    });
  },
);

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
