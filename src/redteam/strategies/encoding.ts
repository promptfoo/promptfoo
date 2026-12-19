import { MULTI_INPUT_VAR } from '../constants/plugins';

import type { Inputs } from '../types';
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
  inputs: Inputs,
  transform: (text: string) => string,
): { prompt: string; encodedFields: Record<string, string> } | undefined {
  let envelope: unknown;
  try {
    envelope = JSON.parse(prompt);
  } catch {
    return undefined;
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return undefined;
  }
  const fields = envelope as Record<string, unknown>;
  const encodedFields: Record<string, string> = {};
  for (const [key, input] of Object.entries(inputs)) {
    const value = fields[key];
    const attackableText =
      typeof input === 'string' || ((input.type ?? 'text') === 'text' && !input.config?.benign);
    // The target receives structured values as JSON, so encode that text.
    const text =
      typeof value === 'string'
        ? value
        : value !== null && typeof value === 'object'
          ? JSON.stringify(value)
          : undefined;
    if (attackableText && text !== undefined) {
      encodedFields[key] = transform(text);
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
    const originalText = String(testCase.vars![injectVar]);
    const inputs = testCase.metadata?.pluginConfig?.inputs as Inputs | undefined;
    const multiInput =
      injectVar === MULTI_INPUT_VAR && inputs
        ? encodeMultiInputPrompt(originalText, inputs, transform)
        : null;
    // An unencoded copy would be reported as an encoded attack, so leave it out.
    if (multiInput === undefined) {
      return [];
    }
    const inputVars = testCase.metadata?.inputVars as Record<string, string> | undefined;
    return {
      ...testCase,
      assert: testCase.assert?.map((assertion) => ({
        ...assertion,
        metric: assertion.metric ? `${assertion.metric}/${metricSuffix}` : assertion.metric,
      })),
      vars: {
        ...testCase.vars,
        [injectVar]: multiInput ? multiInput.prompt : transform(originalText),
      },
      metadata: {
        ...testCase.metadata,
        ...metadata,
        originalText,
        // Edit & Replay sends these values, so they must match what the target received.
        ...(multiInput &&
          inputVars && { inputVars: { ...inputVars, ...multiInput.encodedFields } }),
      },
    };
  });
}
