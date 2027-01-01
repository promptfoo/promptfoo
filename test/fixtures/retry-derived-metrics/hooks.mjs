import { readFileSync, writeFileSync } from 'node:fs';

export function beforeAll({ suite }) {
  const formulas = JSON.parse(readFileSync(new URL('formulas.json', import.meta.url), 'utf8'));
  return { suite: { ...suite, derivedMetrics: formulas } };
}

export function afterAll({ prompts }) {
  const scores = prompts.map((prompt) => prompt.metrics?.namedScores);
  writeFileSync(new URL('after-all.json', import.meta.url), JSON.stringify(scores));
}

export function afterEach({ result }) {
  if (result.error) {
    return { result: { ...result, namedScores: { ...result.namedScores, ProviderError: 1 } } };
  }
}

export function scoreError(hook, { result }) {
  if (hook === 'afterEach' && result.error) {
    return { result: { ...result, namedScores: { Hits: 1 } } };
  }
}
