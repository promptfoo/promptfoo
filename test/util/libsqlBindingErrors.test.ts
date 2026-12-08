import { expect, it } from 'vitest';
import {
  formatLibsqlBindingErrorMessage,
  getLibsqlBindingTarget,
} from '../../src/util/libsqlBindingErrors';

it('identifies a native binding in an ESM resolution failure', () => {
  const error = Object.assign(
    new Error(
      "Cannot find package '@libsql/linux-x64-gnu' imported from /app/node_modules/@libsql/client/lib-esm/node.js",
    ),
    { code: 'ERR_MODULE_NOT_FOUND' },
  );
  expect(getLibsqlBindingTarget(error)).toBe('linux-x64-gnu');
});

function missing(name: string) {
  return Object.assign(
    new Error("Cannot find module '" + name + "'\nRequire stack:\n- /app/index.js"),
    { code: 'MODULE_NOT_FOUND' },
  );
}

it('identifies a native macOS binding in a require stack', () => {
  expect(getLibsqlBindingTarget(missing('@libsql/darwin-arm64'))).toBe('darwin-arm64');
});

it('limits binding repair advice to missing native modules', () => {
  for (const error of [
    null,
    undefined,
    'boom',
    new Error("Cannot find module '@libsql/darwin-arm64'"),
    ...[
      'some-other-pkg',
      '@libsql/client',
      '@libsql/client-wasm',
      '@libsql/core',
      '@libsql/hrana-client',
    ].map(missing),
  ]) {
    expect(getLibsqlBindingTarget(error), String(error)).toBeUndefined();
    expect(formatLibsqlBindingErrorMessage(error), String(error)).toBeUndefined();
  }
});
