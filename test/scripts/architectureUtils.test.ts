import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { beforeEach, expect, it, onTestFinished } from 'vitest';
import {
  buildArchitectureReport,
  buildEdgeBaseline,
  computeCrossLayerEdges,
  extractModuleReferences,
  extractModuleSpecifiers,
  findBackEdges,
  findViolations,
  getLayerForFile,
  type LayerConfig,
  readEdgeBaseline,
  readLayerConfig,
  scanArchitectureSources,
} from '../../scripts/architectureUtils';
import { expectContains, expectEqualFields, expectSubstrings } from '../util/matchers';
import { createTempDir, removeTempDir } from '../util/utils';

it('reports literal dependencies, reference kinds and locations while excluding text and comments', () => {
  const lines = [
    ["import type { A } from 'a'", 'a', 'type'],
    ["import { type B } from 'b'", 'b', 'type'],
    ["import { type C, D } from 'c'", 'c', 'value'],
    ["import 'side'", 'side', 'value'],
    ["export type * from 'types'", 'types', 'type'],
    ["export { type E } from 'e'", 'e', 'type'],
    ["export { type F, G } from 'f'", 'f', 'value'],
    ["import type H = require('h')", 'h', 'type'],
    ["type I = import('i').I", 'i', 'type'],
    ["import('later')", 'later', 'deferred'],
    ["require('now')", 'now', 'value'],
    ["require.resolve('path')", 'path', 'resolution'],
    ["import Default from 'default'", 'default', 'value'],
    ["import legacy = require('legacy-module')", 'legacy-module', 'value'],
    ["export * from 'exported-module'", 'exported-module', 'value'],
    ['import(`./dynamic-template.js`)', './dynamic-template.js', 'deferred'],
    ['require(`template-package`)', 'template-package', 'value'],
    ['require.resolve(`resolved-template-package`)', 'resolved-template-package', 'resolution'],
    ['import(`./${name}.js`)', undefined, 'deferred'],
    ['import(target)', undefined, 'deferred'],
    ['require(target)', undefined, 'value'],
    ['require.resolve(target)', undefined, 'resolution'],
  ] as const;
  const source =
    lines.map(([text]) => text).join(';\n') +
    `;\nconst text = "require('ignored-module')"; // import('ignored-comment')`;
  expect(extractModuleReferences(source, 'fixture.ts')).toMatchObject(
    lines.map(([, specifier, kind], i) => ({ specifier, kind, line: i + 1 })),
  );
  expect(extractModuleSpecifiers(source, 'fixture.ts')).toEqual(
    lines.map(([, specifier]) => specifier).filter((value) => value !== undefined),
  );
});

it('uses UTF-16 offsets after long Unicode prefixes and across every line terminator', () => {
  const prefix = `/* ${'é漢😀'.repeat(1000)} */`;
  const source =
    `${prefix} import 'same-line';\r\nimport 'crlf';\rimport 'cr';` +
    "\u2028import 'line-separator';\u2029import 'paragraph-separator';\nimport 'lf';";
  const actual = extractModuleReferences(source, 'fixture.ts').map(({ line }) => line);
  expect(actual).toEqual([1, 2, 3, 4, 5, 6]);
});

const index = 'src/index.ts';
const layersFile = 'architecture/layers.json';
const baselineFile = 'architecture/edge-baseline.json';
const core = { name: 'core', roots: ['src/core'], allowedDependencies: [] };
const facade = { name: 'facade', roots: [index], allowedDependencies: [] };
const base = { publicFacade: index, layers: [core, facade] };
let root: string;

beforeEach(() => {
  root = fs.realpathSync(createTempDir('architecture-'));
  onTestFinished(() => removeTempDir(root));
  write(index);
});

function write(file: string, text = '') {
  const dest = path.join(root, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text);
}

it('resolves imports to implementation files ahead of declarations and directory indexes', () => {
  const cases: [string, string | undefined, ...string[]][] = [
    ['../feature.js', 'src/feature.ts'],
    ['../component.js', 'src/component.tsx'],
    ['../esm.mjs', 'src/esm.mts'],
    ['../legacy.cjs', 'src/legacy.cts'],
    ['../types.js', 'src/types.d.ts'],
    ['../declaration', 'src/declaration.d.mts'],
    ['../ui', 'src/ui/index.tsx'],
    ['src', 'src/index.ts'],
    ['src/core/util.js', 'src/core/util.ts'],
    ['../primary', 'src/primary.ts', 'src/primary.d.ts', 'src/primary/index.ts'],
    ['../component', 'src/component.tsx', 'src/component.d.ts'],
    ['../esm', 'src/esm.mts', 'src/esm.d.mts'],
    ['../legacy', 'src/legacy.cts', 'src/legacy.d.cts'],
    ['../directory', 'src/directory/index.ts', 'src/directory/index.d.ts'],
    ['../ts', 'src/ts/index.d.ts'],
    ['../mts', 'src/mts/index.d.mts'],
    ['../cts', 'src/cts/index.d.cts'],
    ['@pkg', index],
    ['@pkg/app/foo', 'src/app/src/foo.ts'],
    ['@pkg/application/foo', 'src/application/foo.ts'],
    ['../app/foo.js', 'src/app/foo.ts'],
    ['zod', undefined, 'src/zod.ts'],
    ['../absent', undefined],
    ['../config.json', undefined, 'src/config.json'],
    ['../../scripts/setup.ts', undefined, 'scripts/setup.ts'],
  ];
  for (const [, file, ...others] of cases) {
    if (file) {
      write(file);
    }
    for (const other of others) {
      write(other);
    }
  }
  const aliases = { '@pkg': 'src', '@pkg/app': 'src/app/src' };
  write('src/nested/caller.ts', cases.map(([specifier]) => `import '${specifier}';`).join('\n'));
  const scan = scanArchitectureSources(root, { ...base, aliases });
  expect(
    scan.references.map(({ specifier, resolvedImport }) => [specifier, resolvedImport]),
  ).toEqual(cases.map(([specifier, file]) => [specifier, file]));
});

it('rejects a partial graph after a syntax error, an incomplete facade scan or a missing entrypoint', () => {
  write('src/broken.ts', 'import {');
  expect(() => scanArchitectureSources(root, base)).toThrow('Could not parse src/broken.ts');
  write('src/broken.ts');
  const ordinary = scanArchitectureSources(root, base);
  expect(() => buildArchitectureReport(root, base, ordinary)).toThrow('includeFacade: true');
  const full = scanArchitectureSources(root, base, { includeFacade: true });
  for (const missing of ['src/missing.ts', '../outside.ts']) {
    const expectedError = 'not in the checked source tree';
    expect(() => buildArchitectureReport(root, base, full, [missing])).toThrow(expectedError);
  }
});

const invalidList = 'forbiddenDependencies must be an array';
it.each([
  [{ layers: undefined }, 'must define a layers array'],
  [{ tierOrder: ['core', 'ghost'] }, 'tierOrder contains unknown layer "ghost"'],
  [{ tierOrder: ['core'] }, 'tierOrder must list every layer'],
  [{ maxStronglyConnectedComponentSize: 0 }, 'must be a positive integer'],
  [
    {
      layers: [
        facade,
        { ...core, allowedDependencies: ['facade'], forbiddenDependencies: ['facade'] },
      ],
    },
    'both allows and forbids',
  ],
  [{ layers: [{ ...core, forbiddenDependencies: 'core' }] }, invalidList],
  [{ publicFacade: undefined }, 'existing publicFacade file'],
  [{ publicFacade: 'src' }, 'existing publicFacade file'],
  [{ leafLayers: ['core', 'core'] }, 'must be unique, known layer names'],
  [{ leafLayers: ['missing'] }, 'must be unique, known layer names'],
  [{ leafLayers: 'core' }, 'leafLayers must be an array'],
  [{ layers: [core, core] }, 'duplicate layer "core"'],
  [{ layers: [{ ...core, name: undefined }] }, 'layer without a name'],
  [{ layers: [{ ...core, roots: [] }] }, 'must declare roots'],
  [{ layers: [{ ...core, roots: ['src/missing'] }] }, 'root "src/missing" does not exist'],
  [{ layers: [{ ...core, allowedExternal: ['zod', ''] }] }, 'invalid allowedExternal entry'],
  [{ layers: [{ ...core, allowedImportPaths: ['src/core'] }] }, 'invalid allowedImportPaths entry'],
  [{ layers: [{ ...core, allowedDependencies: undefined }] }, 'must declare allowedDependencies'],
  [{ layers: [{ ...core, allowedDependencies: ['missing'] }] }, 'unknown dependency "missing"'],
  [{ aliases: { '@missing': 'src/missing' } }, 'points to missing path "src/missing"'],
  [{ layers: [core, { ...core, name: 'nested', roots: ['src/core/nested'] }] }, 'overlap'],
] as const)('rejects invalid layer config %j', (override, message) => {
  write('src/core/nested/file.ts');
  write(layersFile, JSON.stringify({ ...base, ...override }));
  expect(() => readLayerConfig(root)).toThrow(message);
});

it('locks the public contracts leaf and classifies the evaluator port and Node adapter', () => {
  const config = readLayerConfig(process.cwd());
  expect(config.leafLayers).toContain('contracts');
  expect(getLayerForFile('src/contracts.ts', config)).toBe('contracts');
  const contracts = config.layers.find((layer) => layer.name === 'contracts');
  expect(contracts?.allowedExternal).toEqual(['zod']);
  for (const name of ['core', 'legacy-runtime']) {
    const actual = config.layers.find((layer) => layer.name === name)?.allowedDependencies;
    expect(actual).toContain('contracts');
  }
  expect(getLayerForFile('src/evaluator/runtime.ts', config)).toBe('legacy-runtime');
  expect(getLayerForFile('src/node/evaluatorRuntime.ts', config)).toBe('node');
});

it('checks external package roots, builtin subpaths, internal imports and facade access from a leaf', () => {
  const allowedExternal = ['zod', 'fs', '@scoped/pkg'];
  const roots = ['src/leaf'];
  const policy = {
    ...base,
    leafLayers: ['leaf'],
    layers: [...base.layers, { name: 'leaf', roots, allowedDependencies: [], allowedExternal }],
  };
  write(index, "export * from './core/a';");
  const importer = 'src/leaf/a.ts';
  write('src/leaf/peer.ts');
  write('src/core/a.ts', "import 'node:crypto'; import 'lodash'; import '../index';");
  write(
    importer,
    `
    import './peer'; import 'zod/v4'; import '@scoped/pkg/sub'; import 'node:fs'; import 'node:fs/promises';
    import './shared.js'; import '/abs/path'; import '#internal';
    import 'node:crypto'; import 'lodash'; import '@scoped/other/sub';
    import '../index'; import 'src/core/a';`,
  );
  const descriptions = findViolations(root, policy).map(
    ({ kind, importer, importerLayer, imported, importedLayer }) =>
      [kind, `${importerLayer} ${importer}`, `${importedLayer} ${imported}`].join(': '),
  );
  expect(descriptions.sort()).toEqual([
    'facade: core src/core/a.ts: facade src/index.ts',
    'facade: leaf src/leaf/a.ts: facade src/index.ts',
    'leaf-external: leaf src/leaf/a.ts: external @scoped/other/sub',
    'leaf-external: leaf src/leaf/a.ts: external lodash',
    'leaf-external: leaf src/leaf/a.ts: external node:crypto',
    'leaf: leaf src/leaf/a.ts: core src/core/a.ts',
    'leaf: leaf src/leaf/a.ts: facade src/index.ts',
  ]);
});

it('checks exact allowed paths for imports, types, re-exports and deferred loads without edge growth', () => {
  write(types);
  write(types + 'x');
  write('src/b/private.ts');
  write(
    entry,
    `import '@pkg/b/types';
    import '@pkg/b/types.tsx';
    export type X = import('@pkg/b/private').X;
    export { x } from '@pkg/b/private';
    import('src/b/private');`,
  );
  const policy = { ...graph, aliases: { '@pkg': 'src' } };
  const restricted = { ...a, allowedImportPaths: [types] };
  project({ ...policy, layers: [facade, restricted, b] }, { 'a -> b': 5 });
  const { stderr } = run(checker, 1);
  expect(stderr).toContain('src/a/entry.ts (a) imports src/b/types.tsx (b)');
  const violations = (caller: LayerConfig['layers'][number]) =>
    findViolations(root, { ...policy, layers: [facade, caller, b] })
      .map((v) => `${v.kind}: ${v.specifier} -> ${v.imported}`)
      .sort();
  const paths = [
    '@pkg/b/private -> src/b/private.ts',
    '@pkg/b/private -> src/b/private.ts',
    '@pkg/b/types.tsx -> src/b/types.tsx',
    'src/b/private -> src/b/private.ts',
  ];
  expect(violations(a)).toEqual([]);
  expect(violations(restricted)).toEqual(paths.map((path) => 'path: ' + path));
  const all = [...paths, '@pkg/b/types -> src/b/types.ts'].sort();
  const actual = violations({ ...restricted, allowedDependencies: [] });
  expect(actual).toEqual(all.map((path) => 'layer: ' + path));
});

const a = { name: 'a', roots: ['src/a'], allowedDependencies: ['b'] };
const b = { name: 'b', roots: ['src/b'], allowedDependencies: ['a'] };
const graph = { publicFacade: index, layers: [facade, a, b] };
const entry = 'src/a/entry.ts';
const types = 'src/b/types.ts';
const checker = 'checkArchitectureBoundaries';
const generate = 'regenerateEdgeBaseline';

function project(config: LayerConfig, baseline?: Record<string, number>) {
  write(layersFile, JSON.stringify(config));
  if (baseline) {
    write(baselineFile, JSON.stringify(baseline));
  }
  fs.mkdirSync(path.join(root, 'scripts'));
  for (const name of [checker, generate, 'architectureUtils']) {
    const file = `scripts/${name}.ts`;
    fs.copyFileSync(file, path.join(root, file));
  }
  write('package.json', '{"type":"module"}');
  fs.symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'junction');
}

function run(script: string, expectedStatus: number, ...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), `scripts/${script}.ts`, ...args],
    { cwd: root, encoding: 'utf8' },
  );
  expect(result.status, result.stderr || result.stdout).toBe(expectedStatus);
  return result;
}

it('reports type and value cycles, normalized entrypoint reach and the limits of the scan as JSON', () => {
  const shared = { name: 'shared', roots: ['internal/shared'], allowedDependencies: [] };
  const config = {
    ...graph,
    layers: [...graph.layers, shared],
    ignoredRoots: ['src/a/ignored'],
    maxStronglyConnectedComponentSize: 2,
  };
  const ignored = 'src/a/ignored/load.ts';
  const declaration = 'src/a/types.d.ts';
  const later = 'src/a/later.ts';
  const resolved = 'src/a/resolved.ts';
  write('internal/shared/index.ts');
  write(index, "export * from './a/entry';");
  write(
    entry,
    `import type { B } from '../b/types';
import('./later'); require.resolve('./resolved');
import './missing'; import 'packages/missing'; import 'internal/shared/missing';
import(target); import 'external'; import './ignored/load'; import type { A } from './types.d.ts';`,
  );
  write(types, "import type { A } from '../a/entry';");
  write(later, "import './later';");
  write(resolved);
  write(ignored, "import 'hidden';");
  write(declaration);
  project(config, { 'a -> b': 1, 'b -> a': 1 });
  const names = [
    './src/index.ts',
    'src\\index.ts',
    'src/nested/../index.ts',
    path.join(root, index),
    later,
  ];
  const { stdout, stderr } = run(checker, 0, '--json', ...names.map((p) => '--entrypoint=' + p));
  expect(stderr).toContain('Architecture boundaries passed.');
  const { views, entrypoints, unresolvedInternal, unscannedInternal, computedReferences } =
    JSON.parse(stdout);
  expect(views.type.fileCycles).toEqual([[entry, types]]);
  expect(views.value.fileCycles).toEqual([[later]]);
  expect(views.combined.edges).toEqual([
    { from: 'a', to: 'b', count: 1, files: [entry] },
    { from: 'b', to: 'a', count: 1, files: [types] },
  ]);
  expect(views.combined.layerCycles).toEqual([['a', 'b']]);
  expect(Object.keys(entrypoints).sort()).toEqual([later, index]);
  expect(entrypoints[later].value.files).toEqual([later]);
  const { combined, value, valueAndDeferred } = entrypoints[index];
  expectEqualFields(value, { files: [entry, ignored, index], externalSpecifiers: ['external'] });
  expect(valueAndDeferred.files).toEqual([entry, ignored, later, index]);
  expect(combined.files).toEqual([entry, ignored, later, resolved, declaration, types, index]);
  const missing = ['./missing', 'packages/missing', 'internal/shared/missing'].map((specifier) => ({
    importer: entry,
    specifier,
    line: 3,
  }));
  expect(unresolvedInternal).toMatchObject(missing);
  expect(value.unresolvedReferences).toMatchObject(missing);
  const expected = [{ resolvedImport: ignored }, { resolvedImport: declaration }];
  expect(unscannedInternal).toMatchObject(expected);
  expect(value.unscannedInternal).toMatchObject([{ resolvedImport: ignored }]);
  expect(computedReferences).toMatchObject([{ importer: entry, kind: 'deferred', line: 4 }]);
  expect(value.computedReferences).toEqual([]);
  expect(valueAndDeferred.computedReferences).toEqual(computedReferences);
});

it('writes the live counts, reports improvements and fails the checker when one edge grows', () => {
  const c = { name: 'c', roots: ['src/c'], allowedDependencies: ['b', 'a'] };
  const allowedDependencies = ['b', 'c'];
  const tierOrder = ['facade', 'c', 'a', 'b'];
  project({ ...graph, layers: [facade, { ...a, allowedDependencies }, b, c], tierOrder });
  const next = 'src/a/second.ts';
  const third = 'src/c/main.ts';
  write(index, "export * from './a/entry';");
  write(entry, "import '../b/types.js'; export * from '../b/types.js';");
  write(next, "import '../b/types.js';");
  write(types, "import '../a/entry'; import '../a/second';");
  write(third, "import '../a/entry'; import '../b/types';");
  run(generate, 0);
  const expected = { 'a -> b': 3, 'b -> a': 2, 'c -> a': 1, 'c -> b': 1 };
  expect(JSON.parse(fs.readFileSync(path.join(root, baselineFile), 'utf8'))).toEqual(expected);
  write(types, "import '../a/entry';");
  write(third, "import '../a/entry';");
  const passing = run(checker, 0);
  expect(passing.stdout).toContain('2 cross-layer edge(s) shrank');
  expectSubstrings(() => passing.stdout, '2 edges / 4 references', 'a -> b: 3', 'c -> a: 1');
  write(next, "import '../b/types.js'; import('../b/types.js');");
  const { stderr, stdout } = run(checker, 1, '--json');
  expect(stderr).toContain('a -> b: 4 imports (was 3)');
  expect(JSON.parse(stdout).views.combined).toMatchObject({
    crossLayerReferences: 6,
    edges: expect.arrayContaining([{ from: 'a', to: 'b', count: 4, files: [entry, next] }]),
  });
});

it('fails on a layer cycle even when each import fits its baseline', () => {
  project({ ...graph, maxStronglyConnectedComponentSize: 1 }, { 'a -> b': 1, 'b -> a': 1 });
  write(entry, "import '../b/types';");
  write(types, "import '../a/entry';");
  expect(run(checker, 1).stderr).toContain('cycle: {a, b}');
});

it('fails for a transitive dependency lock and identifies a direct route when one appears', () => {
  const config = {
    ...graph,
    layers: [
      facade,
      { ...a, allowedDependencies: ['core'], forbiddenDependencies: ['b'] },
      { ...core, allowedDependencies: ['b'] },
      b,
    ],
  };
  project(config, { 'a -> core': 1, 'core -> b': 1 });
  write(entry, "import '../core/intermediate';");
  write('src/core/intermediate.ts', "import '../b/types';");
  write(types);
  const transitive = run(checker, 1).stderr;
  expectContains(transitive, 'a -> core -> b (forbidden)', entry, 'src/core/intermediate.ts');
  write(entry, "import '../b/types'; import '../core/intermediate';");
  expectContains(run(checker, 1).stderr, 'a -> b (forbidden)', 'a -> b: 1 imports (new edge)');
});

it('rejects unclassified source while excluding nested dependencies, declarations and ignored roots', () => {
  project({ ...base, ignoredRoots: ['src/__mocks__'] });
  write('src/core/a.ts');
  write('src/missing/a.ts');
  for (const file of [
    'src/core/types.d.ts',
    'src/core/module.d.mts',
    'src/core/common.d.cts',
    'src/app/node_modules/pkg/index.ts',
    'src/__mocks__/database.ts',
  ]) {
    write(file, 'import {');
  }
  const { stderr, stdout } = run(checker, 1, '--json');
  expect(stderr).toContain('- src/missing/a.ts');
  expect(JSON.parse(stdout).scope.sourceFiles).toBe(3);
});

it.each([
  ['a -> ghost', 2, 'invalid edge'],
  ['a -> b', 0, 'invalid import count'],
  ['a -> b', 1.5, 'invalid import count'],
] as const)('rejects %s = %s in the baseline', (key, count, error) => {
  write(baselineFile, JSON.stringify({ [key]: count }));
  expect(() => readEdgeBaseline(root, graph)).toThrow(error);
});

const directions = ['a -> unclassified', 'unclassified -> a'];
it.each(directions)('refuses to record %s in a baseline', (direction) => {
  write(entry, direction.startsWith('a ') ? "import '../other';" : '');
  write('src/other.ts', direction.startsWith('a ') ? '' : "import './a/entry';");
  const edges = computeCrossLayerEdges(root, graph);
  expect(findBackEdges(edges, ['a', 'b', 'facade'])).toEqual([]);
  expect(() => buildEdgeBaseline(edges, graph)).toThrow(
    `"${direction}" references an unknown layer`,
  );
});

it('refuses to record an edge whose destination layer was deleted after the scan', () => {
  const ghost = { name: 'ghost', roots: ['src/ghost'], allowedDependencies: [] };
  write(entry, "import '../ghost/adapter';");
  write('src/ghost/adapter.ts');
  const edges = computeCrossLayerEdges(root, { ...graph, layers: [...graph.layers, ghost] });
  expect(() => buildEdgeBaseline(edges, graph)).toThrow('"a -> ghost" references an unknown layer');
});

const expressions = ['1 as N', '1 satisfies N', '1 as typeof value'];
it.each(expressions)('finds a dependency inside a relational expression after %s', (expression) => {
  const source = `type N = number;
const value = 1;
const comparison = ${expression} <= require('threshold');`;

  const actual = extractModuleReferences(source, 'fixture.ts');
  expect(actual).toEqual([{ specifier: 'threshold', kind: 'value', syntax: 'require', line: 3 }]);
});

it('finds dependencies in TSX generic arrows and extends attributes', () => {
  const source = `const load = <T extends U>(value: T) => import('generic-target');
const element = <div extends={require('jsx-attribute')} />;`;

  expect(
    extractModuleReferences(source, 'fixture.tsx').map(({ specifier, kind }) => [specifier, kind]),
  ).toEqual([
    ['generic-target', 'deferred'],
    ['jsx-attribute', 'value'],
  ]);
});

it('visits dependencies in computed object and class keys', () => {
  const source = `const registry = { [require.resolve('object-key')]: true };
class Registry {
  [require('class-key')]() { return import('method-body'); }
}`;

  expect(
    extractModuleReferences(source, 'fixture.ts').map(({ specifier, kind }) => [specifier, kind]),
  ).toEqual([
    ['object-key', 'resolution'],
    ['class-key', 'value'],
    ['method-body', 'deferred'],
  ]);
});

it.each([
  ['broken.ts', 'import {'],
  ['decorated.ts', "import 'before';\nexport @d bogus C {}"],
  ['type-argument.ts', "import 'before';\nf<class>(h);"],
  ['broken.tsx', "import 'before';\nx = <T extends U>(x)</T>;"],
])('fails on invalid syntax in %s instead of reporting a partial graph', (file, source) => {
  expect(() => extractModuleReferences(source, file)).toThrow(`Could not parse ${file}:`);
});
