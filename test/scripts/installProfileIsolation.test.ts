import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertIsolatedConsumerRoot } from '../../scripts/installProfileIsolation';

describe('assertIsolatedConsumerRoot', () => {
  let temporaryRoot: string;
  let checkout: string;

  beforeEach(() => {
    temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'install-profile-isolation-'));
    checkout = path.join(temporaryRoot, 'checkout');
    fs.mkdirSync(checkout);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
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

  it('rejects an external ancestor installation beyond the immediate parent', () => {
    const consumer = directory('external/tmp/nested/consumer');
    const nodeModules = directory('external/node_modules');

    expect(() => assertIsolatedConsumerRoot(consumer, checkout)).toThrow(
      `Consumer root has an ancestor node_modules entry: ${fs.realpathSync(nodeModules)}`,
    );
  });

  it('rejects an ancestor node_modules symlink, including a dangling target', () => {
    const consumer = directory('external/tmp/consumer');
    const nodeModules = path.join(temporaryRoot, 'external/node_modules');
    fs.symlinkSync(path.join(temporaryRoot, 'missing-target'), nodeModules, 'dir');

    expect(() => assertIsolatedConsumerRoot(consumer, checkout)).toThrow(
      'ancestor node_modules entry',
    );
  });

  it('rejects an ancestor node_modules entry even when it is a regular file', () => {
    const consumer = directory('external/consumer');
    fs.writeFileSync(path.join(temporaryRoot, 'external/node_modules'), 'unexpected entry');

    expect(() => assertIsolatedConsumerRoot(consumer, checkout)).toThrow(
      'ancestor node_modules entry',
    );
  });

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
