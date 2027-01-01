type Metadata = { __promptfoo?: { literalVars?: unknown; literalPolicy?: boolean } };

/** Generated variables and their inputVars copies must remain literal through config loading and evaluation. */
export function getLiteralVarNames(parent: object, field = 'vars'): string[] | undefined {
  const metadata =
    field === 'vars'
      ? (parent as { metadata?: Metadata }).metadata
      : field === 'inputVars'
        ? (parent as Metadata)
        : undefined;
  const names = metadata?.__promptfoo?.literalVars;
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

/** Apply config processing to operator fields while preserving a generated row's literal values. */
export function processConfigField(
  parent: object,
  key: string,
  value: unknown,
  processValue: (child: unknown) => unknown,
): unknown {
  // Strategies also keep a copy of a literal input in metadata.originalText.
  if (key === 'originalText' && getLiteralVarNames(parent, 'inputVars')?.length) {
    return value;
  }
  // Multi-input generation snapshots the __prompt variable in metadata.
  if (
    key === '__promptfooMaterializedMultiInputPrompt' &&
    getLiteralVarNames(parent, 'inputVars')?.includes('__prompt')
  ) {
    return value;
  }
  const keys = getLiteralVarNames(parent, key);
  // Both copies of the policy are data once generation has assigned its policy ID.
  const generatedPolicy =
    'pluginId' in parent &&
    parent.pluginId === 'policy' &&
    Object.prototype.hasOwnProperty.call(parent, 'policyId');
  if (
    key === 'policy' &&
    (generatedPolicy || (parent as Metadata).__promptfoo?.literalPolicy === true)
  ) {
    return value;
  }
  const literal = generatedPolicy && key === 'pluginConfig' ? ['policy'] : keys;
  if (!literal || !value || typeof value !== 'object' || Array.isArray(value)) {
    return processValue(value);
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, child]) => [
      name,
      literal.includes(name) ? child : processValue(child),
    ]),
  );
}
