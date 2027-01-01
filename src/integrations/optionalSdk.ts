import { createRequire } from 'node:module';
import path from 'node:path';

import semverSatisfies from 'semver/functions/satisfies.js';
import { getDirectory } from '../esm';
import {
  isMissingPackageImportError,
  optionalPackageInstallHint,
} from '../util/packageImportErrors';
import { getPackageVersion } from '../util/packageVersion';

interface OptionalSdk {
  name: string;
  supportedVersions: string;
  installVersion: string;
  requiredFor: string;
  requirement: string;
}

export async function loadOptionalSdk<T>(sdk: OptionalSdk, load: () => Promise<T>): Promise<T> {
  const installCommand = `npm install promptfoo ${sdk.name}@${sdk.installVersion}`;
  try {
    // Resolve from Promptfoo through Node's loader, including Plug'n'Play and CommonJS NODE_PATH.
    const require = createRequire(path.join(getDirectory(), 'package.json'));
    const entryPoint = require.resolve(sdk.name);
    const version = getPackageVersion(sdk.name, entryPoint);
    if (!version || !semverSatisfies(version, sdk.supportedVersions)) {
      throw new Error(
        `${sdk.requirement} (found ${version ?? 'unknown'}). ${optionalPackageInstallHint(installCommand)}`,
      );
    }

    return await load();
  } catch (error) {
    if (isMissingPackageImportError(error, sdk.name)) {
      throw new Error(
        `The ${sdk.name} package is required for ${sdk.requiredFor}. ${optionalPackageInstallHint(installCommand)}`,
      );
    }
    throw error;
  }
}
