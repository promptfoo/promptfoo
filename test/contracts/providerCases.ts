type ProviderCase = [input: unknown, accepted: boolean];

export function validConfig(id: string, config: object): ProviderCase {
  return [{ id, config }, true];
}

export function invalidConfig(id: string, config: object): ProviderCase {
  return [{ id, config }, false];
}

export function mcpProviderCases(id: string): ProviderCase[] {
  const mcp = { server: { command: 'fixture' }, defaultArgs: { session: 'ignored' } };
  return [
    validConfig(id, { mcp: { enabled: true, server: { command: 'fixture' } } }),
    invalidConfig(id, { mcp }),
    invalidConfig(id, { mcp: { server: { command: 'fixture' }, transform: 'output' } }),
  ];
}
