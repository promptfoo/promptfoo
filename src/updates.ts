import { exec } from 'child_process';
import { promisify } from 'util';

import chalk from 'chalk';
import semverGt from 'semver/functions/gt.js';
import { TERMINAL_MAX_WIDTH, VERSION } from './constants';
import { getEnvBool, parseEnvBool } from './envars';
import logger from './logger';
import { getInitialProcessEnvironment } from './updates/initialProcessEnvironment';
import { getUpdateCommands } from './updates/updateCommands';
import { fetchWithTimeout } from './util/fetch/index';

const execAsync = promisify(exec);

/** Use the launch snapshot for the installer, never settings from project files. */
export async function updatePromptfoo(
  options: { check?: boolean; force?: boolean },
  sourceEnvironment: NodeJS.ProcessEnv = getInitialProcessEnvironment(),
): Promise<void> {
  try {
    const disabled =
      parseEnvBool(sourceEnvironment.PROMPTFOO_DISABLE_UPDATE) ||
      getEnvBool('PROMPTFOO_DISABLE_UPDATE');
    if (disabled && (options.check || !options.force)) {
      logger.info('Update check skipped because PROMPTFOO_DISABLE_UPDATE is enabled.');
      return;
    }
    const { getInstallationInfo, getUpdateMessage } = await import('./updates/installationInfo');
    if (options.check) {
      logger.info('Checking for updates...');
      logger.info(await getUpdateMessage(sourceEnvironment));
      return;
    }
    const projectRoot = process.cwd();
    const installation = getInstallationInfo(projectRoot, sourceEnvironment);
    if (!installation.canUpdate) {
      logger.info(installation.message);
      return;
    }
    logger.info('Installing the latest Promptfoo release from your npm registry...');
    const { runNpmUpdate } = await import('./updates/updateCommandUtils');
    await runNpmUpdate(installation.context);
    logger.info('Promptfoo updated. The next command will use the new version.');
  } catch (error) {
    logger.error(`Update failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode ||= 1;
  }
}

export async function getLatestVersion() {
  const response = await fetchWithTimeout(
    `https://api.promptfoo.dev/api/latestVersion`,
    {
      headers: { 'x-promptfoo-silent': 'true' },
    },
    10000,
  );
  if (!response.ok) {
    throw new Error(`Failed to fetch package information for promptfoo`);
  }
  const data = (await response.json()) as { latestVersion: string };
  return data.latestVersion;
}

export async function checkForUpdates(): Promise<boolean> {
  if (getEnvBool('PROMPTFOO_DISABLE_UPDATE')) {
    return false;
  }

  let latestVersion: string;
  try {
    latestVersion = await getLatestVersion();
  } catch {
    return false;
  }
  if (semverGt(latestVersion, VERSION)) {
    const border = '='.repeat(TERMINAL_MAX_WIDTH);
    const updateCommands = getUpdateCommands({
      isContainer: getEnvBool('PROMPTFOO_RUNNING_IN_DOCKER'),
      isOfficialDockerImage: getEnvBool('PROMPTFOO_OFFICIAL_DOCKER_IMAGE'),
      // Preserve the existing npx-first CLI guidance while sharing Docker command policy.
      isNpx: true,
    });

    const updateInstruction = updateCommands.isCustomContainer
      ? 'Update the Promptfoo source, dependency, or parent image, then rebuild and redeploy the container.'
      : updateCommands.commandType === 'docker'
        ? `Run ${chalk.green(updateCommands.primary)}. If this is a derived image, update its Promptfoo base and rebuild it. Then redeploy the container.`
        : `Please run ${chalk.green(updateCommands.primary)}${
            updateCommands.alternative ? ` or ${chalk.green(updateCommands.alternative)}` : ''
          } to update.`;
    logger.info(
      `\n${border}
${chalk.yellow('⚠️')} The current version of promptfoo ${chalk.yellow(
        VERSION,
      )} is lower than the latest available version ${chalk.green(latestVersion)}.

${updateInstruction}
${border}\n`,
    );
    return true;
  }
  return false;
}

export async function getModelAuditLatestVersion(): Promise<string | null> {
  try {
    const response = await fetchWithTimeout(
      'https://pypi.org/pypi/modelaudit/json',
      {
        headers: { 'x-promptfoo-silent': 'true' },
      },
      10000,
    );
    if (!response.ok) {
      return null;
    }
    const data = (await response.json()) as { info: { version: string } };
    return data.info.version;
  } catch {
    return null;
  }
}

export async function getModelAuditCurrentVersion(): Promise<string | null> {
  try {
    // Check the actual binary version (works with pip, pipx, or any installation method)
    const { stdout } = await execAsync('modelaudit --version');
    const versionMatch = stdout.match(/modelaudit,?\s+version\s+(\S+)/i);
    return versionMatch ? versionMatch[1] : null;
  } catch {
    return null;
  }
}

export async function checkModelAuditUpdates(): Promise<boolean> {
  if (getEnvBool('PROMPTFOO_DISABLE_UPDATE')) {
    return false;
  }

  const [currentVersion, latestVersion] = await Promise.all([
    getModelAuditCurrentVersion(),
    getModelAuditLatestVersion(),
  ]);

  if (!currentVersion || !latestVersion) {
    return false;
  }

  if (semverGt(latestVersion, currentVersion)) {
    const border = '='.repeat(TERMINAL_MAX_WIDTH);
    logger.info(
      `\n${border}
${chalk.yellow('⚠️')} The current version of modelaudit ${chalk.yellow(
        currentVersion,
      )} is lower than the latest available version ${chalk.green(latestVersion)}.

Please run ${chalk.green('pip install --upgrade modelaudit')} to update.
${border}\n`,
    );
    return true;
  }
  return false;
}
