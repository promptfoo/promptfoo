import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { PythonProvider } from '../../src/providers/pythonCompletion';

let directory: string;
let provider: PythonProvider;

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'python-provider-'));
});

afterEach(async () => {
  try {
    await provider?.shutdown();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

async function load(script: string, workers = 1) {
  const file = path.join(directory, 'provider.py');
  await fs.writeFile(file, script);
  provider = new PythonProvider(`file://${file}`, { config: { basePath: process.cwd(), workers } });
  return (prompt: string) => withCacheEnabled(false, () => provider.callApi(prompt));
}

it('retains the loaded async module across successful calls and a provider exception', async () => {
  const call = await load(`
import asyncio

requests = []

async def call_api(prompt, options, context):
    await asyncio.sleep(0)
    requests.append(prompt)
    if prompt == "fail":
        raise ValueError("intentional error")
    return {"output": prompt, "requests": requests}
`);

  expect(await call('Café 🚀')).toMatchObject({ output: 'Café 🚀', requests: ['Café 🚀'] });
  await expect(call('fail')).rejects.toThrow('intentional error');
  expect(await call('你好')).toMatchObject({
    output: '你好',
    requests: ['Café 🚀', 'fail', '你好'],
  });
}, 10000);

it('executes four provider calls concurrently when four workers are requested', async () => {
  const call = await load(
    `
import time
from pathlib import Path

def call_api(prompt, options, context):
    directory = Path(__file__).parent
    (directory / f"{prompt}.ready").touch()
    deadline = time.monotonic() + 5
    while len(list(directory.glob("*.ready"))) < 4:
        if time.monotonic() > deadline:
            raise TimeoutError("Fewer than four simultaneous calls")
        time.sleep(0.01)
    return {"output": prompt}
`,
    4,
  );

  const prompts = ['a', 'b', 'c', 'd'];
  const results = await Promise.all(prompts.map(call));
  expect(results.map(({ output }) => output)).toEqual(prompts);
}, 10000);
