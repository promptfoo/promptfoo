import nodeModule from 'node:module';

import semverSatisfies from 'semver/functions/satisfies.js';
import { isMissingPackageImportError, optionalPackageInstallHint } from './packageImportErrors';
import { getPackageVersion } from './packageVersion';

declare const __non_webpack_require__: NodeRequire;
const supportedEntries = new Map<string, string>();

export class OptionalPackageError extends Error {}

function nativeRequire() {
  // Webpack rewrites import.meta.url (including tsdown's __filename shim) to
  // the build path. Its native require stays relative to the deployed bundle.
  return typeof __non_webpack_require__ === 'function'
    ? __non_webpack_require__
    : nodeModule.createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
}

/** Validate the installed peer before executing any of its code. */
function resolveOptionalPackage(name: string, range: string): string {
  const spec = `${name}@${range}`;
  const cached = supportedEntries.get(spec);
  if (cached) {
    return cached;
  }
  const hint = optionalPackageInstallHint(`npm install promptfoo ${spec}`);
  let entry: string;
  try {
    entry = nativeRequire().resolve(name);
  } catch (error) {
    if (isMissingPackageImportError(error, name)) {
      throw new OptionalPackageError(`${name} is not installed. ${hint}`);
    }
    if ((error as NodeJS.ErrnoException).code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      throw new OptionalPackageError(`${name} has no supported entry point. ${hint}`);
    }
    throw error;
  }
  const version = getPackageVersion(name, entry);
  if (!version || !semverSatisfies(version, range)) {
    throw new OptionalPackageError(
      `${name} ${version ?? '(unknown version)'} is not supported. ${hint}`,
    );
  }
  supportedEntries.set(spec, entry);
  return entry;
}

export function loadOptionalPackage<T>(name: string, range: string, relativePath?: string): T {
  const entry = resolveOptionalPackage(name, range);
  return nodeModule.createRequire(entry)(relativePath ?? entry) as T;
}
