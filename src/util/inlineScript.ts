import logger from '../logger';
import {
  createSecureTempDirectory,
  removeSecureTempDirectory,
  writeSecureTempFile,
} from './secureTempFiles';

/** Keep the private file alive until the interpreter has finished reading it. */
export async function runInlineScript<T>(
  language: 'Python' | 'Ruby',
  code: string,
  run: (file: string) => Promise<T>,
): Promise<T> {
  const filename = language === 'Python' ? 'script.py' : 'script.rb';
  let tempDirectory: string | undefined;
  try {
    tempDirectory = await createSecureTempDirectory(`promptfoo-${language.toLowerCase()}-code-`);
    const tempFilePath = await writeSecureTempFile(tempDirectory, filename, code);
    return await run(tempFilePath);
  } catch (error) {
    logger.error(`Error executing ${language} code: ${error}`);
    throw error;
  } finally {
    if (tempDirectory) {
      try {
        await removeSecureTempDirectory(tempDirectory);
      } catch (error) {
        logger.error(`Error removing temporary ${language} code directory: ${error}`);
      }
    }
  }
}
