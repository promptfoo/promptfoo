import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, it, onTestFinished } from 'vitest';
import { renderPrompt } from '../../src/evaluatorHelpers';
import { mockProcessEnv } from '../util/utils';

const file = path.resolve('examples/integration-runkite/prompt.mjs');
const { default: format } = await import(pathToFileURL(file).href);

it('keeps template syntax in a Runkite question literal across repeated renders', async () => {
  onTestFinished(mockProcessEnv({ RUNKITE_AGENT_ID: 'echo_agent' }));
  const question = 'Explain "{{ 2 + 3 }}" without evaluating it.';
  const prompt = { raw: file, label: 'Runkite', function: format };
  const first = JSON.parse(await renderPrompt(prompt, { question }));
  const second = JSON.parse(await renderPrompt(prompt, { question }));

  expect(first.args.message).toBe(question);
  expect(second.args.message).toBe(question);
  expect(second.args.run_id).not.toBe(first.args.run_id);
});
