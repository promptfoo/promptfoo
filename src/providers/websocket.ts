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

interface WebSocketProviderConfig
  extends Omit<
    WebSocketProviderConfigInput,
    'transformResponse' | 'streamResponse' | 'responseParser'
  > {
  transformResponse?: string | Function;
  streamResponse?:
    | string
    | ((
        accumulator: ProviderResponse,
        data: any,
        context: CallApiContextParams | undefined,
      ) => [ProviderResponse, boolean]);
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

function isInlineHandler(expression: Expression | Super | null | undefined): boolean {
  // A bound function is still an inline handler, but context.callback.bind(...)
  // must never turn a value from the caller into an executable transform.
  while (expression?.type === 'CallExpression' && expression.callee.type === 'MemberExpression') {
    const { computed, property, object } = expression.callee;
    const bind = computed
      ? property.type === 'Literal' && property.value === 'bind'
      : property.type === 'Identifier' && property.name === 'bind';
    if (!bind) {
      return false;
    }
    expression = object;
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
    const invoke = first && first.type === 'ReturnStatement' && isInlineHandler(first.argument);
    return new Function(
      ...params,
      `return ${expression}${invoke ? '(accumulator, data, context)' : ''};`,
    );
  } catch (error) {
    if (!(error instanceof SyntaxError) || !/\breturn\b/.test(source)) {
      throw error;
    }
    // Keep local declarations in a separate scope from the injected parameters.
    return new Function(...params, `{\n${source}\n}`);
  }
}

function requireSynchronousFrame(frame: unknown): void {
  if (isPromise(frame)) {
    // Consume any rejection before closing the socket.
    void frame.catch(() => undefined);
    throw new TypeError('streamResponse must return [result, complete] synchronously');
  }
}

export async function createStreamResponse(
  transform: string | Function | undefined,
): Promise<
  (
    accumulator: ProviderResponse,
    data: any,
    context: CallApiContextParams | undefined,
  ) => [ProviderResponse, boolean]
> {
  if (!transform) {
    return (_accumulator, data) => [processResult(data), true];
  }

  if (typeof transform === 'function') {
    return (accumulator, data, context) => {
      try {
        // Pass accumulator, data, and context to user-provided function (extra args are safe)
        return (transform as any)(accumulator, data, context);
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        const wrappedError = new Error(`Error in stream response function: ${errorMessage}`);
        logger.error(wrappedError.message);
        throw wrappedError;
      }
    };
  }

  if (typeof transform === 'string' && transform.startsWith('file://')) {
    const { filename, functionName } = parseFileTransformReference(transform);
    const requiredModule = await importModule(
      path.resolve(cliState.basePath || '', filename),
      functionName,
    );
    if (typeof requiredModule === 'function') {
      return (accumulator, data, context) => {
        try {
          return requiredModule(accumulator, data, context);
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : String(err);
          const wrappedError = new Error(
            `Error in stream response function from ${filename}: ${errorMessage}`,
          );
          logger.error(wrappedError.message);
          throw wrappedError;
        }
      };
    }
    throw new Error(
      `stream response malformed: ${filename} must export a function or have a default export as a function`,
    );
  } else if (typeof transform === 'string') {
    const source = transform.trim();
    let compiled: Function | undefined;
    return (accumulator, data, context) => {
      // Compile lazily so malformed handlers still surface through the frame error path.
      compiled ??= compileStreamResponse(source);
      try {
        return compiled(accumulator, data, context, getProcessShim());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Error executing streamResponse function: ${message}`);
      }
    };
  }

  throw new Error(
    `Unsupported request transform type: ${typeof transform}. Expected a function, a string starting with 'file://' pointing to a JavaScript file, or a string containing a JavaScript expression.`,
  );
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
  streamResponse?: Promise<
    (
      accumulator: ProviderResponse,
      data: any,
      context: CallApiContextParams | undefined,
    ) => [ProviderResponse, boolean]
  >;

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

    logger.debug(`Sending WebSocket message: ${message}`);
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
            logger.debug(`[WebSocket Provider] Data Received: ${JSON.stringify(event.data)}`);
          } catch {
            // Logging must not interrupt the stream.
          }
          try {
            const frame = streamResponse(accumulator, event, context);
            requireSynchronousFrame(frame);
            const [newAccumulator, isComplete] = frame;
            accumulator = newAccumulator;
            if (isComplete) {
              settle(processResult(accumulator));
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            logger.debug(`[WebSocket Provider]: ${message}`);
            settle(new Error(`Error executing streamResponse function: ${message}`));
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
            logger.debug(`[WebSocket Provider] Data Received: ${safeJsonStringify(data)}`);
          }
          const result = processResult(this.transformResponse(data));
          if (result.error) {
            settle(new Error(result.error));
          } else if (result.output === undefined) {
            settle(new Error('No output from provider'));
          } else {
            settle(result);
          }
        } catch (err) {
          logger.debug(
            `[WebSocket Provider]: Error processing response: ${(err as Error).message}`,
          );
          settle(new Error(`Failed to process response: ${(err as Error).message}`));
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
        logger.debug(`[WebSocket Provider] Message sent: ${safeJsonStringify(message)}`);
        ws.send(message);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
      }
    });
  }
}
