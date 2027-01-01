import * as path from 'path';

import { OutputFileExtension } from '../types';

export const JUNIT_XML_OUTPUT_SUFFIX = '.junit.xml';
export const VERDICT_JSON_OUTPUT_SUFFIX = '.verdict.json';
export const VERDICT_JSON_FILE_NAME = 'verdict.json';

export type OutputFileFormat = OutputFileExtension | 'junit.xml' | 'verdict.json';

export const SUPPORTED_OUTPUT_FILE_FORMATS = [
  ...OutputFileExtension.options,
  'junit.xml',
  'verdict.json',
] as const;

export function getOutputFileFormat(outputPath: string): OutputFileFormat | undefined {
  const lowerCasePath = outputPath.toLowerCase();
  if (lowerCasePath.endsWith(JUNIT_XML_OUTPUT_SUFFIX)) {
    return 'junit.xml';
  }

  if (
    lowerCasePath.endsWith(VERDICT_JSON_OUTPUT_SUFFIX) ||
    path.basename(lowerCasePath) === VERDICT_JSON_FILE_NAME
  ) {
    return 'verdict.json';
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
