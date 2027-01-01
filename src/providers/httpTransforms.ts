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
function inlineExpression(source: string, args: string): string | undefined {
  if (!source.startsWith('(') && !/^function\b/.test(source)) {
    return;
  }
  // A trailing line comment must end before we close the expression.
  const expression = `(${source}\n)`;
  const call = `${expression}(${args})`;
  const legacy = /^(\(.*?\)\s*=>|function\s*\(.*?\))/.test(source);
  try {
    // Match the runtime function scope, including lexical new.target.
    const wrapper = parseExpressionAt(`function(){return ${expression};}`, 0, {
      ecmaVersion: 'latest',
    });
    const statement = wrapper.type === 'FunctionExpression' && wrapper.body.body[0];
    const value = statement && statement.type === 'ReturnStatement' ? statement.argument : null;
    if (
      value?.type === 'ArrowFunctionExpression' ||
      (value?.type === 'FunctionExpression' && !value.generator)
    ) {
      return call;
    }
    const bound =
      value?.type === 'CallExpression' &&
      value.callee.type === 'MemberExpression' &&
      value.callee.object.type === 'FunctionExpression' &&
      !value.callee.computed &&
      value.callee.property.type === 'Identifier' &&
      value.callee.property.name === 'bind';
    if (!legacy && !bound) {
      return expression;
    }
    // Preserve a method's receiver. Factories can return either a handler or data.
    return value?.type === 'MemberExpression' || value?.type === 'ChainExpression'
      ? call
      : `(fn => typeof fn === "function" ? fn(${args}) : fn)(${expression})`;
  } catch {
    // Leave statement bodies and syntax errors to the existing evaluator.
    return legacy ? call : undefined;
  }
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
    const expression = inlineExpression(trimmedParser, 'json, text, context');
    let transformFn: Function | undefined;
    return (data, text, context) => {
      try {
        transformFn ??= new Function(
          'json',
          'text',
          'context',
          'process',
          `try { return ${expression ?? `(${trimmedParser})`}; } catch(e) { throw new Error('Transform failed: ' + e.message + ' : ' + text + ' : ' + JSON.stringify(json) + ' : ' + JSON.stringify(context)); }`,
        );
        const processShim = getProcessShim();
        const resp = transformFn(data || null, text, context || undefined, processShim);

        return expression ? synchronousResponse(resp) : normalizeResponseTransformResult(resp);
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
    const expression = inlineExpression(trimmedTransform, 'prompt, vars, context');
    const body =
      !expression && /\breturn\b/.test(trimmedTransform)
        ? trimmedTransform
        : `return ${expression ?? `(${trimmedTransform})`};`;
    let transformFn: Function | undefined;
    return async (prompt, vars, context) => {
      try {
        transformFn ??= new Function(
          'prompt',
          'vars',
          'context',
          'process',
          `try { ${body}\n } catch(e) { throw new Error('Transform failed: ' + e.message); }`,
        );

        return await transformFn(prompt, vars, context || undefined, getProcessShim());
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
