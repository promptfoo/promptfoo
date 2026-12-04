import semverSatisfies from 'semver/functions/satisfies.js';
import {
  isMissingPackageImportError,
  optionalPackageInstallHint,
} from '../util/packageImportErrors';

const sdkVersion = '^6.0.286';
const installHint = () => optionalPackageInstallHint(`npm install promptfoo "ai@${sdkVersion}"`);

// Resolve the optional peer from the deployed bundle at runtime. A literal
// import would make bundlers such as esbuild resolve it during the build.
async function importAiMetadata(packageName: string): Promise<{ version: string }> {
  const { default: metadata }: { default: { version: string } } = await import(
    /* webpackIgnore: true */ /* @vite-ignore */ packageName + '/package.json',
    { with: { type: 'json' } }
  );
  return metadata;
}

export async function loadAiSdk(
  packageName = 'ai',
  readMetadata = importAiMetadata,
): Promise<typeof import('ai')> {
  const metadata = await readMetadata(packageName).catch((error: unknown) => {
    if (isMissingPackageImportError(error, packageName)) {
      throw new Error(
        `The Vercel AI Gateway provider requires the optional ai package. ${installHint()}`,
      );
    }
    if (
      error instanceof Error &&
      'code' in error &&
      error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
    ) {
      throw new Error(
        `The installed ai package does not expose version metadata required by the Vercel provider. ${installHint()}`,
      );
    }
    throw error;
  });
  if (!semverSatisfies(metadata.version, sdkVersion)) {
    throw new Error(
      `The installed ai package (${metadata.version}) is incompatible with the Vercel provider. ${installHint()}`,
    );
  }
  return import(/* webpackIgnore: true */ /* @vite-ignore */ packageName);
}
