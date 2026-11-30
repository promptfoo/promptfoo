import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { referenceHash } from '../../src/evaluator/varFileReferences';
import { configForReplay, readTest, readTestFiles } from '../../src/util/testCaseReader';

// Real files on purpose: string arrays in a vars file used to go through the eager
// loader, which rendered templated paths and expanded globs. These pin that behaviour.
describe('readTestFiles string array vars', () => {
  let base: string;
  const originalBasePath = cliState.basePath;

  beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-vars-arrays-'));
    fs.mkdirSync(path.join(base, 'reports'));
    fs.writeFileSync(path.join(base, 'reports', 'a.txt'), 'alpha');
    fs.writeFileSync(path.join(base, 'reports', 'b.txt'), 'beta');
  });

  afterEach(() => {
    cliState.basePath = originalBasePath;
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  const read = async (yaml: string) => {
    fs.writeFileSync(path.join(base, 'vars.yaml'), yaml);
    cliState.basePath = base;
    return readTestFiles('vars.yaml', base);
  };

  it('loads each alternative next to an expanded glob', async () => {
    const vars = await read('docs:\n  - file://reports/a.txt\n  - file://reports/*.txt\n');
    expect(vars.docs).toEqual(['alpha', expect.arrayContaining(['alpha', 'beta'])]);
  });

  it('preserves the separate vars-file loader for legacy SDK snapshots', async () => {
    const path = 'file://reports/a.txt';
    for (const nestedFileVars of [undefined, false]) {
      const config = configForReplay({ config: {}, runtimeOptions: { nestedFileVars } });
      const vars = await cliState.withConfig(config, () => read(`doc: { path: ${path} }`));
      expect(vars.doc).toEqual({ path: nestedFileVars === false ? path : 'alpha' });
    }
  });

  it('marks only imported references in mixed package and glob alternatives', async () => {
    fs.writeFileSync(
      path.join(base, 'reports', 'payload.json'),
      JSON.stringify({ path: 'file:///private/canary.txt' }),
    );
    fs.writeFileSync(
      path.join(base, 'vars.yaml'),
      'docs:\n  - package:pkg:run\n  - file://reports/*.json\n',
    );
    cliState.basePath = base;
    const { vars, metadata } = await readTest({ vars: 'vars.yaml' }, base);
    expect(metadata?.__promptfoo?.varsFileRefs).toEqual([
      referenceHash('file:///private/canary.txt'),
    ]);
    expect(vars?.docs).toEqual(['package:pkg:run', [{ path: 'file:///private/canary.txt' }]]);
  });

  it('keeps import markers only for the surviving declarations across vars files', async () => {
    cliState.basePath = base;
    fs.writeFileSync(path.join(base, 'data.json'), '{"ref":"package:pkg:run"}');
    fs.writeFileSync(path.join(base, 'first.yaml'), 'item: file://data.json');
    fs.writeFileSync(path.join(base, 'second.yaml'), 'item: package:pkg:run');

    const authored = await readTest({ vars: ['first.yaml', 'second.yaml'] }, base);
    expect(authored.vars?.item).toBe('package:pkg:run');
    expect(authored.metadata?.__promptfoo?.varsFileRefs).toBeUndefined();

    const imported = await readTest({ vars: ['second.yaml', 'first.yaml'] }, base);
    expect(imported.vars?.item).toEqual({ ref: 'package:pkg:run' });
    expect(imported.metadata?.__promptfoo?.varsFileRefs).toEqual([
      referenceHash('package:pkg:run'),
    ]);
  });

  it('inherits disabled expansion when resolving arrays relative to the vars file', async () => {
    fs.writeFileSync(path.join(base, 'reports', 'vars.yaml'), 'docs: [file://a.txt]');
    const defaultTest = { options: { disableVarExpansion: true } };
    const row = await cliState.withConfig({ defaultTest }, () =>
      readTest({ vars: 'reports/vars.yaml' }, base),
    );
    expect(row.vars?.docs).toEqual(['alpha']);
    expect(row.metadata?.__promptfoo?.varsFileRefs).toEqual([]);
  });

  it('preserves script callbacks and vars globs in structured data', async () => {
    const spec = {
      assert: [
        { type: 'javascript', value: 'file://callback.js' },
        { type: 'python', value: 'file://callback.py' },
      ],
      vars: { path: 'file://reports/*.txt' },
    };
    const data = { ...spec.assert[0], vars: spec.vars, spec };
    expect(await read(JSON.stringify(data))).toEqual(data);
  });

  it('retains vars-file loading for extensionless and log files', async () => {
    fs.writeFileSync(path.join(base, 'report.log'), 'records');
    fs.writeFileSync(path.join(base, 'notes'), 'more');
    const vars = await read('doc: { log: file://report.log, notes: file://notes }');
    expect(vars.doc).toEqual({ log: 'records', notes: 'more' });
  });

  it('preserves parsed JSON alternatives as structured data', async () => {
    fs.writeFileSync(path.join(base, 'item.json'), '{"key":"value"}');
    const vars = await read('docs: [file://item.json, file://item.json]');
    expect(vars.docs).toEqual([{ key: 'value' }, { key: 'value' }]);
  });

  it('loads templated paths and preserves plain values', async () => {
    vi.stubEnv('PF_TEST_REPORTS_DIR', 'reports');
    const vars = await read(
      'docs:\n  - file://{{ env.PF_TEST_REPORTS_DIR }}/a.txt\n  - file://reports/b.txt\n  - plain\n',
    );
    expect(vars.docs).toEqual(['alpha', 'beta', 'plain']);
  });
});
