import { existsSync } from 'node:fs';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { aroundEach, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import * as pythonUtils from '../../../src/python/pythonUtils';
import { throwsError } from '../../util/throwing';
import { withoutCache } from './shared';

const script = `from pathlib import Path
import time

def get_tools():
    directory = Path(__file__).parent
    (directory / 'started').touch()
    deadline = time.monotonic() + 10
    while not (directory / 'release').exists() and time.monotonic() < deadline:
        time.sleep(0.01)
    (directory / 'finished').touch()
    return [{'type': 'function', 'function': {'name': 'lookup', 'parameters': {'type': 'object'}}}]
`;

aroundEach(withoutCache);

it('cancels the Python loader and starts a fresh process on reuse', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'promptfoo-chat-python-'));
  const file = path.join(directory, 'tools.py');
  const release = path.join(directory, 'release');
  const finished = path.join(directory, 'finished');
  const started = path.join(directory, 'started');
  const run = vi.spyOn(pythonUtils, 'runPython');
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
  const controller = new AbortController();
  try {
    await writeFile(file, script);
    const provider = await loadApiProvider('openai:chat:gpt-4o', {
      options: { config: { apiKey: 'key', tools: `file://${file}:get_tools`, maxRetries: 0 } },
    });
    const pending = provider.callApi('fixture', undefined, { abortSignal: controller.signal });
    await Promise.race([
      vi.waitFor(
        () => expect(existsSync(started), `Python loader entry marker ${started}`).toBe(true),
        { timeout: 10_000 },
      ),
      pending.then(throwsError('Preparation finished before the Python loader started')),
    ]);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    // Join the child, whose cancellation takes longer than rejecting the Chat caller.
    await expect(run.mock.results[0].value).rejects.toBe(controller.signal.reason);
    await expect(access(finished)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fetch).not.toHaveBeenCalled();

    await writeFile(release, '');
    const choices = [{ message: { content: 'Recovered' } }];
    fetch.mockResolvedValueOnce(Response.json({ choices }));
    expect((await provider.callApi('fixture')).output).toBe('Recovered');
    const actual = JSON.parse(fetch.mock.lastCall![1]!.body as string).tools[0].function.name;
    expect(actual).toBe('lookup');
    await access(finished);
    expect(fetch).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    controller.abort();
    await writeFile(release, '');
    await Promise.allSettled(run.mock.results.map((result) => result.value));
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  }
});
