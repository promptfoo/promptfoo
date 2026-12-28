import { types } from 'node:util';

import logger from '../logger';
import { requireLocalScriptProvider, withCloudScriptPolicy } from '../util/scriptExecution';

import type { CallApiContextParams } from '../types/index';
import type { MCPConfig } from './mcp/types';

export { requireLocalScriptProvider, withCloudScriptPolicy };

/** Check all transports before an MCP provider starts any of its servers. */
export function requireAllowedMcpTransports(config: MCPConfig): void {
  if (
    [config.server, ...(config.servers ?? [])].some((server) => server?.command || server?.path)
  ) {
    requireLocalScriptProvider();
  }
}

/**
 * Fields omitted from subprocess contexts because they contain functions or
 * circular references.
 */
const NON_SERIALIZABLE_CONTEXT_KEYS = new Set<string>([
  'getCache',
  'logger',
  'filters',
  'originalProvider',
] satisfies (keyof CallApiContextParams)[]);

/**
 * Snapshot the subprocess JSON without exposing host-only context fields.
 * Leave the caller's object intact and log only the removed field names.
 * A root JSON hook can move input outside vars, making a vars-only cache key unsafe.
 */
export function sanitizeScriptContext(
  providerLabel: string,
  context: CallApiContextParams | undefined,
  // Most subprocesses receive context as args[2]. Exec serializes it separately.
  rootKey = '2',
) {
  if (!context) {
    return { value: undefined, vars: undefined, usesCustomSerialization: false };
  }

  const stripped = [...NON_SERIALIZABLE_CONTEXT_KEYS].filter((key) => key in context);
  if (stripped.length > 0) {
    logger.debug(
      `${providerLabel} sanitized context: stripped non-serializable keys [${stripped.join(', ')}]`,
    );
  }

  // Remember both identities if a toJSON hook returns a different object.
  // A back-reference to the caller must never expose the unfiltered context.
  const ancestors = new Set<object>();
  let usesCustomSerialization = false;
  function snapshot(value: unknown, key: string): unknown {
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) {
      return value;
    }
    const isContext = value === context;
    if (isContext && ancestors.has(value)) {
      return undefined;
    }
    const hook = Reflect.get(value, 'toJSON');
    let source: unknown = value;
    if (typeof hook === 'function') {
      usesCustomSerialization ||= isContext;
      source = hook.call(value, key);
    }
    if (!source || typeof source !== 'object') {
      return typeof source === 'function' ? undefined : source;
    }
    if (ancestors.has(value) || ancestors.has(source)) {
      return undefined;
    }
    // Match JSON.stringify for boxed primitives and raw JSON values.
    if (types.isNumberObject(source)) {
      return Number(source);
    }
    if (types.isStringObject(source)) {
      return String(source);
    }
    if (types.isBooleanObject(source)) {
      return Boolean.prototype.valueOf.call(source);
    }
    if (types.isBigIntObject(source)) {
      return BigInt.prototype.valueOf.call(source);
    }
    if ((JSON as { isRawJSON?: (value: unknown) => boolean }).isRawJSON?.(source)) {
      return source;
    }

    ancestors.add(value);
    ancestors.add(source);
    const copy = Array.isArray(source)
      ? Array.from({ length: source.length }, (_, index) => snapshot(source[index], String(index)))
      : Object.fromEntries(
          Object.keys(source)
            .filter((field) => !isContext || !NON_SERIALIZABLE_CONTEXT_KEYS.has(field))
            .map((field) => [field, snapshot(Reflect.get(source, field), field)]),
        );
    ancestors.delete(value);
    ancestors.delete(source);
    return copy;
  }
  const value = snapshot(context, rootKey);
  const vars: unknown =
    value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'vars')
      ? Reflect.get(value, 'vars')
      : undefined;
  return { value, vars, usesCustomSerialization };
}
