import { loadApiProvider } from '../../src/providers';

export function loadWithConfig(path: string, config: Record<string, unknown>) {
  return loadApiProvider(path, { options: { config } });
}
