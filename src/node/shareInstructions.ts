import chalk from 'chalk';
import dedent from 'dedent';
import ora from 'ora';
import { getDefaultShareViewBaseUrl } from '../constants';
import logger from '../logger';

/**
 * Prints the cloud-signup instructions shown when sharing is attempted without
 * a cloud account. Lives in the node layer so both the share CLI command and
 * the eval runner can use it without a cli-layer dependency.
 */
export function notCloudEnabledShareInstructions(): void {
  const cloudUrl = getDefaultShareViewBaseUrl();
  const welcomeUrl = `${cloudUrl}/welcome`;

  logger.info(dedent`

    » You need to have a cloud account to securely share your results.

    1. Please go to ${chalk.greenBright.bold(cloudUrl)} to sign up or log in.
    2. Follow the instructions at ${chalk.greenBright.bold(welcomeUrl)} to login to the command line.
    3. Run ${chalk.greenBright.bold('promptfoo share')}
  `);
}

export async function finishShare(
  upload: Promise<string | null>,
  text: string | undefined,
  onShared?: () => void,
): Promise<string | null> {
  const spinner = text
    ? ora({ text, prefixText: chalk.dim('»'), spinner: 'dots' }).start()
    : undefined;
  let url: string | null = null;
  try {
    url = await upload;
    if (url) {
      onShared?.();
      if (spinner) {
        spinner.succeed(url);
      } else {
        logger.info(`${chalk.dim('»')} ${chalk.green('✓')} ${url}`);
      }
    } else {
      spinner?.fail(chalk.red('Share failed'));
    }
  } catch (error) {
    spinner?.fail(chalk.red('Share failed'));
    logger.debug(`Share error: ${error}`);
  }
  return url;
}
