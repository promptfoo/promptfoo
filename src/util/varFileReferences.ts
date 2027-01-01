import * as fs from 'fs';
import * as path from 'path';

import { escape as escapeGlob } from 'glob/raw';
import { getLiteralVarNames } from '../contracts/literalVars';
import { localFilePath } from './functions/loadFunction';

import type { TestCase } from '../types/index';

type FileVars = TestCase['vars'];

/**
 * Map authored file strings and array entries. Literal vars and nested objects remain data.
 * Return the original vars object when no reference changes.
 */
export function mapVarFileReferences(
  row: Pick<TestCase, 'vars' | 'metadata'>,
  mapReference: (reference: string) => string,
): FileVars {
  const { vars } = row;
  const literalVars = getLiteralVarNames(row);
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) {
    return vars;
  }
  let changed = false;
  const prepare = (value: unknown): unknown => {
    if (typeof value !== 'string' || !value.startsWith('file://')) {
      return value;
    }
    const prepared = mapReference(value);
    changed ||= prepared !== value;
    return prepared;
  };
  const prepared = Object.fromEntries(
    Object.entries(vars).map(([name, value]) => [
      name,
      literalVars?.includes(name)
        ? value
        : Array.isArray(value)
          ? value.map(prepare)
          : prepare(value),
    ]),
  );
  return changed ? (prepared as FileVars) : vars;
}

/** Pin a file var while escaping only the directory injected into an authored glob. */
export function pinVarFileReference(reference: string, basePath: string): string {
  const filePath = localFilePath(reference);
  const resolved = path.resolve(basePath, filePath);
  if (fs.existsSync(resolved)) {
    return `file://${resolved}`;
  }
  // Even a missing literal filename goes through glob expansion in the evaluator.
  const literalBase = escapeGlob(path.resolve(basePath), { windowsPathsNoEscape: true });
  return `file://${path.resolve(literalBase, filePath)}`;
}
