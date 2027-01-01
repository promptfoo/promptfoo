import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { PythonProvider } from '../../src/providers/pythonCompletion';
import { getConfiguredPythonPath, getSysExecutable } from '../../src/python/pythonUtils';
import { removeTempDir } from '../util/utils';

const example = path.resolve(__dirname, '../../examples/integration-inspect-osworld');
const sample = {
  id: 'sample-123',
  scores: { osworld_scorer: { value: 'C' } },
  output: { completion: 'DONE' },
  model_usage: { 'mock/model': { input_tokens: 10, output_tokens: 3 } },
};
const successLog = { status: 'success', samples: [sample] };
let python: string;
let dir: string;

// Inspect eval writes an artifact. Only dumping that artifact yields the supplied log.
const inspect = `
import gzip
import json
import os
import sys
from pathlib import Path

args = sys.argv[1:]
if args[0] == "eval":
    log_dir = Path(args[args.index("--log-dir") + 1])
    Path("request.json").write_text(json.dumps({"cwd": os.getcwd(), "args": args}))
    (log_dir / "run.eval").write_bytes(gzip.compress(Path("response.json").read_bytes()))
elif args[:2] == ["log", "dump"]:
    sys.stdout.buffer.write(gzip.decompress(Path(args[2]).read_bytes()))
else:
    sys.exit(4)
`;

beforeAll(async () => {
  // Inspect changes directories, so resolve the interpreter from the checkout first.
  for (const command of [getConfiguredPythonPath(), process.env.PYTHON, process.env.PYTHON3]) {
    if (!command) {
      continue;
    }
    const probe = spawnSync(command, ['-S', '-c', 'import sys; print(sys.executable)'], {
      encoding: 'utf8',
      timeout: 2500,
    });
    if (probe.status === 0 && probe.stdout.trim()) {
      python = probe.stdout.trim();
      return;
    }
  }
  python = (await getSysExecutable()) ?? 'python';
});

beforeEach(() => {
  // Keep the example on the working directory's drive for the relative basePath case.
  const root = path.join(process.cwd(), 'scratch');
  fs.mkdirSync(root, { recursive: true });
  dir = fs.mkdtempSync(path.join(root, 'osworld-'));
  fs.copyFileSync(path.join(example, 'provider.py'), path.join(dir, 'provider.py'));
  fs.writeFileSync(path.join(dir, 'inspect_cli.py'), inspect);
});

afterEach(() => removeTempDir(dir));

function runPython(source: string, cwd: string) {
  return JSON.parse(execFileSync(python, ['-B', '-S', '-c', source], { cwd, encoding: 'utf8' }));
}

async function callInspect(log: object, config: Record<string, unknown> = {}, app?: string) {
  fs.writeFileSync(path.join(dir, 'response.json'), JSON.stringify(log));
  const provider = new PythonProvider('file://provider.py', {
    config: {
      basePath: path.relative(process.cwd(), dir),
      defaultModel: 'mock/model',
      inspectCommand: [python, 'inspect_cli.py'],
      pythonExecutable: python,
      workers: 1,
      timeout: 10_000,
      timeoutSeconds: 10,
      ...config,
    },
  });
  try {
    return await provider.callApi('ignored', {
      vars: { sample_id: sample.id, ...(app && { app }) },
      prompt: { raw: 'ignored', label: 'ignored' },
    });
  } finally {
    await provider.shutdown();
  }
}

function request(): { args: string[]; cwd: string } {
  return JSON.parse(fs.readFileSync(path.join(dir, 'request.json'), 'utf8'));
}

it('generates filterable rows for each small-suite sample and includes connected tasks in the full suite', () => {
  const [small, full] = runPython(
    `
import json
import sys
from types import SimpleNamespace

def sample(app, id):
    return SimpleNamespace(id=id, input="Edit file", files={
        "/tmp/osworld/desktop_env/example.json": f"/cache/examples/{app}/{id}.json"
    })

small = [sample("multi_apps", "12345678-abc"), sample("vs_code", "b"), sample("vs_code", "c")]
sys.modules["inspect_evals.osworld"] = SimpleNamespace(
    osworld_small=lambda: SimpleNamespace(dataset=small),
    osworld=lambda include_connected=False: SimpleNamespace(
        dataset=small + ([sample("chrome", "d")] if include_connected else [])
    ),
)
import osworld_tests
print(json.dumps([osworld_tests.generate_tests(), osworld_tests.generate_full_tests()]))
`,
    example,
  );

  expect(small).toMatchObject([
    {
      description: 'multi_apps - Edit file',
      vars: { app: 'multi_apps', prompt: 'Edit file', sample_id: '12345678-abc' },
      metadata: {
        app: 'multi_apps',
        sample_id: '12345678-abc',
        testCaseId: 'osworld-multi-apps-12345678',
      },
    },
    { vars: { app: 'vscode', sample_id: 'b' }, metadata: { app: 'vscode', sample_id: 'b' } },
    { vars: { app: 'vscode', sample_id: 'c' }, metadata: { app: 'vscode', sample_id: 'c' } },
  ]);
  expect(full).toMatchObject([...small, { vars: { app: 'chrome', sample_id: 'd' } }]);
});

it('keeps both log artifacts for same-app calls within one second', () => {
  fs.writeFileSync(path.join(dir, 'response.json'), JSON.stringify(successLog));
  const paths: string[] = runPython(
    `
import datetime
import json
import sys

class Frozen(datetime.datetime):
    @classmethod
    def now(cls, tz=None):
        return cls(2026, 1, 2, 3, 4, 5, tzinfo=tz)

datetime.datetime = Frozen
import provider
config = {"inspectCommand": [sys.executable, "inspect_cli.py"]}
context = {"vars": {"app": "libreoffice_calc", "sample_id": "sample-123"}}
results = [provider.call_api("", {"config": config}, context) for _ in range(2)]
print(json.dumps([r["metadata"]["inspect_log_path"] for r in results]))
`,
    dir,
  );

  expect(path.dirname(paths[0])).not.toBe(path.dirname(paths[1]));
  for (const file of paths) {
    expect(fs.statSync(file).isFile()).toBe(true);
  }
});

it('runs an exact sample with a relative base path and returns its score, usage and local log', async () => {
  const result = await callInspect(successLog, {}, 'libreoffice_calc');
  expect(result.error).toBeUndefined();
  expect(result.output).toContain(sample.id);
  expect(result.output).toContain(sample.output.completion);
  expect(result.metadata).toMatchObject({
    app: 'libreoffice_calc',
    model: 'mock/model',
    requested_sample_id: sample.id,
    sample_id: sample.id,
    score: 1,
    status: 'pass',
  });
  expect(result.tokenUsage).toMatchObject({ prompt: 10, completion: 3, total: 13 });

  const { args, cwd } = request();
  expect(fs.realpathSync(cwd)).toBe(fs.realpathSync(dir));
  expect(args.slice(0, 2)).toEqual(['eval', 'inspect_evals/osworld_small']);
  expect(args[args.indexOf('--sample-id') + 1]).toBe(sample.id);
  expect(args[args.indexOf('--model') + 1]).toBe('mock/model');
  expect(args).not.toContain('--limit');
  expect(args).not.toContain('-T');

  const logDir = args[args.indexOf('--log-dir') + 1];
  expect(path.isAbsolute(logDir)).toBe(true);
  expect(fs.realpathSync(path.dirname(logDir))).toBe(
    fs.realpathSync(path.join(dir, 'inspect_logs')),
  );
  expect(result.metadata?.inspect_log_path).toBe(path.join(logDir, 'run.eval'));
}, 20_000);

it('forwards each full-suite task parameter without requiring an app filter', async () => {
  const result = await callInspect(successLog, {
    task: 'inspect_evals/osworld',
    taskParameters: { include_connected: true, max_attempts: 2 },
  });
  expect(result.error).toBeUndefined();
  expect(result.metadata).toMatchObject({
    app: 'unknown',
    requested_sample_id: sample.id,
    status: 'pass',
  });
  const { args } = request();
  expect(args.slice(0, 2)).toEqual(['eval', 'inspect_evals/osworld']);
  expect(args[args.indexOf('--sample-id') + 1]).toBe(sample.id);
  expect(args).not.toContain('--limit');
  const parameters = args.filter((_, i) => args[i - 1] === '-T');
  expect(parameters.sort()).toEqual(['include_connected=true', 'max_attempts=2']);
}, 20_000);

it('rejects a passing score from a different sample', async () => {
  const result = await callInspect({ status: 'success', samples: [{ ...sample, id: 'other' }] });
  expect(result.error).toContain('returned sample other, but Promptfoo requested sample-123');
  expect(result.metadata).toMatchObject({
    requested_sample_id: sample.id,
    sample_id: 'other',
    status: 'error',
  });
}, 20_000);

it('reports a scored failure when only the auxiliary scorer passed', async () => {
  const scores = { aux_metric: { value: 1 }, osworld_scorer: { value: 0 } };
  const result = await callInspect({ status: 'success', samples: [{ ...sample, scores }] });
  expect(result.error).toBeUndefined();
  expect(result.metadata).toMatchObject({ score: 0, status: 'fail', app: 'unknown' });
  const { args } = request();
  expect(args[args.indexOf('--sample-id') + 1]).toBe(sample.id);
  expect(args).not.toContain('-T');
  expect(args).not.toContain('--limit');
}, 20_000);

it.each([
  ['no selected samples', [], 'selected zero samples'],
  ['missing score', [{ id: sample.id }], 'no OSWorld scorer result was recorded'],
  [
    'auxiliary score only',
    [{ id: sample.id, scores: { aux_metric: { value: 1 } } }],
    'did not record osworld_scorer',
  ],
] as const)(
  'reports a provider error for %s even with aggregate accuracy',
  async (_, samples, diagnostic) => {
    const result = await callInspect({
      status: 'success',
      samples,
      results: { scores: [{ metrics: { accuracy: { value: 1 } } }] },
    });
    expect(result.error).toContain(diagnostic);
    expect(result.metadata).toMatchObject({
      status: 'error',
      app: 'unknown',
      sample_id: samples.length ? sample.id : 'unknown sample',
      score: null,
      inspect_error: expect.stringContaining(diagnostic),
    });
  },
  20_000,
);

it.each([
  ['RuntimeError: Failure executing command:', 'Inspect computer tool failed'],
  ['FileNotFoundError: image_original.png', 'expected image artifact'],
  ["AttributeError: 'OSWorldDesktopEnv' object has no attribute 'vm_ip'", 'VLC desktop state'],
  ['unknown error', 'unscored sample error'],
])(
  'summarizes %s without retaining the raw traceback',
  async (message, diagnostic) => {
    const result = await callInspect({
      status: 'error',
      samples: [
        {
          ...sample,
          scores: {},
          error: { message: message + ' private-input\nprivate-trace-' + 'x'.repeat(5000) },
        },
      ],
    });
    expect(result.error).toContain(diagnostic);
    expect(result.metadata).toMatchObject({
      status: 'error',
      inspect_status: 'error',
      sample_id: sample.id,
      inspect_error: expect.stringContaining(diagnostic),
    });
    expect(JSON.stringify(result)).not.toMatch(/private-input|private-trace|xxxxx/);
    expect(result.tokenUsage).toMatchObject({ prompt: 10, completion: 3, total: 13 });
  },
  20_000,
);

it('rejects a blank Inspect command', async () => {
  const result = await callInspect({}, { inspectCommand: '   ' });
  expect(result.error).toContain('Inspect CLI command is empty');
  expect(result.error).toContain('PROMPTFOO_OSWORLD_INSPECT_COMMAND');
}, 20_000);

it('explains minimal setup when the Inspect executable is missing', async () => {
  const missing = path.join(dir, 'missing-inspect');
  const result = await callInspect({}, { inspectCommand: [missing] });
  expect(result.error).toContain(`Could not find Inspect CLI command '${missing}'`);
  const guidance = result.error?.split('Install prerequisites with ')[1];
  expect(guidance).toContain("python -m pip install 'inspect-evals[osworld]'");
  expect(guidance).toContain('plus the SDK for your selected model');
  expect(guidance).toContain('providers[0].config.inspectCommand');
  expect(guidance).not.toMatch(/openai|anthropic|opentelemetry/i);
  expect(result.output).toBeUndefined();
}, 20_000);

it('excludes command secrets and captured streams from failure results', async () => {
  const result = await callInspect(
    {},
    {
      inspectCommand: [
        python,
        '-c',
        'import sys; print("private-out"); print("private-err", file=sys.stderr); sys.exit(7)',
        '--api-key',
        'private-key',
      ],
    },
  );
  expect(result.error).toContain('Inspect eval failed with exit code 7');
  expect(result.metadata).toMatchObject({ status: 'error' });
  expect(result.metadata).not.toHaveProperty('stdout_tail');
  expect(result.metadata).not.toHaveProperty('stderr_tail');
  expect(JSON.stringify(result)).not.toMatch(/private-out|private-err|private-key/);
}, 20_000);
