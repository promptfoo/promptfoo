import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';
import { safeJoin, safeResolve } from '../../src/util/pathUtils';

describe('safeJoin and safeResolve', () => {
  const absolute = path.resolve('file.txt');
  it.each([
    absolute,
    pathToFileURL(absolute).href,
    'file://C:/path/file.txt',
    'https://example.com/file.txt',
  ])('preserves %s regardless of preceding segments', (target) => {
    expect(safeJoin('base', 'dir', target)).toBe(target);
    expect(safeResolve('base', 'dir', target)).toBe(target);
  });

  it('joins relative segments and resolves them from the working directory', () => {
    const relative = path.join('base', 'dir', 'file.txt');
    expect(safeJoin('base', 'dir', 'file.txt')).toBe(relative);
    expect(safeResolve('base', 'dir', 'file.txt')).toBe(path.join(process.cwd(), relative));
  });

  it('defaults to the current directory with no path', () => {
    expect(safeJoin()).toBe('.');
    expect(safeJoin('')).toBe('.');
    expect(safeResolve()).toBe(process.cwd());
    expect(safeResolve('')).toBe(process.cwd());
  });
});
