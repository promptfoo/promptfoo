import { runPythonCode } from '../python/wrapper';
import { runRubyCode } from '../ruby/wrapper';
import invariant from '../util/invariant';
import { normalizeScriptResult, type ScriptAssertionResult } from './scriptResultNormalization';

import type { AssertionParams, GradingResult } from '../types/index';

function buildScriptBody(value: string, language: 'Python' | 'Ruby'): string {
  const defaultIndent = language === 'Python' ? '    ' : '  ';
  // YAML block scalars often append a newline to a single expression.
  const body = value.trimEnd();
  // Ruby implicitly returns the last expression. In Python keep one-line statement
  // bodies intact, including assignments or imports followed by an explicit return.
  if (
    language === 'Python' &&
    !body.includes('\n') &&
    !/^\s*(?:return|if|for|while|with|from|import|raise|assert)\b/.test(body) &&
    !/;[ \t]*return\b/.test(body)
  ) {
    return `${defaultIndent}return ${body}`;
  }
  const indent = body.match(/^[ \t]+(?=\S)/m)?.[0] ?? defaultIndent;
  return indent + body.replaceAll('\n', `\n${indent}`);
}

export async function handleScript({
  baseType: type,
  assertion,
  renderedValue,
  valueFromScript,
  assertionValueContext,
  inverse,
  output,
}: AssertionParams): Promise<GradingResult> {
  invariant(typeof renderedValue === 'string', `${type} assertion must have a string value`);
  const language = type === 'python' ? 'Python' : 'Ruby';
  try {
    let result = valueFromScript;
    if (result === undefined) {
      const args = [output, assertionValueContext];
      result =
        type === 'python'
          ? await runPythonCode<ScriptAssertionResult>(
              `import json

def main(output, context):
${buildScriptBody(renderedValue, language)}
`,
              'main',
              args,
            )
          : await runRubyCode<ScriptAssertionResult>(
              `require 'json'

def main(output, context)
${buildScriptBody(renderedValue, language)}
end
`,
              'main',
              args,
            );
    }

    return normalizeScriptResult(
      assertion,
      result,
      inverse,
      { code: `${language} code`, language },
      assertion.value,
    );
  } catch (err) {
    return {
      pass: false,
      score: 0,
      reason: `${language} code execution failed: ${(err as Error).message}`,
      assertion,
    };
  }
}
