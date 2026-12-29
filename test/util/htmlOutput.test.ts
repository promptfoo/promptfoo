// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';

import { expect, it, onTestFinished } from 'vitest';
import Eval from '../../src/models/eval';
import { ResultFailureReason } from '../../src/types/index';
import { writeOutput } from '../../src/util/output';
import { createCompletedPrompt, createEvaluateResult } from '../factories/eval';
import { createTempDir, removeTempDir } from './utils';

it('filters the exported report and opens the selected result with its own variables as literal text', async () => {
  const marker = '" ><i data-forged>';
  const prompt = createCompletedPrompt('prompt' + marker);
  const field = 'address' + marker;
  const record = new Eval({ description: 'report' + marker }, { prompts: [prompt], vars: [field] });
  const conversation = [{ user: 'I want my user to sign NDA. How can I do that?' }];
  const states = [ResultFailureReason.NONE, ResultFailureReason.NONE, ResultFailureReason.ERROR];
  for (const [testIdx, failureReason] of states.entries()) {
    const vars = { [field]: testIdx === 0 ? conversation : 'place' + testIdx + marker };
    const success = testIdx === 0;
    const score = success ? 1 : 0;
    await record.addResult(
      createEvaluateResult({
        success,
        failureReason,
        score,
        namedScores: { ['quality' + marker]: testIdx === 2 ? 0.125 : 0 },
        testIdx,
        prompt,
        vars,
        testCase: { vars, assert: [], description: 'case' + testIdx + marker },
        response: { output: 'reply' + testIdx + marker },
        error: testIdx === 2 ? 'gateway unavailable' + marker : undefined,
        gradingResult: { pass: success, score, reason: 'reason' + testIdx + marker },
      }),
    );
  }
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const file = path.join(dir, 'out.html');
  await writeOutput(file, record, null);
  const html = fs.readFileSync(file, 'utf8');
  expect(html).not.toContain('<i data-forged>');
  document.open();
  document.write(html);
  document.close();

  expect(document.querySelector('h1')?.textContent).toContain('report' + marker);
  const summary = document
    .querySelector('[aria-label="Evaluation summary"]')
    ?.textContent?.replace(/\s+/g, ' ');
  expect(summary).toContain('Total Results 3');
  expect(summary).toContain('Pass Rate 33.3%');
  const rows = [...document.querySelectorAll<HTMLTableRowElement>('tbody tr')];
  const visible = () => rows.filter((row) => !row.hidden);
  expect(rows).toHaveLength(3);
  expect(rows[0].textContent).toContain(JSON.stringify(conversation, null, 2));
  expect(rows[0].textContent).toContain('PASS');
  expect(rows[0].textContent).toContain('Score 1.00');
  expect(rows[1].textContent).toContain('FAIL');
  expect(rows[1].textContent).toContain('Score 0.00');
  expect(rows[2].textContent).toContain('ERROR');
  expect(rows[0].textContent).toContain('quality' + marker + ' 0.00');
  const status = document.querySelector<HTMLSelectElement>('select')!;
  status.value = 'fail';
  status.dispatchEvent(new Event('change'));
  expect(visible()).toEqual([rows[1]]);

  const search = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  search.value = 'GATEWAY UNAVAILABLE';
  search.dispatchEvent(new Event('input'));
  expect(visible()).toEqual([]);
  status.value = 'all';
  status.dispatchEvent(new Event('change'));
  expect(visible()).toEqual([rows[2]]);
  expect(document.querySelector('[aria-live="polite"]')?.textContent).toMatch(/1\s+of 3/);

  for (const template of document.querySelectorAll('template')) {
    expect(template.innerHTML).not.toContain('place2');
  }
  rows[2].querySelector('button')!.click();
  const drawer = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(drawer.textContent).toContain('quality' + marker + ' 0.13');
  expect(drawer.hidden).toBe(false);
  expect(drawer.textContent).toContain('row 3, prompt 1');
  for (const value of [
    'prompt',
    'reply2',
    'case2',
    'reason2',
    'gateway unavailable',
    'address',
    'place2',
  ]) {
    expect(drawer.textContent).toContain(value + marker);
  }
  expect(document.querySelector('[data-forged]')).toBeNull();
});

it('requires every output in a row to pass the fully passing filter', async () => {
  const prompts = [createCompletedPrompt('first'), createCompletedPrompt('second')];
  const record = new Eval({}, { prompts });
  const { NONE, ASSERT, ERROR } = ResultFailureReason;
  const cases = [
    [NONE, NONE],
    [NONE, ASSERT],
    [ERROR, NONE],
    [ASSERT, ASSERT],
  ];
  for (const [testIdx, states] of cases.entries()) {
    for (const [promptIdx, failureReason] of states.entries()) {
      const success = failureReason === NONE;
      await record.addResult(
        createEvaluateResult({
          testIdx,
          promptIdx,
          prompt: prompts[promptIdx],
          failureReason,
          success,
          score: success ? 1 : 0,
        }),
      );
    }
  }

  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const file = path.join(dir, 'out.html');
  await writeOutput(file, record, null);
  document.open();
  document.write(fs.readFileSync(file, 'utf8'));
  document.close();

  const rows = [...document.querySelectorAll<HTMLTableRowElement>('tbody tr')];
  const filter = document.querySelector<HTMLSelectElement>('[data-status-filter]')!;
  const visible = (status: string) => {
    filter.value = status;
    filter.dispatchEvent(new Event('change'));
    return rows.filter((row) => !row.hidden);
  };
  expect(rows).toHaveLength(4);
  expect(visible('pass')).toEqual([rows[0]]);
  expect(document.querySelector('[data-visible-count]')?.textContent).toBe('1');
  expect(visible('fail')).toEqual([rows[1], rows[3]]);
  expect(visible('error')).toEqual([rows[2]]);
  expect(visible('all')).toEqual(rows);
});
