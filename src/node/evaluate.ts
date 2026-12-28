import { evaluateWithSource } from '../evaluate';

import type { EvaluateOptions, EvaluateTestSuite } from '../types';

/**
 * Run an evaluation test suite.
 *
 * This is the main entry point for programmatic evaluation. It executes all tests
 * against all providers, runs assertions, and returns an eval record.
 *
 * @param testSuite Configuration containing prompts, providers, tests, and metadata
 * @param testSuite.prompts Array of prompt strings, objects, functions, or file references
 * @param testSuite.providers Provider ID, function, instance, or array of provider configurations
 * @param testSuite.tests Optional inline tests, test file references, or test generator configuration
 * @param testSuite.sharing Optional sharing configuration for persisted evals
 * @param testSuite.outputPath Local paths (format selected by extension) or Google Sheets URLs with write access
 * @param testSuite.writeLatestResults Set true to save the eval in the local database
 *
 * @param options Optional evaluation settings
 * @param options.cache Set false to bypass cached provider responses for this call
 * @param options.maxConcurrency Maximum number of eval rows to run concurrently
 * @param options.progressCallback Receives progress counts, row context and aggregate metrics
 * @param options.selectPrompt Approves each generated variant when generateSuggestions is enabled
 *
 * @returns Eval record. Call `toEvaluateSummary()` to read the completed results.
 *
 * @example Basic usage
 * ```typescript
 * import { evaluate } from 'promptfoo';
 *
 * const evalRecord = await evaluate({
 *   prompts: ['What is 2+2?'],
 *   providers: ['openai:gpt-4'],
 *   tests: [
 *     {
 *       vars: {},
 *       assert: [{ type: 'contains', value: '4' }]
 *     }
 *   ]
 * });
 *
 * const summary = await evalRecord.toEvaluateSummary();
 * console.log(`${summary.stats.successes}/${summary.results.length} passed`);
 * ```
 *
 * @example With output file and caching disabled
 * ```typescript
 * import { evaluate } from 'promptfoo';
 *
 * const evalRecord = await evaluate(
 *   {
 *     prompts: ['Hello {{name}}'],
 *     providers: ['echo'],
 *     tests: [{ vars: { name: 'Sam' } }],
 *     outputPath: 'eval-results.json',
 *   },
 *   {
 *     cache: false,
 *     maxConcurrency: 5
 *   }
 * );
 * ```
 *
 * @see loadApiProvider for loading individual providers
 * @see runAssertion for testing specific outputs
 */
export async function evaluate(testSuite: EvaluateTestSuite, options: EvaluateOptions = {}) {
  return evaluateWithSource(testSuite, { ...options, eventSource: 'library' });
}

export { evaluateWithSource };
