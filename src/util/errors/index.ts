import fs from 'fs';

import chalk from 'chalk';
import logger from '../../logger';

function errorFileHasContents(filePath: string): boolean {
  try {
    const stats = fs.statSync(filePath);
    return stats.isFile() && stats.size > 0;
  } catch (error) {
    // ENOENT means file doesn't exist, which is expected in many cases
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.debug(`[errorFileHasContents] Error checking if file has contents: ${filePath}`, {
        error,
      });
    }
    return false;
  }
}

export function printErrorInformation(errorLogFile?: string, debugLogFile?: string): void {
  if (errorLogFile && errorFileHasContents(errorLogFile)) {
    const lines = [
      '',
      'There were some errors during the operation. See logs for more details.',
      `Error log: ${chalk.green(errorLogFile)}`,
    ];
    if (debugLogFile) {
      lines.push(`Debug log: ${chalk.green(debugLogFile)}`);
    }
    logger.info(chalk.white(lines.join('\n')));
  }
}
