type Metadata = {
  __promptfoo?: { literalVars?: unknown; varsFileKeys?: unknown; remote?: boolean };
};

/** Generated variables and their inputVars copies must remain literal through config loading and evaluation. */
export function getLiteralVarNames(
  parent: object,
  field = 'vars',
  marker: 'literalVars' | 'varsFileKeys' = 'literalVars',
): string[] | undefined {
  const metadata =
    field === 'vars'
      ? (parent as { metadata?: Metadata }).metadata
      : field === 'inputVars'
        ? (parent as Metadata)
        : undefined;
  const names = metadata?.__promptfoo?.[marker];
  // Old exports can redact a secret-shaped name in this list while retaining the
  // original key in vars. Its value must never fall through to file/template loading.
  if (Array.isArray(names) && names.includes('[REDACTED]') && field in parent) {
    throw new Error(
      'Cannot replay redacted literal variable names. Regenerate the test with short variable names.',
    );
  }
  return Array.isArray(names) && names.every((name) => typeof name === 'string')
    ? names
    : undefined;
}

// Remote vars are entirely data. Other exports mark individual names.
export function getConfigLiteralKeys(parent: object, key: string): true | string[] | undefined {
  // Conversation history may contain model output at any nesting depth.
  if (key === '_conversation') {
    return true;
  }
  if (key !== 'vars' && key !== 'inputVars') {
    return;
  }
  if (key === 'vars' && (parent as { metadata?: Metadata }).metadata?.__promptfoo?.remote) {
    return true;
  }
  const imported = getLiteralVarNames(parent, key, 'varsFileKeys');
  const literal = getLiteralVarNames(parent, key);
  return imported ? [...(literal ?? []), ...imported] : literal;
}

/** Apply config processing to operator fields while preserving a generated row's literal values. */
export function processConfigField(
  parent: object,
  key: string,
  value: unknown,
  processValue: (child: unknown) => unknown,
): unknown {
  const keys = getConfigLiteralKeys(parent, key);
  if (keys === true) {
    return value;
  }
  if (!keys || !value || typeof value !== 'object' || Array.isArray(value)) {
    return processValue(value);
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, child]) => [
      name,
      keys.includes(name) ? child : processValue(child),
    ]),
  );
}
