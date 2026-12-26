import { InputsSchema, normalizeInputDefinition } from '../../types/shared';
import { MULTI_INPUT_VAR } from '../constants/plugins';
import { isRecord } from '../remoteGenerationContext';
import { parseMultiInputPrompt } from '../shared/multiInput';
import { appendMetricSuffix } from './assertions';

import type { Strategy } from './types';

type StrategyTestCases = Awaited<ReturnType<Strategy['action']>>;

interface EncodingOptions {
  transform: (text: string) => string;
  metricSuffix: string;
  metadata: Record<string, unknown>;
}

// Targets render the input variables read back from this JSON, so its keys must survive.
function encodeMultiInputPrompt(
  prompt: string,
  inputs: unknown,
  transform: (text: string) => string,
): { prompt: string; encodedFields: Record<string, string> } | undefined {
  const definitions = InputsSchema.safeParse(inputs);
  if (!definitions.success) {
    return undefined;
  }
  const fields = parseMultiInputPrompt(prompt);
  if (!fields) {
    return undefined;
  }
  const encodedFields: Record<string, string> = {};
  for (const [key, input] of Object.entries(definitions.data)) {
    const { type, config } = normalizeInputDefinition(input);
    if (type !== 'text' || config?.benign || !Object.prototype.hasOwnProperty.call(fields, key)) {
      continue;
    }
    const value = fields[key];
    if (typeof value === 'string') {
      encodedFields[key] = transform(value);
    } else if (value !== null && typeof value === 'object') {
      encodedFields[key] = transform(JSON.stringify(value));
    }
  }
  if (Object.keys(encodedFields).length === 0) {
    return undefined;
  }
  return { prompt: JSON.stringify({ ...fields, ...encodedFields }), encodedFields };
}

export function mapEncodingTestCases(
  testCases: StrategyTestCases,
  injectVar: string,
  { transform, metricSuffix, metadata }: EncodingOptions,
): StrategyTestCases {
  return testCases.flatMap((testCase) => {
    if (!testCase.vars) {
      throw new TypeError('Encoding strategies require test case variables');
    }
    const originalText = String(testCase.vars[injectVar]);
    const inputs: unknown = testCase.metadata?.pluginConfig?.inputs;
    let prompt: string;
    let inputVars: unknown = testCase.metadata?.inputVars;
    if (injectVar === MULTI_INPUT_VAR && inputs != null) {
      const encoded = encodeMultiInputPrompt(originalText, inputs, transform);
      if (!encoded) {
        return [];
      }
      prompt = encoded.prompt;
      // Edit & Replay sends these values, so they must match the target's input.
      if (isRecord(inputVars)) {
        inputVars = { ...inputVars, ...encoded.encodedFields };
      }
    } else {
      prompt = transform(originalText);
    }
    return {
      ...testCase,
      assert: appendMetricSuffix(testCase, metricSuffix),
      vars: {
        ...testCase.vars,
        [injectVar]: prompt,
      },
      metadata: {
        ...testCase.metadata,
        ...metadata,
        originalText,
        ...(isRecord(inputVars) && { inputVars }),
      },
    };
  });
}
