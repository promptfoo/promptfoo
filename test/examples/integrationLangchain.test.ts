import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { expect, it } from 'vitest';
import { getConfiguredPythonPath, getSysExecutable, tryPath } from '../../src/python/pythonUtils';

const configured = getConfiguredPythonPath();
const PYTHON_PATH = (configured && (await tryPath(configured))) || (await getSysExecutable());
const example = path.resolve(
  __dirname,
  '../../examples/integration-langchain/langchain_example.py',
);
// Python is optional locally and installed in CI.
const itPy = PYTHON_PATH ? it : it.skip;

// Give the real CLI an offline chain that answers with the question it actually receives.
const chain = `
import runpy
import sys
from types import SimpleNamespace

class PromptTemplate:
    @classmethod
    def from_template(cls, template):
        return cls()

    def __or__(self, step):
        return self

    def invoke(self, payload):
        question = payload["question"]
        if question == "fail":
            raise RuntimeError("stubbed invocation failure")
        return "answer for " + question

def chat(*, model, temperature, api_key):
    assert api_key == "fixture-key"

sys.modules["langchain_core.output_parsers"] = SimpleNamespace(StrOutputParser=object)
sys.modules["langchain_core.prompts"] = SimpleNamespace(PromptTemplate=PromptTemplate)
sys.modules["langchain_openai"] = SimpleNamespace(ChatOpenAI=chat)
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name="__main__")
`;

function run(args: string[], withChain = false) {
  const result = spawnSync(
    PYTHON_PATH!,
    ['-I', '-S', ...(withChain ? ['-c', chain] : []), example, ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, OPENAI_API_KEY: withChain ? 'fixture-key' : undefined },
      timeout: 10_000,
    },
  );
  expect(result.error).toBeUndefined();
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

itPy('prints usage before loading optional dependencies', () => {
  expect(run([])).toEqual({
    status: 1,
    stdout: '',
    stderr: expect.stringMatching(/Usage:.*<question>/),
  });
});

itPy('reports missing credentials before loading optional dependencies', () => {
  expect(run(['What is 2 + 2?'])).toEqual({
    status: 1,
    stdout: '',
    stderr: 'OPENAI_API_KEY environment variable is required.',
  });
});

itPy('invokes the chain with the supplied question and prints its answer', () => {
  expect(run(['What is 2 + 2?'], true)).toEqual({
    status: 0,
    stdout: 'answer for What is 2 + 2?',
    stderr: '',
  });
});

itPy('reports chain failures on stderr', () => {
  expect(run(['fail'], true)).toEqual({
    status: 1,
    stdout: '',
    stderr: 'Error invoking math chain: stubbed invocation failure',
  });
});
