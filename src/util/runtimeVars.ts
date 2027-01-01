/** Multi-turn sessions use sessionId, other runtime fields use an underscore prefix. */
export function isRuntimeVar(key: string): boolean {
  return key.startsWith('_') || key === 'sessionId';
}
