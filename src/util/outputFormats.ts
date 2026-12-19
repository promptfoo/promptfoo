import * as path from 'path';

import { OutputFileExtension } from '../types';

export const JUNIT_XML_OUTPUT_SUFFIX = '.junit.xml';

export type OutputFileFormat = OutputFileExtension | 'junit.xml' | 'sarif';

export const SUPPORTED_OUTPUT_FILE_FORMATS = [
  ...OutputFileExtension.options,
  'junit.xml',
  'sarif',
] as const;

export function getOutputFileFormat(outputPath: string): OutputFileFormat | undefined {
  if (outputPath.toLowerCase().endsWith(JUNIT_XML_OUTPUT_SUFFIX)) {
    return 'junit.xml';
  }
  if (path.extname(outputPath).toLowerCase() === '.sarif') {
    return 'sarif';
  }

  return OutputFileExtension.safeParse(path.extname(outputPath).slice(1).toLowerCase()).data;
}

export function getJsonlOutputPaths(outputPath: string | string[] | undefined): string[] {
  return [outputPath]
    .flat()
    .filter(
      (path): path is string => typeof path === 'string' && getOutputFileFormat(path) === 'jsonl',
    );
}
