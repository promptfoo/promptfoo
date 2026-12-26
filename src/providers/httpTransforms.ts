import { parseExpressionAt } from 'acorn';
import logger from '../logger';
import { safeJsonStringify } from '../util/json';
import { getProcessShim } from '../util/processShim';
import { sanitizeProviderObject } from './providerLogging';
import { normalizeResponseTransformResult } from './transformResult';

import type { FetchWithCacheResult } from '../cache';
import type { CallApiContextParams, ProviderResponse } from '../types/index';

// A request body can start with a helper declaration. Nested callbacks in a
// value (e.g. an object containing a map call) aren't transform handlers.
function inlineInvocation(source: string, args: string): string | undefined {
  if (!source.startsWith('(') && !/^function\b/.test(source)) {
    return;
  }
  const call = `(${source})(${args})`;
  const legacy = /^(\(.*?\)\s*=>|function\s*\(.*?\))/.test(source);
  try {
    // Match the runtime function scope, including lexical new.target.
    const wrapper = parseExpressionAt(`function(){return (${source});}`, 0, {
      ecmaVersion: 'latest',
    });
    const statement = wrapper.type === 'FunctionExpression' && wrapper.body.body[0];
    const value = statement && statement.type === 'ReturnStatement' && statement.argument;
    if (
      value &&
      (value.type === 'ArrowFunctionExpression' ||
        (value.type === 'FunctionExpression' && !value.generator))
    ) {
      return call;
    }
    // Preserve existing bound handlers and factories, but never call a
    // container. Member calls must retain the receiver of the method.
    if (legacy && value && value.type !== 'MemberExpression' && value.type !== 'ChainExpression') {
      return `(fn => typeof fn === "function" ? fn(${args}) : fn)((${source}))`;
    }
  } catch {
    // Leave statement bodies and syntax errors to the existing evaluator.
  }
  return legacy ? call : undefined;
}

function synchronousResponse(value: unknown): ProviderResponse {
  const response = normalizeResponseTransformResult(value);
  // Observe both stored promises before throwing. Don't evaluate user getters.
  let pending = false;
  for (const field of ['output', 'error']) {
    const result: unknown = Object.getOwnPropertyDescriptor(response, field)?.value;
    if (result instanceof Promise) {
      void result.catch(() => undefined);
      pending = true;
    }
  }
  if (pending) {
    throw new Error('Response transforms must return a synchronous result');
  }
  return response;
}

export interface TransformResponseContext {
  response: FetchWithCacheResult<any>;
}

// This is in another module so it can be imported by the frontend
// Useful to test these in the UI before running an eval
// Note: file:// references should be pre-loaded using loadTransformModule
// before being passed to this function. This is because we can't use importModule in the frontend.
export async function createTransformResponse(
  parser: string | Function | undefined,
): Promise<(data: any, text: string, context?: TransformResponseContext) => ProviderResponse> {
  if (!parser) {
    return (data, text) => ({ output: data || text });
  }

  if (typeof parser === 'function') {
    return (data, text, context) => {
      try {
        const result = parser(data, text, context);
        return normalizeResponseTransformResult(result);
      } catch (err) {
        logger.error(
          `[Http Provider] Error in response transform function: ${String(err)}. Data: ${safeJsonStringify(data)}. Text: ${text}. Context: ${safeJsonStringify(context)}.`,
        );
        throw err;
      }
    };
  }
  if (typeof parser === 'string' && parser.startsWith('file://')) {
    // This should have been pre-loaded using loadTransformModule
    throw new Error(
      `Response transform with file:// reference should be pre-loaded before calling createTransformResponse. This is a bug in the HTTP provider implementation.`,
    );
  } else if (typeof parser === 'string') {
    const trimmedParser = parser.trim();
    const invocation = inlineInvocation(trimmedParser, 'json, text, context');
    return (data, text, context) => {
      try {
        // Add process parameter for ESM compatibility - allows process.mainModule.require to work
        const transformFn = new Function(
          'json',
          'text',
          'context',
          'process',
          `try { return ${invocation ?? `(${trimmedParser})`}; } catch(e) { throw new Error('Transform failed: ' + e.message + ' : ' + text + ' : ' + JSON.stringify(json) + ' : ' + JSON.stringify(context)); }`,
        );
        const processShim = getProcessShim();
        const resp: unknown = transformFn(data || null, text, context || undefined, processShim);

        return invocation ? synchronousResponse(resp) : normalizeResponseTransformResult(resp);
      } catch (err) {
        logger.error(
          `[Http Provider] Error in response transform: ${String(err)}. Data: ${safeJsonStringify(data)}. Text: ${text}. Context: ${safeJsonStringify(context)}.`,
        );
        throw new Error(`Failed to transform response: ${String(err)}`);
      }
    };
  }
  throw new Error(
    `Unsupported response transform type: ${typeof parser}. Expected a function, a string starting with 'file://' pointing to a JavaScript file, or a string containing a JavaScript expression.`,
  );
}

export async function createTransformRequest(
  transform: string | Function | undefined,
): Promise<(prompt: string, vars: Record<string, any>, context?: CallApiContextParams) => any> {
  if (!transform) {
    return (prompt) => prompt;
  }

  if (typeof transform === 'function') {
    return async (prompt, vars, context) => {
      try {
        // Pass prompt, vars, and context to user-provided function (extra args are safe)
        return await (transform as any)(prompt, vars, context);
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        const wrappedError = new Error(`Error in request transform function: ${errorMessage}`);
        logger.error(wrappedError.message);
        throw wrappedError;
      }
    };
  }

  if (typeof transform === 'string' && transform.startsWith('file://')) {
    // This should have been pre-loaded using loadTransformModule
    throw new Error(
      `Request transform with file:// reference should be pre-loaded before calling createTransformRequest. This is a bug in the HTTP provider implementation.`,
    );
  } else if (typeof transform === 'string') {
    const trimmedTransform = transform.trim();
    const invocation = inlineInvocation(trimmedTransform, 'prompt, vars, context');
    return async (prompt, vars, context) => {
      try {
        let body: string;
        if (invocation) {
          body = `try { return ${invocation}; } catch(e) { throw new Error('Transform failed: ' + e.message) }`;
        } else {
          // Check if it contains a return statement
          const hasReturn = /\breturn\b/.test(trimmedTransform);
          // Use as function body if it has return statements; otherwise wrap the expression.
          body = hasReturn
            ? `try { ${trimmedTransform} } catch(e) { throw new Error('Transform failed: ' + e.message); }`
            : `try { return (${trimmedTransform}); } catch(e) { throw new Error('Transform failed: ' + e.message); }`;
        }
        // Add process parameter for ESM compatibility - allows process.mainModule.require to work
        const transformFn = new Function('prompt', 'vars', 'context', 'process', body);

        const processShim = getProcessShim();
        return await transformFn(prompt, vars, context || undefined, processShim);
      } catch (err) {
        logger.error(
          `[Http Provider] Error in request transform: ${String(err)}. Prompt: ${prompt}. Vars: ${safeJsonStringify(vars)}. Context: ${safeJsonStringify(sanitizeProviderObject(context, 'request transform'))}.`,
        );
        throw new Error(`Failed to transform request: ${String(err)}`);
      }
    };
  }

  throw new Error(
    `Unsupported request transform type: ${typeof transform}. Expected a function, a string starting with 'file://' pointing to a JavaScript file, or a string containing a JavaScript expression.`,
  );
}
