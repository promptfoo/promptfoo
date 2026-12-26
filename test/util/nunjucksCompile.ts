import nunjucks from 'nunjucks';
import { vi } from 'vitest';

// The public render method runs even on cache hits. Only count actual compilations.
function hasCompiler(value: object): value is { _compile(): void } {
  return '_compile' in value && typeof value._compile === 'function';
}

export function spyOnCompile() {
  const prototype = nunjucks.Template.prototype;
  if (!hasCompiler(prototype)) {
    throw new Error('Nunjucks template compiler unavailable');
  }
  return vi.spyOn(prototype, '_compile');
}
