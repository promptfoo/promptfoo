import { randomUUID } from 'node:crypto';

import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';

import type { Prompt, TestSuite } from '../../src/types/index';
import type { InternalEvaluateOptions } from '../../src/types/internal';

export async function evaluateSuite(suite: TestSuite, options: InternalEvaluateOptions = {}) {
  const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
  return evaluate(suite, record, options);
}

export function toPrompt(text: string): Prompt {
  return { raw: text, label: text };
}
