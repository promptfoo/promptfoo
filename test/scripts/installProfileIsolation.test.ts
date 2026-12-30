import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertIsolatedConsumerRoot } from '../../scripts/installProfileIsolation';
import { createTempDir, removeTempDir } from '../util/utils';

describe('assertIsolatedConsumerRoot', () => {
  let temporaryRoot: string;
  let checkout: string;

  beforeEach(() => {
    temporaryRoot = createTempDir('install-profile-isolation-');
    checkout = directory('checkout');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    removeTempDir(temporaryRoot);
  });

  function directory(relativePath: string): string {
    const result = path.join(temporaryRoot, relativePath);
    fs.mkdirSync(result, { recursive: true });
    return result;
  }

  it('accepts an installed consumer in a sibling directory sharing the checkout prefix', () => {
    const consumer = directory('checkout-consumer');
    directory('checkout-consumer/node_modules');
    directory('checkout/node_modules');
    expect(() => assertIsolatedConsumerRoot(consumer, checkout)).not.toThrow();
  });

  it.each(['checkout', 'checkout/tmp/consumer'])(
    'rejects %s even without a checkout installation',
    (relative) => {
      const consumer = directory(relative);
      expect(() => assertIsolatedConsumerRoot(consumer, checkout)).toThrow('outside the checkout');
    },
  );

  it.each(['directory', 'dangling symlink', 'regular file'])(
    'rejects a node_modules %s beyond the immediate parent',
    (kind) => {
      const consumer = directory('external/tmp/nested/consumer');
      const nodeModules = path.join(fs.realpathSync(temporaryRoot), 'external/node_modules');
      if (kind === 'directory') {
        fs.mkdirSync(nodeModules);
      } else if (kind === 'dangling symlink') {
        fs.symlinkSync(path.join(temporaryRoot, 'missing-target'), nodeModules, 'dir');
      } else {
        fs.writeFileSync(nodeModules, 'unexpected entry');
      }
      expect(() => assertIsolatedConsumerRoot(consumer, checkout)).toThrow(
        'Consumer root has an ancestor node_modules entry: ' + nodeModules,
      );
    },
  );

  it('checks containment using both canonical paths', () => {
    const nested = directory('checkout/tmp/consumer');
    const alias = path.join(temporaryRoot, 'external-alias');
    const checkoutAlias = path.join(temporaryRoot, 'checkout-alias');
    fs.symlinkSync(nested, alias, 'dir');
    fs.symlinkSync(checkout, checkoutAlias, 'dir');
    expect(() => assertIsolatedConsumerRoot(alias, checkoutAlias)).toThrow('outside the checkout');
  });

  it('checks the real ancestors of a symlinked consumer outside the checkout', () => {
    const consumer = directory('external/tmp/consumer');
    directory('external/node_modules');
    const alias = path.join(temporaryRoot, 'consumer-alias');
    fs.symlinkSync(consumer, alias, 'dir');

    expect(() => assertIsolatedConsumerRoot(alias, checkout)).toThrow(
      'ancestor node_modules entry',
    );
  });

  it('rejects a consumer path that has not been created', () => {
    expect(() => assertIsolatedConsumerRoot(path.join(temporaryRoot, 'missing'), checkout)).toThrow(
      /ENOENT/,
    );
  });

  it('rejects a regular file as a consumer root', () => {
    const consumer = path.join(temporaryRoot, 'file');
    fs.writeFileSync(consumer, 'not a directory');

    expect(() => assertIsolatedConsumerRoot(consumer, checkout)).toThrow(
      'Consumer root must be a directory',
    );
  });

  it('preserves errors when ancestor isolation cannot be inspected', () => {
    const consumer = directory('consumer');
    const denied = Object.assign(new Error('access denied'), { code: 'EACCES' });
    vi.spyOn(fs, 'lstatSync').mockImplementation(() => {
      throw denied;
    });

    expect(() => assertIsolatedConsumerRoot(consumer, checkout)).toThrow(denied);
  });
});
