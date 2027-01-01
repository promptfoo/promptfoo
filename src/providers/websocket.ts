import path from 'path';
import { isPromise } from 'util/types';

import { type Expression, parseExpressionAt, type Super } from 'acorn';
import WebSocket, { type ClientOptions } from 'ws';
import cliState from '../cliState';
import { importModule } from '../esm';
import logger from '../logger';
import invariant from '../util/invariant';
import { safeJsonStringify } from '../util/json';
import { getProcessShim } from '../util/processShim';
import { getNunjucksEngine } from '../util/templates';
import { getSafeProviderId, sanitizeProviderObject } from './providerLogging';
import { getCallerAbortError, getRequestTimeoutMs } from './shared';
import { normalizeResponseTransformResult } from './transformResult';
import { parseFileTransformReference } from './transformUtils';

import type { WebSocketProviderConfigInput } from '../contracts/providerConfig/websocket';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
} from '../types/index';

export const processResult = normalizeResponseTransformResult;

function normalizeWebSocketProtocols(protocols: string | string[] | undefined): string[] {
  if (!protocols) {
    return [];
  }

  const values = Array.isArray(protocols) ? protocols : [protocols];
  return values
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
}

function getSafeWebSocketError(event: WebSocket.ErrorEvent): Error {
  const sourceError = event.error instanceof Error ? event.error : new Error(event.message);
  const sourceCode = (sourceError as NodeJS.ErrnoException).code;
  const isAbortError = ['AbortError', 'AbortException'].includes(sourceError.name);

  if (isAbortError) {
    const error = new Error('WebSocket connection failed');
    error.name = sourceError.name;
    return error;
  }

  const isSafeTransportCode = ['ECONNRESET', 'ECONNREFUSED', 'EPIPE'].includes(sourceCode ?? '');
  const transportErrorMessage = sourceError.message.replace(/\b(?:wss?|https?):\/\/\S+/gi, '');
  const isPermanentProtocolError =
    /wrong version number|self signed|unable to verify|unknown ca|cert|alert protocol version|unsupported protocol/i.test(
      transportErrorMessage,
    );
  let safeReason: string | undefined;

  if (isSafeTransportCode) {
    safeReason = sourceCode;
  } else if (sourceCode === 'ETIMEDOUT') {
    safeReason = 'TIMEOUT';
  } else if (sourceCode === 'EPROTO' && !isPermanentProtocolError) {
    safeReason = sourceCode;
  } else if (sourceCode === undefined) {
    const status = sourceError.message.match(
      /^Unexpected server response:\s*(429|502|503|504)\b/i,
    )?.[1];

    if (status) {
      safeReason = status;
    } else {
      const transientReason = sourceError.message.match(
        /^(?:(?:read|write|connect)\s+)?(ECONNRESET|ECONNREFUSED|EPROTO)\b|^(socket hang up|(?:SSL routines:\s*)?bad record mac|(?:request\s+)?timeout|network(?: error)?|rate limit|too many requests)\b/i,
      );
      const candidate = (transientReason?.[1] ?? transientReason?.[2])
        ?.toUpperCase()
        .replace(/^(?:REQUEST\s+|SSL ROUTINES:\s*)/, '');

      if (candidate !== 'EPROTO' || !isPermanentProtocolError) {
        safeReason = candidate;
      }
    }
  }

  const status =
    safeReason && /^(?:429|502|503|504)$/.test(safeReason) ? Number(safeReason) : undefined;
  const displayReason = status === undefined ? safeReason : `HTTP ${status}`;
  const error = new Error(
    `WebSocket connection failed${displayReason ? ` (${displayReason})` : ''}`,
  );

  if (isSafeTransportCode) {
    (error as NodeJS.ErrnoException).code = sourceCode;
  } else if (safeReason === 'TIMEOUT' && sourceCode === 'ETIMEDOUT') {
    (error as NodeJS.ErrnoException).code = sourceCode;
  }
  if (status !== undefined) {
    (error as Error & { status: number }).status = status;
  }

  return error;
}

type StreamResponse = (
  accumulator: ProviderResponse,
  data: any,
  context: CallApiContextParams | undefined,
) => [ProviderResponse, boolean];

interface WebSocketProviderConfig
  extends Omit<
    WebSocketProviderConfigInput,
    'transformResponse' | 'streamResponse' | 'responseParser'
  > {
  transformResponse?: string | Function;
  streamResponse?: string | StreamResponse;
  /** @deprecated Use transformResponse instead. */
  responseParser?: string | Function;
}

export function createTransformResponse(parser: any): (data: any) => ProviderResponse {
  if (typeof parser === 'function') {
    return parser;
  }
  if (typeof parser === 'string') {
    // Add process parameter for ESM compatibility - allows process.mainModule.require to work
    const fn = new Function('data', 'process', `return ${parser}`) as (
      data: any,
      process: typeof globalThis.process,
    ) => ProviderResponse;
    return (data) => fn(data, getProcessShim());
  }
  return (data) => ({ output: data });
}

function isInlineHandler(expression: Expression | Super | null | undefined, legacy: boolean): boolean {
  // Follow factories and bound inline handlers to their source. A callback
  // selected from a tuple or supplied by the caller is not itself a handler.
  while (expression?.type === 'CallExpression') {
    const callee: Expression | Super = expression.callee;
    if (callee.type === 'MemberExpression') {
      const { computed, property } = callee;
      const bind = computed
        ? legacy || (property.type === 'Literal' && property.value === 'bind')
        : property.type === 'Identifier' && property.name === 'bind';
      if (!bind) {
        return false;
      }
      expression = callee.object;
    } else if (callee.type === 'ArrowFunctionExpression' && callee.body.type !== 'BlockStatement') {
      expression = callee.body;
    } else {
      return false;
    }
  }
  return (
    expression?.type === 'ArrowFunctionExpression' || expression?.type === 'FunctionExpression'
  );
}

function compileStreamResponse(source: string) {
  const params = ['accumulator', 'data', 'context', 'process'];
  // Inspect only the outer expression. Nested callbacks belong to the tuple
  // or statement body and returning an existing function must not invoke it.
  const expression = `(${source}\n)`;
  try {
    // Parse in the same function context as new Function (including new.target).
    const fn = parseExpressionAt(`function(){ return ${expression}; }`, 0, {
      ecmaVersion: 'latest',
    });
    const first = fn.type === 'FunctionExpression' && fn.body.body[0];
    const value = first && first.type === 'ReturnStatement' ? first.argument : null;
    // Preserve existing receivers and computed bindings without extending
    // implicit method calls to previously unrecognized expressions.
    const legacy = /^(\(.*?\)\s*=>|function\s*\(.*?\))/.test(source);
    if (legacy && value?.type === 'MemberExpression' && !value.computed) {
      return new Function(...params, `return ${expression}(accumulator, data, context);`);
    }
    // An immediately invoked function may already have produced the tuple.
    const result = isInlineHandler(value, legacy)
      ? `(fn => typeof fn === "function" ? fn(accumulator, data, context) : fn)(${expression})`
      : expression;
    return new Function(...params, `return ${result};`);
  } catch (error) {
    if (!(error instanceof SyntaxError) || !/\breturn\b/.test(source)) {
      throw error;
    }
    // Keep local declarations in a separate scope from the injected parameters.
    return new Function(...params, `{\n${source}\n}`);
  }
}

export async function createStreamResponse(
  transform: string | Function | undefined,
): Promise<StreamResponse> {
  if (!transform) {
    return (_accumulator, data) => [processResult(data), true];
  }

  let callback: Function;
  let errorPrefix = 'Error in stream response function';
  if (typeof transform === 'function') {
    callback = transform;
  } else if (typeof transform === 'string' && transform.startsWith('file://')) {
    const { filename, functionName } = parseFileTransformReference(transform);
    const fn = await importModule(path.resolve(cliState.basePath || '', filename), functionName);
    if (typeof fn !== 'function') {
      throw new Error(
        `stream response malformed: ${filename} must export a function or have a default export as a function`,
      );
    }
    callback = fn;
    errorPrefix += ` from ${filename}`;
  } else if (typeof transform === 'string') {
    const code = transform.trim();
    // Compile once, inside the request so malformed code rejects that request.
    let run: Function | undefined;
    return (accumulator, data, context) => {
      run ??= compileStreamResponse(code);
      return run(accumulator, data, context, getProcessShim());
    };
  } else {
    throw new Error(
      `Unsupported request transform type: ${typeof transform}. Expected a function, a string starting with 'file://' pointing to a JavaScript file, or a string containing a JavaScript expression.`,
    );
  }

  return (accumulator, data, context) => {
    try {
      return callback(accumulator, data, context);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const wrappedError = new Error(`${errorPrefix}: ${message}`);
      throw wrappedError;
    }
  };
}

// Close codes that mean the transport died rather than the peer rejecting the
// message: retrying a fresh connection can succeed. Everything else (protocol
// or policy violations) keeps failing fast, since the same payload would lose
// again on a new socket. See the IANA WebSocket close-code registry.
const TRANSIENT_CLOSE_CODES: ReadonlySet<number> = new Set([1006, 1012, 1013]);
const CLOSE_CODE_REASONS: Readonly<Record<number, string>> = {
  1005: 'no status received',
  1006: 'abnormal closure, connection dropped without a close frame',
  1012: 'service restart',
  1013: 'try again later',
};

export class WebSocketProvider implements ApiProvider {
  url: string;
  private readonly providerId: string;
  config: WebSocketProviderConfig;
  timeoutMs: number;
  transformResponse: (data: any) => ProviderResponse;
  streamResponse?: Promise<StreamResponse>;

  constructor(url: string, options: ProviderOptions) {
    this.config = options.config as WebSocketProviderConfig;
    this.url = this.config.url || url;
    this.providerId = getSafeProviderId(this.url);
    this.timeoutMs = this.config.timeoutMs || getRequestTimeoutMs();
    this.transformResponse = createTransformResponse(
      this.config.transformResponse || this.config.responseParser,
    );
    this.streamResponse = this.config.streamResponse
      ? createStreamResponse(this.config.streamResponse)
      : undefined;
    invariant(
      this.config.messageTemplate,
      `Expected WebSocket provider ${this.providerId} to have a config containing {messageTemplate}, but got ${safeJsonStringify(
        sanitizeProviderObject(this.config, 'provider config'),
      )}`,
    );
  }

  id(): string {
    return this.providerId;
  }

  toString(): string {
    return `[WebSocket Provider ${this.providerId}]`;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    if (signal?.aborted) {
      throw getCallerAbortError(signal);
    }
    const vars = {
      ...(context?.vars || {}),
      prompt,
    };
    const nunjucks = getNunjucksEngine(context?.filters);
    const url = nunjucks.renderString(this.url, vars);
    const message = nunjucks.renderString(this.config.messageTemplate, vars);
    const streamResponse = this.streamResponse == null ? undefined : await this.streamResponse;

    let accumulator: ProviderResponse = { error: 'unknown error occurred' };
    return new Promise<ProviderResponse>((resolve, reject) => {
      if (signal?.aborted) {
        reject(getCallerAbortError(signal));
        return;
      }
      const wsOptions: ClientOptions = {};
      const protocols = normalizeWebSocketProtocols(this.config.protocols);
      if (this.config.headers) {
        wsOptions.headers = this.config.headers;
      }
      try {
        new URL(url);
      } catch {
        reject(new Error('Failed to create WebSocket connection'));
        return;
      }
      const ws =
        protocols.length > 0
          ? new WebSocket(url, protocols, wsOptions)
          : new WebSocket(url, wsOptions);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const settle = (result: ProviderResponse | Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        signal?.removeEventListener('abort', onAbort);
        ws.close();
        if (result instanceof Error) {
          reject(result);
        } else if (result.error || result.output === undefined) {
          reject(new Error(result.error || 'No output from provider'));
        } else {
          resolve(result);
        }
      };
      const onAbort = () => settle(getCallerAbortError(signal!));
      const resetTimeout = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => {
          logger.error('[WebSocket Provider] Request timed out');
          settle(new Error(`WebSocket request timed out after ${this.timeoutMs}ms`));
        }, this.timeoutMs);
      };
      resetTimeout();

      ws.onmessage = (event) => {
        if (settled) {
          return;
        }
        if (streamResponse) {
          resetTimeout();
          try {
            const frame = streamResponse(accumulator, event, context);
            if (isPromise(frame)) {
              // Consume any rejection before closing the socket.
              void frame.catch(() => undefined);
              throw new TypeError('streamResponse must return [result, complete] synchronously');
            }
            const [newAccumulator, isComplete] = frame;
            accumulator = newAccumulator;
            if (isComplete) {
              settle(processResult(accumulator));
            }
          } catch (err) {
            settle(new Error(`Error executing streamResponse function: ${String(err)}`));
          }
          return;
        }

        try {
          let data = event.data;
          if (typeof data === 'string') {
            try {
              data = JSON.parse(data);
            } catch {
              // Plain text responses are valid.
            }
          }
          settle(processResult(this.transformResponse(data)));
        } catch (err) {
          settle(new Error(`Failed to process response: ${String(err)}`));
        }
      };

      ws.onerror = (event) => {
        if (!settled) {
          logger.error('[WebSocket Provider] Connection failed');
          settle(getSafeWebSocketError(event));
        }
      };

      ws.onclose = (event) => {
        const transientClose =
          TRANSIENT_CLOSE_CODES.has(event.code) || (event.code === 1005 && !event.wasClean);
        if (transientClose) {
          const transient = new Error(
            `WebSocket closed mid-stream by the peer with code ${event.code} (${
              CLOSE_CODE_REASONS[event.code] ?? 'abnormal close'
            })`,
          ) as NodeJS.ErrnoException & { retryAfterMs?: number };
          transient.code = 'ECONNRESET';
          if (event.code === 1012) {
            // IANA's 5 to 30 second reconnect window, with headroom for the
            // default retry policy's additive jitter of up to 20 percent.
            transient.retryAfterMs = 5000 + Math.random() * 20000;
          }
          settle(transient);
          return;
        }
        settle(
          new Error(
            `WebSocket connection closed before the response completed (code ${event.code ?? 'unknown'})`,
          ),
        );
      };

      ws.onopen = () => {
        if (settled) {
          return;
        }
        if (streamResponse) {
          resetTimeout();
        }
        ws.send(message);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
      }
    });
  }
}
