import { expect, it } from 'vitest';
import { loadYaml } from './yaml';

it('loads the legacy config tags and applies merge defaults in the site validator', () => {
  expect(
    loadYaml(`
defaults: &defaults { enabled: true, attempts: 2 }
provider: { <<: *defaults, attempts: 0 }
date: 0001-01-01
payload: !!binary SGVsbG8=
ordered: !!omap [{a: 1}]
pairs: !!pairs [{b: 2}]
labels: !!set {c: null}
optional:
...
`),
  ).toEqual({
    defaults: { enabled: true, attempts: 2 },
    provider: { enabled: true, attempts: 0 },
    date: new Date('0001-01-01T00:00:00Z'),
    payload: new Uint8Array([72, 101, 108, 108, 111]),
    ordered: [{ a: 1 }],
    pairs: [['b', 2]],
    labels: { c: null },
    optional: null,
  });
  expect(() => loadYaml('!!set {a: not-null}')).toThrow(/cannot resolve a set item/);
});

it('accepts an empty stream but rejects additional config documents', () => {
  expect(loadYaml('# comment only')).toBeUndefined();
  expect(() => loadYaml('provider: echo\n---\nprovider: other')).toThrow(/single document/);
});

it('rejects invalid aliased sources and honors the merge work limit', () => {
  expect(() =>
    loadYaml('sources: &sources [{allowed: true}, injected]\nmerged: {<<: *sources}'),
  ).toThrow(/cannot merge mappings/);
  const content = 'merged: {<<: [{}, {}, {}]}';
  expect(loadYaml(content, { maxTotalMergeKeys: 3 })).toEqual({ merged: {} });
  expect(() => loadYaml(content, { maxTotalMergeKeys: 2 })).toThrow(/maxTotalMergeKeys/);
});
