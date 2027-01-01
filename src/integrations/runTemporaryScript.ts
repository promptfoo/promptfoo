import logger from '../logger';
import {
  createSecureTempDirectory,
  removeSecureTempDirectory,
  writeSecureTempFile,
} from '../util/secureTempFiles';

export async function runTemporaryScript<T>(
  language: 'Python' | 'Ruby',
  code: string,
  run: (scriptPath: string) => Promise<T>,
): Promise<T> {
  let directory: string | undefined;
  try {
    directory = await createSecureTempDirectory(`promptfoo-${language.toLowerCase()}-code-`);
    const filename = language === 'Python' ? 'script.py' : 'script.rb';
    const scriptPath = await writeSecureTempFile(directory, filename, code);
    // Keep the script available until the interpreter finishes.
    return await run(scriptPath);
  } catch (error) {
    logger.error(`Error executing ${language} code: ${error}`);
    throw error;
  } finally {
    if (directory) {
      try {
        await removeSecureTempDirectory(directory);
      } catch (error) {
        logger.error(`Error removing temporary ${language} code directory: ${error}`);
      }
    }
  }
}
