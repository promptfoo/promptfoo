import { createRequire } from 'node:module';
import path from 'node:path';

import semverSatisfies from 'semver/functions/satisfies.js';
import { getDirectory } from '../esm';
import { isMissingPackageImportError } from '../util/packageImportErrors';
import { getPackageVersion } from '../util/packageVersion';
import { createBrowserProfileCleanup } from './browserProfileCleanup';

export const CHROMIUM_INSTALL_HINT =
  'Install matching Chromium with npx playwright install chromium in your project, ' +
  'or playwright install chromium for a global installation.';

const PLAYWRIGHT_INSTALL = 'npm install promptfoo "playwright@^1.63.0"';
const BROWSER_INSTALL =
  'npm install promptfoo "playwright@^1.63.0" "playwright-extra@^4.3.6" "puppeteer-extra-plugin-stealth@^2.11.2"';

function installationGuidance(command: string): string {
  if (command === BROWSER_INSTALL) {
    return (
      'In your npm project, install promptfoo first, then run ' +
      'node ./node_modules/promptfoo/vendor/rimraf-compat/setup.cjs --project .; ' +
      'npm pkg set --json \'overrides[puppeteer-extra-plugin-user-preferences@2.4.1].puppeteer-extra-plugin-user-data-dir={".":"2.4.1","rimraf":"file:./vendor/rimraf-compat"}\'; ' +
      'npm config set install-links true --location=project. ' +
      `Then run ${command} and npx playwright install chromium. ` +
      'Keep vendor/, .npmrc and the lockfile with your project. ' +
      'Use ordinary npm update, not targeted npm update rimraf, with npm 11.21.3. ' +
      'If an existing 2.4.1 lock retained registry rimraf, apply the setup then run ordinary npm update. ' +
      'For pnpm, install Promptfoo with pnpm add promptfoo and run the same setup.cjs copier first. ' +
      'Use the copied vendor files with two pnpm-workspace.yaml overrides: ' +
      '"puppeteer-extra-plugin-user-preferences@2.4.1>puppeteer-extra-plugin-user-data-dir": "2.4.1" and ' +
      '"puppeteer-extra-plugin-user-data-dir@2.4.1>rimraf": "file:./vendor/rimraf-compat". ' +
      'Then run pnpm add "playwright@^1.63.0" "playwright-extra@^4.3.6" "puppeteer-extra-plugin-stealth@^2.11.2" ' +
      'and pnpm exec playwright install chromium. ' +
      'Existing projects with those peers declared can regenerate with pnpm install --no-frozen-lockfile. ' +
      'Keep pnpm-workspace.yaml and pnpm-lock.yaml with the maintained vendor files.'
    );
  }
  return (
    `Install the packages together: ${command}. Then run: npx playwright install chromium. ` +
    `For a global installation, use ${command.replace('npm install ', 'npm install -g ')} ` +
    'and then playwright install chromium.'
  );
}

function checkVersion(name: string, version: string, range: string, command: string): void {
  if (!semverSatisfies(version, range)) {
    throw new Error(
      `The installed ${name} package (${version}) is incompatible; this provider requires ${range}. ` +
        installationGuidance(command),
    );
  }
}

export async function loadPlaywright(command = PLAYWRIGHT_INSTALL) {
  try {
    const { default: metadata } = await import('playwright/package.json', {
      with: { type: 'json' },
    });
    checkVersion('playwright', metadata.version, '^1.63.0', command);
    return await import('playwright');
  } catch (error) {
    if (isMissingPackageImportError(error, 'playwright')) {
      throw new Error(
        `This provider requires the optional Playwright package. ${installationGuidance(command)}`,
      );
    }
    throw error;
  }
}

export async function loadBrowserProviderDependencies() {
  const playwright = await loadPlaywright(BROWSER_INSTALL);
  try {
    const [{ default: extra }, { default: stealthMetadata }] = await Promise.all([
      import('playwright-extra/package.json', { with: { type: 'json' } }),
      import('puppeteer-extra-plugin-stealth/package.json', { with: { type: 'json' } }),
    ]);
    checkVersion('playwright-extra', extra.version, '^4.3.6', BROWSER_INSTALL);
    checkVersion(
      'puppeteer-extra-plugin-stealth',
      stealthMetadata.version,
      '^2.11.2',
      BROWSER_INSTALL,
    );
    const [{ addExtra }, { default: stealth }] = await Promise.all([
      import('playwright-extra'),
      import('puppeteer-extra-plugin-stealth'),
    ]);
    // Stealth stores the profile path on its plugins. Isolate each session so
    // disconnecting one browser cannot clean up another browser's profile.
    const chromium = addExtra(playwright.chromium);
    const require = createRequire(path.join(getDirectory(), 'package.json'));
    const stealthRequire = createRequire(require.resolve('puppeteer-extra-plugin-stealth'));
    const preferencesRequire = createRequire(
      stealthRequire.resolve('puppeteer-extra-plugin-user-preferences'),
    );
    const profileEntry = preferencesRequire.resolve('puppeteer-extra-plugin-user-data-dir');
    const profileVersion = getPackageVersion('puppeteer-extra-plugin-user-data-dir', profileEntry);
    if (profileVersion !== '2.3.3' && profileVersion !== '2.4.1') {
      throw new Error(
        `Unsupported browser profile cleanup package. ${installationGuidance(BROWSER_INSTALL)}`,
      );
    }
    const compat = profileVersion === '2.4.1' ? createRequire(profileEntry)('rimraf') : undefined;
    if (
      profileVersion === '2.4.1' &&
      (typeof compat !== 'function' || typeof compat.observeDeletion !== 'function')
    ) {
      throw new Error(
        `Browser profile cleanup requires the compatibility package. ${installationGuidance(BROWSER_INSTALL)}`,
      );
    }
    const cleanup = createBrowserProfileCleanup(
      preferencesRequire('puppeteer-extra-plugin-user-data-dir'),
      compat?.observeDeletion,
    );
    chromium.plugins.setDependencyResolution('user-data-dir', cleanup.factory);
    chromium.use(stealth());
    return { chromium, cleanup: cleanup.cleanup };
  } catch (error) {
    if (
      ['playwright-extra', 'puppeteer-extra-plugin-stealth'].some((name) =>
        isMissingPackageImportError(error, name),
      )
    ) {
      throw new Error(
        `The Browser provider requires optional browser packages. ${installationGuidance(BROWSER_INSTALL)}`,
      );
    }
    throw error;
  }
}
