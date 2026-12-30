import { expect, it } from 'vitest';
import { mergeComparisonTables } from '../../../src/util/eval/evalTableUtils';
import { createCompletedPrompt, createEvaluateTable } from '../../factories/eval';

it.each(['other-test', undefined])(
  'preserves trusted comparison coordinates with test case ID %s',
  (testCaseId) => {
    const main = createEvaluateTable();
    main.head.prompts.push(createCompletedPrompt());
    main.body[0].test.metadata = { testCaseId: 'original' };
    const other = createEvaluateTable();
    other.body[0].test.metadata = { testCaseId };
    const output = other.body[0].outputs[0];
    output.sourceEvalId = 'spoofed';
    output.sourceTestCaseId = 'spoofed';
    const { body, head } = mergeComparisonTables('main', main, [
      { evalId: 'missing', table: createEvaluateTable({ body: [] }) },
      { evalId: 'other', table: other },
    ]);
    const { outputs } = body[0];
    expect(outputs).toHaveLength(head.prompts.length);
    expect(outputs[0]).toMatchObject({
      sourceEvalId: 'main',
      sourcePromptIndex: 0,
      sourceTestCaseId: 'original',
    });
    expect(outputs.slice(1, 3).every((item) => item == null)).toBe(true);
    expect(outputs[3]).toMatchObject({
      sourceEvalId: 'other',
      sourcePromptIndex: 0,
      sourceTestCaseId: testCaseId,
    });
    expect(output.sourceEvalId).toBe('spoofed');
  },
);
