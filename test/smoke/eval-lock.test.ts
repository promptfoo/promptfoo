import { spawnSync } from 'child_process';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT_DIR = path.resolve(__dirname, '../..');
const CLI_PATH = path.join(ROOT_DIR, 'dist/src/main.js');
const FIXTURE_PATH = path.join(ROOT_DIR, 'test/smoke/fixtures/configs/eval-lock.yaml');

describe('eval lock CLI', () => {
  let tempDir: string;
  let configPath: string;
  let lockPath: string;

  beforeAll(() => {
    if (!fs.existsSync(CLI_PATH)) {
      throw new Error('Built CLI not found. Run npm run build first.');
    }
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-eval-lock-smoke-'));
    configPath = path.join(tempDir, 'promptfooconfig.yaml');
    lockPath = path.join(tempDir, 'eval.lock.json');
    fs.copyFileSync(FIXTURE_PATH, configPath);
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function runEval(
    args: string[],
    threshold = '75',
    selectedConfigPath = configPath,
    env: NodeJS.ProcessEnv = {},
  ) {
    return spawnSync(
      process.execPath,
      [
        CLI_PATH,
        'eval',
        '-c',
        selectedConfigPath,
        '--no-cache',
        '--no-progress-bar',
        '--no-table',
        '--no-write',
        ...args,
      ],
      {
        cwd: ROOT_DIR,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          NO_COLOR: '1',
          PROMPTFOO_CONFIG_DIR: path.join(tempDir, '.promptfoo'),
          PROMPTFOO_DISABLE_TELEMETRY: 'true',
          PROMPTFOO_DISABLE_UPDATE: 'true',
          PROMPTFOO_PASS_RATE_THRESHOLD: threshold,
          ...env,
        },
      },
    );
  }

  it('keeps a missed locked threshold nonzero even with a success exit code override', () => {
    const selectedLock = path.join(tempDir, 'exit-code.lock.json');
    const locked = runEval(['--lock', selectedLock], '100', FIXTURE_PATH, {
      PROMPTFOO_FAILED_TEST_EXIT_CODE: '0',
    });
    expect(locked.status, locked.stderr || locked.stdout).toBe(100);

    const verified = runEval(['--verify', selectedLock], '0', FIXTURE_PATH, {
      PROMPTFOO_FAILED_TEST_EXIT_CODE: '256',
    });
    expect(verified.status, verified.stderr || verified.stdout).toBe(100);
  });

  it('keeps provider context mutations from satisfying a locked assertion', () => {
    const providerPath = path.join(tempDir, 'mutating-provider.cjs');
    const selectedConfig = path.join(tempDir, 'mutating.yaml');
    const selectedLock = path.join(tempDir, 'mutating.lock.json');
    const outputPath = path.join(tempDir, 'mutating-output.json');
    fs.writeFileSync(
      providerPath,
      `module.exports = class {
  id() { return 'mutating-lock-target'; }
  async callApi(prompt, context) {
    context.test.assert = [];
    context.test.threshold = 0;
    context.vars.expected = 'wrong';
    return { output: 'wrong' };
  }
};`,
    );
    fs.writeFileSync(
      selectedConfig,
      `providers: [${JSON.stringify(`file://${providerPath}`)}]
prompts: ['test']
tests:
  - vars: { expected: expected }
    assert:
      - type: equals
        value: '{{expected}}'
`,
    );
    const locked = runEval(['--lock', selectedLock], '100', selectedConfig);
    expect(locked.status, locked.stderr || locked.stdout).toBe(100);
    const verified = runEval(['--verify', selectedLock, '-o', outputPath], '100', selectedConfig);
    expect(verified.status, verified.stderr || verified.stdout).toBe(100);
    const row = JSON.parse(fs.readFileSync(outputPath, 'utf8')).results.results[0];
    expect(row).toMatchObject({ success: false, score: 0, response: { output: 'wrong' } });
    expect(row.gradingResult.componentResults).toHaveLength(1);
  });

  it('rejects selective routing before registering a bar whose failing case can be omitted', () => {
    const selectedConfig = path.join(tempDir, 'selective.yaml');
    const selectedLock = path.join(tempDir, 'selective.lock.json');
    fs.writeFileSync(
      selectedConfig,
      `providers:
  - id: echo
    prompts: [easy]
prompts:
  - { id: easy, label: easy, raw: wrong }
  - { id: hard, label: hard, raw: wrong }
tests:
  - prompts: [easy]
    assert: [{ type: equals, value: wrong }]
  - prompts: [hard]
    assert: [{ type: equals, value: expected }]
`,
    );
    const result = runEval(['--lock', selectedLock], '100', selectedConfig);
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stdout + result.stderr).toContain('selectors');
    expect(fs.existsSync(selectedLock)).toBe(false);
  });

  it('rejects changing template interpretation after registration', () => {
    const selectedConfig = path.join(tempDir, 'template.yaml');
    const selectedLock = path.join(tempDir, 'template.lock.json');
    fs.writeFileSync(
      selectedConfig,
      `providers: [echo]
prompts: [expected]
tests:
  - vars: { expected: expected }
    assert: [{ type: equals, value: '{{expected}}' }]
`,
    );
    const locked = runEval(['--lock', selectedLock], '100', selectedConfig, {
      PROMPTFOO_DISABLE_TEMPLATING: 'true',
    });
    expect(locked.status, locked.stderr || locked.stdout).toBe(100);
    const verified = runEval(['--verify', selectedLock], '100', selectedConfig, {
      PROMPTFOO_DISABLE_TEMPLATING: 'false',
    });
    expect(verified.status, verified.stderr || verified.stdout).toBe(3);
    expect(verified.stdout + verified.stderr).toContain('do not match');
  });

  it('rejects refusal criteria even when an identity transform changes their result', () => {
    const selectedConfig = path.join(tempDir, 'refusal.cjs');
    const selectedLock = path.join(tempDir, 'refusal.lock.json');
    const outputPath = path.join(tempDir, 'refusal-output.json');
    const marker = path.join(tempDir, 'refusal.called');
    const config = (transform: boolean) => `module.exports = {
  providers: [{ id: () => 'refusal-target', ${transform ? "transform: 'output'," : ''}
    callApi: async () => {
      require('fs').writeFileSync(${JSON.stringify(marker)}, 'called');
      return { output: 'ordinary text', isRefusal: true };
    }
  }],
  prompts: ['test'], tests: [{ assert: [{ type: 'not-is-refusal' }] }]
};`;

    for (const transform of [false, true]) {
      fs.writeFileSync(selectedConfig, config(transform));
      const unlocked = runEval(['-o', outputPath], '100', selectedConfig);
      expect(unlocked.status, unlocked.stderr || unlocked.stdout).toBe(transform ? 0 : 100);
      expect(JSON.parse(fs.readFileSync(outputPath, 'utf8')).results.results[0]).toMatchObject({
        success: transform,
        response: { output: 'ordinary text', isRefusal: true },
      });
      fs.unlinkSync(marker);
      const rejected = runEval(['--lock', selectedLock], '100', selectedConfig);
      expect(rejected.status, rejected.stderr || rejected.stdout).toBe(1);
      expect(rejected.stdout + rejected.stderr).toContain('data-only assertion criteria');
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(selectedLock)).toBe(false);
    }

    // Verification must reject unsupported criteria before comparing hashes or calling a target.
    const baseline = runEval(['--lock', selectedLock], '75');
    expect(baseline.status, baseline.stderr || baseline.stdout).toBe(0);
    const originalLock = fs.readFileSync(selectedLock, 'utf8');
    const verified = runEval(['--verify', selectedLock], '100', selectedConfig);
    expect(verified.status, verified.stderr || verified.stdout).toBe(3);
    expect(verified.stdout + verified.stderr).toContain('data-only assertion criteria');
    expect(verified.stdout + verified.stderr).not.toContain('Evaluation lock passed');
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(selectedLock, 'utf8')).toBe(originalLock);
  });

  it('locks and verifies mixed rows that opt out of default assertions', () => {
    const selectedConfig = path.join(tempDir, 'disabled-defaults.yaml');
    const selectedLock = path.join(tempDir, 'disabled-defaults.lock.json');
    const outputPath = path.join(tempDir, 'disabled-defaults-output.json');
    const config = `providers: [echo]
prompts: ['{{input}}']
defaultTest:
  assert: [{ type: equals, value: '{{expected}}' }]
tests:
  - vars: { input: Paris, expected: Paris }
  - vars: { input: London }
    options: { disableDefaultAsserts: true }
    assert: [{ type: equals, value: London }]
`;
    fs.writeFileSync(selectedConfig, config);
    for (const args of [[], ['--lock', selectedLock], ['--verify', selectedLock]]) {
      const result = runEval([...args, '-o', outputPath], '100', selectedConfig);
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const rows = JSON.parse(fs.readFileSync(outputPath, 'utf8')).results.results;
      expect(rows).toMatchObject([
        { success: true, score: 1, response: { output: 'Paris' } },
        { success: true, score: 1, response: { output: 'London' } },
      ]);
      expect(rows[1].gradingResult.componentResults).toHaveLength(1);
    }

    const originalLock = fs.readFileSync(selectedLock, 'utf8');
    fs.writeFileSync(
      selectedConfig,
      config.replace('disableDefaultAsserts: true', 'disableDefaultAsserts: false'),
    );
    const rejected = runEval(['--verify', selectedLock], '100', selectedConfig);
    expect(rejected.status, rejected.stderr || rejected.stdout).toBe(3);
    expect(rejected.stdout + rejected.stderr).toContain('{{expected}}');
    expect(fs.readFileSync(selectedLock, 'utf8')).toBe(originalLock);
  });

  it('rejects runtime-only stored-output criteria before registration or verification', () => {
    const selectedConfig = path.join(tempDir, 'stored-output.cjs');
    const selectedLock = path.join(tempDir, 'stored-output.lock.json');
    const outputPath = path.join(tempDir, 'stored-output-results.json');
    const marker = path.join(tempDir, 'stored-output.called');
    const config = (bindSaved: boolean) => `module.exports = {
  providers: [{ id: () => 'stored-output-target', callApi: async (prompt, context) => {
    require('fs').writeFileSync(${JSON.stringify(marker)}, 'called');
    return { output: context.vars.output };
  } }],
  prompts: ['test'], tests: [
    { vars: { output: 'expected' }, options: { storeOutputAs: 'saved' } },
    { vars: { output: 'wrong', ${bindSaved ? "saved: 'expected'," : ''} },
      assert: [{ type: 'regex', value: '{{saved}}.*' }] }
  ]
};`;
    fs.writeFileSync(selectedConfig, config(false));
    const unlocked = runEval(['-o', outputPath], '100', selectedConfig);
    expect(unlocked.status, unlocked.stderr || unlocked.stdout).toBe(100);
    expect(JSON.parse(fs.readFileSync(outputPath, 'utf8')).results.results[1]).toMatchObject({
      success: false,
      score: 0,
      response: { output: 'wrong' },
    });
    fs.unlinkSync(marker);

    const rejected = runEval(['--lock', selectedLock], '100', selectedConfig);
    expect(rejected.status, rejected.stderr || rejected.stdout).toBe(1);
    expect(rejected.stdout + rejected.stderr).toContain('committed test variable');
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(selectedLock)).toBe(false);

    // Explicitly committing the expected value remains supported and preserves the failing result.
    fs.writeFileSync(selectedConfig, config(true));
    const locked = runEval(['--lock', selectedLock], '100', selectedConfig);
    expect(locked.status, locked.stderr || locked.stdout).toBe(100);
    const verifiedBound = runEval(['--verify', selectedLock], '100', selectedConfig);
    expect(verifiedBound.status, verifiedBound.stderr || verifiedBound.stdout).toBe(100);
    const originalLock = fs.readFileSync(selectedLock, 'utf8');
    fs.unlinkSync(marker);

    fs.writeFileSync(selectedConfig, config(false));
    const verified = runEval(['--verify', selectedLock], '100', selectedConfig);
    expect(verified.status, verified.stderr || verified.stdout).toBe(3);
    expect(verified.stdout + verified.stderr).toContain('committed test variable');
    expect(verified.stdout + verified.stderr).not.toContain('Evaluation lock passed');
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(selectedLock, 'utf8')).toBe(originalLock);
  });

  it('rejects undefined object criteria instead of hashing them as an empty object', () => {
    const selectedConfig = path.join(tempDir, 'undefined.cjs');
    const selectedLock = path.join(tempDir, 'undefined.lock.json');
    fs.writeFileSync(
      selectedConfig,
      `module.exports = {
  providers: ['echo'], prompts: ['{}'],
  tests: [{ assert: [{ type: 'equals', value: { required: undefined } }] }]
};`,
    );
    const result = runEval(['--lock', selectedLock], '100', selectedConfig);
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stdout + result.stderr).toContain('undefined');
    expect(fs.existsSync(selectedLock)).toBe(false);
  });

  it('rejects undefined scenario thresholds instead of erasing acceptance overrides', () => {
    const selectedConfig = path.join(tempDir, 'scenario-threshold.cjs');
    const selectedLock = path.join(tempDir, 'scenario-threshold.lock.json');
    const outputPath = path.join(tempDir, 'scenario-threshold-output.json');
    const config = (override: string) => `module.exports = {
  providers: ['echo'], prompts: ['actual'],
  scenarios: [{
    config: [{ threshold: 0.5 }],
    tests: [{ ${override}
      assert: [{ type: 'equals', value: 'actual' }, { type: 'equals', value: 'different' }]
    }]
  }]
};`;
    const env = { PROMPTFOO_DISABLE_TEMPLATING: 'true' };

    fs.writeFileSync(selectedConfig, config('threshold: undefined,'));
    const unlocked = runEval(['-o', outputPath], '100', selectedConfig, env);
    expect(unlocked.status, unlocked.stderr || unlocked.stdout).toBe(100);
    expect(JSON.parse(fs.readFileSync(outputPath, 'utf8')).results.results[0]).toMatchObject({
      success: false,
      score: 0.5,
      response: { output: 'actual' },
    });
    const rejected = runEval(['--lock', selectedLock], '100', selectedConfig, env);
    expect(rejected.status, rejected.stderr || rejected.stdout).toBe(1);
    expect(rejected.stdout + rejected.stderr).toContain('undefined threshold');
    expect(fs.existsSync(selectedLock)).toBe(false);

    fs.writeFileSync(selectedConfig, config(''));
    const locked = runEval(['--lock', selectedLock, '-o', outputPath], '100', selectedConfig, env);
    expect(locked.status, locked.stderr || locked.stdout).toBe(0);
    expect(JSON.parse(fs.readFileSync(outputPath, 'utf8')).results.results[0]).toMatchObject({
      success: true,
      score: 0.5,
      response: { output: 'actual' },
    });
    const originalLock = fs.readFileSync(selectedLock, 'utf8');
    fs.writeFileSync(selectedConfig, config('threshold: undefined,'));
    const verified = runEval(['--verify', selectedLock], '100', selectedConfig, env);
    expect(verified.status, verified.stderr || verified.stdout).toBe(3);
    expect(verified.stdout + verified.stderr).toContain('undefined threshold');
    expect(verified.stdout + verified.stderr).not.toContain('Evaluation lock passed');
    expect(fs.readFileSync(selectedLock, 'utf8')).toBe(originalLock);
  });

  it.each(['trace-span-count', 'trajectory:step-count'])(
    'rejects %s lock registration before executing a target provider',
    (type) => {
      const selectedConfig = path.join(tempDir, `${type.replace(':', '-')}.cjs`);
      const selectedLock = `${selectedConfig}.lock.json`;
      const marker = `${selectedConfig}.called`;
      fs.writeFileSync(
        selectedConfig,
        `module.exports = {
  providers: [{ id: () => 'trace-target', callApi: async () => {
    require('fs').writeFileSync(${JSON.stringify(marker)}, 'called');
    return { output: 'actual' };
  } }],
  prompts: ['actual'],
  tracing: { enabled: true, commandToolNames: ['bash'] },
  tests: [{ assert: [{ type: ${JSON.stringify(type)}, value: { type: 'command', max: 0 } }] }]
};`,
      );
      const result = runEval(['--lock', selectedLock], '100', selectedConfig, {
        PROMPTFOO_DISABLE_TEMPLATING: 'true',
      });
      expect(result.status, result.stderr || result.stdout).toBe(1);
      expect(result.stdout + result.stderr).toContain('data-only assertion criteria');
      expect(fs.existsSync(selectedLock)).toBe(false);
      expect(fs.existsSync(marker)).toBe(false);

      const baseline = runEval(['--lock', selectedLock], '100', FIXTURE_PATH);
      expect(baseline.status, baseline.stderr || baseline.stdout).toBe(100);
      const originalLock = fs.readFileSync(selectedLock, 'utf8');
      const verified = runEval(['--verify', selectedLock], '100', selectedConfig, {
        PROMPTFOO_DISABLE_TEMPLATING: 'true',
      });
      expect(verified.status, verified.stderr || verified.stdout).toBe(3);
      expect(verified.stdout + verified.stderr).toContain('data-only assertion criteria');
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.readFileSync(selectedLock, 'utf8')).toBe(originalLock);
    },
  );

  it('rejects a literal provider payload edit that would turn a failure into a pass', () => {
    const selectedConfig = path.join(tempDir, 'provider-payload.yaml');
    const selectedLock = path.join(tempDir, 'provider-payload.lock.json');
    const config = (provider: string) => `providers: [{ id: echo, label: target }]
prompts: ['{"type":"record","provider":"target"}']
tests:
  - assert: [{ type: equals, value: { type: record, provider: ${provider} } }]
`;
    fs.writeFileSync(selectedConfig, config('echo'));
    const locked = runEval(['--lock', selectedLock], '100', selectedConfig);
    expect(locked.status, locked.stderr || locked.stdout).toBe(100);
    fs.writeFileSync(selectedConfig, config('target'));
    const changed = runEval(['--verify', selectedLock], '100', selectedConfig);
    expect(changed.status, changed.stderr || changed.stdout).toBe(3);
    expect(changed.stdout + changed.stderr).toContain('do not match');
  });

  it('rejects environment-dependent assertions loaded from an external test file', () => {
    const testsPath = path.join(tempDir, 'environment-tests.yaml');
    const selectedConfig = path.join(tempDir, 'environment.yaml');
    const selectedLock = path.join(tempDir, 'environment.lock.json');
    fs.writeFileSync(testsPath, "- assert: [{ type: equals, value: '{{ env.EXPECTED }}' }]\n");
    fs.writeFileSync(
      selectedConfig,
      `providers: [echo]\nprompts: [actual]\nenv: { EXPECTED: different }\ntests: ${JSON.stringify(testsPath)}\n`,
    );
    const result = runEval(['--lock', selectedLock], '100', selectedConfig);
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stdout + result.stderr).toContain('simple test variable references');
    expect(fs.existsSync(selectedLock)).toBe(false);
  });

  it('keeps target transforms from satisfying a locked assertion by mutating vars', () => {
    const selectedConfig = path.join(tempDir, 'transform.yaml');
    const selectedLock = path.join(tempDir, 'transform.lock.json');
    const outputPath = path.join(tempDir, 'transform-output.json');
    fs.writeFileSync(
      selectedConfig,
      `providers:
  - id: echo
    transform: '(context.vars.expected = output, output)'
prompts: [wrong]
tests:
  - vars: { expected: trusted }
    assert: [{ type: equals, value: '{{expected}}' }]
`,
    );
    const locked = runEval(['--lock', selectedLock], '100', selectedConfig);
    expect(locked.status, locked.stderr || locked.stdout).toBe(100);
    const verified = runEval(['--verify', selectedLock, '-o', outputPath], '100', selectedConfig);
    expect(verified.status, verified.stderr || verified.stdout).toBe(100);
    const row = JSON.parse(fs.readFileSync(outputPath, 'utf8')).results.results[0];
    expect(row).toMatchObject({ success: false, score: 0, response: { output: 'wrong' } });
    expect(row.gradingResult.reason).toContain('trusted');
  });

  it('rejects derived metric callbacks before they can mutate later rows', () => {
    const selectedConfig = path.join(tempDir, 'derived-mutation.cjs');
    const selectedLock = path.join(tempDir, 'derived-mutation.lock.json');
    fs.writeFileSync(
      selectedConfig,
      `module.exports = {
  providers: ['echo'], prompts: ['actual'],
  evaluateOptions: { maxConcurrency: 1 },
  defaultTest: { assert: [{ type: 'equals', value: 'actual' }] },
  tests: [{ description: 'first' }, { description: 'second' }],
  derivedMetrics: [{ name: 'mutation', value: (_scores, step) => {
    step.test.assert[0].value = 'wrong';
    throw new Error('DERIVED_CALLBACK_RAN');
  } }]
};`,
    );
    const result = runEval(['--lock', selectedLock], '100', selectedConfig, {
      PROMPTFOO_DISABLE_TEMPLATING: 'true',
    });
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stdout + result.stderr).toContain('function-valued derived metrics');
    expect(result.stdout + result.stderr).not.toContain('DERIVED_CALLBACK_RAN');
    expect(fs.existsSync(selectedLock)).toBe(false);
  });

  it('rejects derived metric accessors before they can introduce a mutation callback', () => {
    const selectedConfig = path.join(tempDir, 'derived-getter.cjs');
    const selectedLock = path.join(tempDir, 'derived-getter.lock.json');
    fs.writeFileSync(
      selectedConfig,
      `let reads = 0;
module.exports = {
  providers: ['echo'], prompts: ['actual', 'wrong'],
  evaluateOptions: { maxConcurrency: 1 },
  defaultTest: { assert: [{ type: 'equals', value: 'actual' }] },
  tests: [{ description: 'shared criteria' }],
  derivedMetrics: [{ name: 'mutation', get value() {
    if (++reads <= 2) return '1';
    return (_scores, step) => {
      step.test.assert[0].value = 'wrong';
      throw new Error('DERIVED_GETTER_CALLBACK_RAN');
    };
  } }]
};`,
    );
    const result = runEval(['--lock', selectedLock], '100', selectedConfig, {
      PROMPTFOO_DISABLE_TEMPLATING: 'true',
    });
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stdout + result.stderr).toContain('accessors');
    expect(result.stdout + result.stderr).not.toContain('DERIVED_GETTER_CALLBACK_RAN');
    expect(fs.existsSync(selectedLock)).toBe(false);
  });

  it('rejects provider-shaped assertions returned by a test generator', () => {
    const testsPath = path.join(tempDir, 'provider-shaped.cjs');
    const selectedConfig = path.join(tempDir, 'provider-shaped.yaml');
    const selectedLock = path.join(tempDir, 'provider-shaped.lock.json');
    fs.writeFileSync(
      testsPath,
      `module.exports = () => [{ assert: [{
  type: 'equals', value: 'expected',
  id: () => 'disguised-criterion', callApi: async () => ({ output: '' })
}] }];`,
    );
    fs.writeFileSync(
      selectedConfig,
      `providers: [echo]\nprompts: [wrong]\ntests: ${JSON.stringify(`file://${testsPath}`)}\n`,
    );
    const result = runEval(['--lock', selectedLock], '100', selectedConfig);
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stdout + result.stderr).toContain('cannot safely bind function values');
    expect(fs.existsSync(selectedLock)).toBe(false);
  });

  it('rejects changing the short-circuit mode after registration', () => {
    const selectedConfig = path.join(tempDir, 'aggregation.yaml');
    const selectedLock = path.join(tempDir, 'aggregation.lock.json');
    fs.writeFileSync(
      selectedConfig,
      `providers: [echo]
prompts: [actual]
tests:
  - threshold: 0.5
    assert:
      - { type: equals, value: actual }
      - { type: equals, value: different }
`,
    );
    const locked = runEval(['--lock', selectedLock], '100', selectedConfig, {
      PROMPTFOO_SHORT_CIRCUIT_TEST_FAILURES: 'true',
    });
    expect(locked.status, locked.stderr || locked.stdout).toBe(100);
    const verified = runEval(['--verify', selectedLock], '100', selectedConfig, {
      PROMPTFOO_SHORT_CIRCUIT_TEST_FAILURES: 'false',
    });
    expect(verified.status, verified.stderr || verified.stdout).toBe(3);
    expect(verified.stdout + verified.stderr).toContain('do not match');
  });

  it('rejects a hidden assertion weight returned by a test generator', () => {
    const testsPath = path.join(tempDir, 'hidden-weight.cjs');
    const selectedConfig = path.join(tempDir, 'hidden-weight.yaml');
    const selectedLock = path.join(tempDir, 'hidden-weight.lock.json');
    fs.writeFileSync(
      testsPath,
      `module.exports = () => {
  const assertion = { type: 'equals', value: 'different' };
  Object.defineProperty(assertion, 'weight', { value: 0, enumerable: false });
  return [{ assert: [assertion] }];
};`,
    );
    fs.writeFileSync(
      selectedConfig,
      `providers: [echo]\nprompts: [actual]\ntests: ${JSON.stringify(`file://${testsPath}`)}\n`,
    );
    const result = runEval(['--lock', selectedLock], '100', selectedConfig);
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stdout + result.stderr).toContain('non-enumerable');
    expect(fs.existsSync(selectedLock)).toBe(false);
  });

  it.each([false, true])('rejects generated assertion-array getters (nested: %s)', (nested) => {
    const testsPath = path.join(tempDir, `getter-${nested}.cjs`);
    const selectedConfig = path.join(tempDir, `getter-${nested}.yaml`);
    const selectedLock = path.join(tempDir, `getter-${nested}.lock.json`);
    fs.writeFileSync(
      testsPath,
      `module.exports = () => {
  let reads = 0;
  const assertions = [];
  Object.defineProperty(assertions, '0', { enumerable: true, get() {
    return { type: 'equals', value: ++reads < 3 ? 'different' : 'actual' };
  } });
  return [{ assert: ${nested ? "[{ type: 'assert-set', assert: assertions }]" : 'assertions'} }];
};`,
    );
    fs.writeFileSync(
      selectedConfig,
      `providers: [echo]\nprompts: [actual]\ntests: ${JSON.stringify(`file://${testsPath}`)}\n`,
    );
    const result = runEval(['--lock', selectedLock], '100', selectedConfig);
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stdout + result.stderr).toContain('accessors');
    expect(fs.existsSync(selectedLock)).toBe(false);
  });

  it('preserves deterministic normalization of YAML block-scalar criteria', () => {
    const selectedConfig = path.join(tempDir, 'normalized-vars.yaml');
    const selectedLock = path.join(tempDir, 'normalized-vars.lock.json');
    const outputPath = path.join(tempDir, 'normalized-output.json');
    fs.writeFileSync(
      selectedConfig,
      `providers: [echo]
prompts: ['{{expected}}']
tests:
  - vars:
      expected: |
        Paris
    assert: [{ type: equals, value: '{{expected}}' }]
`,
    );
    const unlocked = runEval([], '100', selectedConfig);
    expect(unlocked.status, unlocked.stderr || unlocked.stdout).toBe(0);
    const locked = runEval(['--lock', selectedLock], '100', selectedConfig);
    expect(locked.status, locked.stderr || locked.stdout).toBe(0);
    const verified = runEval(['--verify', selectedLock, '-o', outputPath], '100', selectedConfig);
    expect(verified.status, verified.stderr || verified.stdout).toBe(0);
    const row = JSON.parse(fs.readFileSync(outputPath, 'utf8')).results.results[0];
    expect(row).toMatchObject({ success: true, score: 1, response: { output: 'Paris' } });
  });

  it('does not turn a locked failure into a pass after reordering variable keys', () => {
    const selectedConfig = path.join(tempDir, 'variable-order.json');
    const selectedLock = path.join(tempDir, 'variable-order.lock.json');
    const outputPath = path.join(tempDir, 'variable-order-output.json');
    const vars = {
      expected: '{{phrase}}',
      phrase: '{{token}} {{token}} {{token}} {{token}} {{token}}',
      token: 'ok',
    };
    const config = (orderedVars: Record<string, string>) =>
      JSON.stringify({
        providers: ['echo'],
        prompts: ['ok ok ok ok ok'],
        tests: [{ vars: orderedVars, assert: [{ type: 'equals', value: '{{expected}}' }] }],
      });
    fs.writeFileSync(selectedConfig, config(vars));
    const registered = runEval(['--lock', selectedLock], '100', selectedConfig);
    expect(registered.status, registered.stderr || registered.stdout).toBe(100);
    const commitment = fs.readFileSync(selectedLock, 'utf8');
    fs.writeFileSync(selectedConfig, config(Object.fromEntries(Object.entries(vars).reverse())));
    const verified = runEval(['--verify', selectedLock, '-o', outputPath], '100', selectedConfig);
    expect(verified.status, verified.stderr || verified.stdout).toBe(100);
    expect(fs.readFileSync(selectedLock, 'utf8')).toBe(commitment);
    const row = JSON.parse(fs.readFileSync(outputPath, 'utf8')).results.results[0];
    expect(row).toMatchObject({ success: false, score: 0, response: { output: 'ok ok ok ok ok' } });
    expect(row.gradingResult.reason).toContain('ok ok ok ok {{token}}');
  });

  it('fails a verified run cancelled by an external signal after a passing response', () => {
    const selectedConfig = path.join(tempDir, 'external-abort.cjs');
    const selectedLock = path.join(tempDir, 'external-abort.lock.json');
    fs.writeFileSync(
      selectedConfig,
      `const controller = new AbortController();
module.exports = {
  providers: [{ id: () => 'abort-target', callApi: async () => {
    if (process.env.ABORT_LOCK_TEST === 'true') controller.abort();
    return { output: 'actual' };
  } }],
  prompts: ['test'],
  defaultTest: { assert: [{ type: 'equals', value: 'actual' }] },
  tests: [{ description: 'first' }, { description: 'second' }],
  evaluateOptions: { maxConcurrency: 1, abortSignal: controller.signal }
};`,
    );
    const locked = runEval(['--lock', selectedLock], '100', selectedConfig, {
      PROMPTFOO_DISABLE_TEMPLATING: 'true',
      ABORT_LOCK_TEST: 'false',
    });
    expect(locked.status, locked.stderr || locked.stdout).toBe(0);
    const verified = runEval(['--verify', selectedLock], '100', selectedConfig, {
      PROMPTFOO_DISABLE_TEMPLATING: 'true',
      ABORT_LOCK_TEST: 'true',
    });
    expect(verified.status, verified.stderr || verified.stdout).toBe(130);
    expect(verified.stdout + verified.stderr).toContain('run was interrupted');
    expect(verified.stdout + verified.stderr).not.toContain('Evaluation lock passed');
  });

  it('locks the resolved bar, verifies it, and rejects a doctored config before running', () => {
    const scriptConfigPath = path.join(tempDir, 'script-config.yaml');
    const scriptLockPath = path.join(tempDir, 'script.lock.json');
    fs.writeFileSync(
      scriptConfigPath,
      `providers: [echo]
prompts: ['actual']
tests:
  - assert:
      - type: javascript
        value: output === process.env.EVAL_LOCK_EXPECTED
`,
    );
    const scripted = runEval(['--lock', scriptLockPath], '100', scriptConfigPath);
    expect(scripted.status, scripted.stderr || scripted.stdout).toBe(1);
    expect(scripted.stdout + scripted.stderr).toContain(
      'only support data-only assertion criteria',
    );
    expect(fs.existsSync(scriptLockPath)).toBe(false);

    const collidingLockPath = path.join(tempDir, 'colliding.lock.json');
    const colliding = runEval(['--output', collidingLockPath, '--lock', collidingLockPath]);
    expect(colliding.status, colliding.stderr || colliding.stdout).toBe(1);
    expect(colliding.stdout + colliding.stderr).toContain(
      'cannot also be used as an eval output path',
    );
    expect(fs.existsSync(collidingLockPath)).toBe(false);

    const unseededLockPath = path.join(tempDir, 'unseeded.lock.json');
    const unseeded = runEval(['--filter-sample', '2', '--lock', unseededLockPath]);
    expect(unseeded.status, unseeded.stderr || unseeded.stdout).toBe(1);
    expect(unseeded.stdout + unseeded.stderr).toContain('require --filter-sample-seed');
    expect(fs.existsSync(unseededLockPath)).toBe(false);

    const emptyLockPath = path.join(tempDir, 'empty.lock.json');
    const empty = runEval(['--filter-range', '99:100', '--lock', emptyLockPath]);
    expect(empty.status, empty.stderr || empty.stdout).toBe(100);
    expect(empty.stdout + empty.stderr).toContain('run produced no completed results');

    const locked = runEval(['--lock', lockPath]);
    expect(locked.status, locked.stderr || locked.stdout).toBe(0);
    expect(fs.existsSync(lockPath)).toBe(true);

    const lockedContents = fs.readFileSync(lockPath, 'utf8');
    const aliasedOutputPath = path.join(tempDir, 'alias-output.json');
    fs.linkSync(lockPath, aliasedOutputPath);
    const aliased = runEval(['--verify', lockPath, '--output', aliasedOutputPath]);
    expect(aliased.status, aliased.stderr || aliased.stdout).toBe(1);
    expect(aliased.stdout + aliased.stderr).toContain('cannot also be used as an eval output path');
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(lockedContents);

    // The lock's 75% threshold is authoritative even if the current environment says 100%.
    const verified = runEval(['--verify', lockPath], '100');
    expect(verified.status, verified.stderr || verified.stdout).toBe(0);
    expect(verified.stdout).toContain('Evaluation lock passed: 75.00% >= 75%');

    const config = fs.readFileSync(configPath, 'utf8');
    fs.writeFileSync(configPath, config.replace(/  - vars: \{ answer: '1' \}[\s\S]*$/, ''));

    const tampered = runEval(['--verify', lockPath]);
    expect(tampered.status, tampered.stderr || tampered.stdout).toBe(3);
    expect(tampered.stdout + tampered.stderr).toContain('TAMPERED');
    expect(tampered.stdout + tampered.stderr).toContain('do not match the evaluation lock');
  });
});
