import fs from 'fs';
import path from 'path';

import Clone from 'rfdc';
import cliState from '../cliState';
import { importModule } from '../esm';
import { type Assertion, type AssertionSet, isApiProvider, type TestCase } from '../types/index';
import { localFilePath } from '../util/functions/loadFunction';
import { loadYaml } from '../util/yamlLoad';

const clone = Clone();

// Live grading providers can hold circular SDK clients, so keep them, and those in a typed
// provider map, by reference while copying the rest of each assertion.
function cloneAssertion(assertion: Assertion | AssertionSet): Assertion | AssertionSet {
  if (assertion.type === 'assert-set') {
    return {
      ...clone({ ...assertion, assert: [] }),
      assert: assertion.assert.map((entry) => cloneAssertion(entry) as Assertion),
    };
  }
  const { provider, ...rest } = assertion;
  return provider ? { ...clone(rest), provider: cloneGradingProvider(provider) } : clone(assertion);
}

function cloneGradingProvider(provider: NonNullable<Assertion['provider']>) {
  return typeof provider !== 'object' || isApiProvider(provider)
    ? provider
    : Object.fromEntries(
        Object.entries(provider).map(([key, value]) => [
          key,
          isApiProvider(value) ? value : clone(value),
        ]),
      );
}

// Preserve live providers: SDK clients can have circular state and prototype methods.
export function cloneTest<T extends TestCase>(test: T): T {
  const { provider, options, assert, ...rest } = test;
  const ret = clone(rest) as T;
  if (provider) {
    ret.provider = isApiProvider(provider) ? provider : clone(provider);
  }
  if (options) {
    const { provider: grader, ...settings } = options;
    ret.options = clone(settings);
    if (grader) {
      ret.options.provider = cloneGradingProvider(grader);
    }
  }
  if (assert) {
    ret.assert = assert.map(cloneAssertion);
  }

  // rfdc omits symbol keys, including loaded-media metadata used by graders.
  // Clone their values too so assertions retain independent variable ownership.
  if (test.vars && ret.vars) {
    for (const key of Object.getOwnPropertySymbols(test.vars)) {
      if (Object.prototype.propertyIsEnumerable.call(test.vars, key)) {
        Object.defineProperty(ret.vars, key, {
          value: clone(Reflect.get(test.vars, key)),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
  }

  return ret;
}

export function getFinalTest(test: TestCase, assertion: Assertion) {
  const ret = cloneTest(test);
  ret.options ??= {};
  ret.options.provider = assertion.provider || test?.options?.provider;
  ret.options.rubricPrompt = assertion.rubricPrompt || ret.options.rubricPrompt;
  return Object.freeze(ret);
}

/**
 * Imports a JavaScript assertion file and returns the function it exports.
 * Throws when the file cannot be loaded or does not export a function.
 */
export async function resolveJavaScriptFileFunction(
  filePath: string,
  functionName: string | undefined,
  // biome-ignore lint/suspicious/noExplicitAny: I think this is hotloading JS
): Promise<(...args: any[]) => any> {
  const requiredModule = await importModule(filePath, functionName);
  if (functionName && typeof requiredModule?.[functionName] === 'function') {
    return requiredModule[functionName].bind(requiredModule);
  } else if (typeof requiredModule === 'function') {
    return requiredModule;
  } else if (typeof requiredModule?.default === 'function') {
    return requiredModule.default.bind(requiredModule);
  }
  if (functionName) {
    throw new Error(
      `Assertion malformed: ${filePath} must export a function named "${functionName}"`,
    );
  }
  throw new Error(
    `Assertion malformed: ${filePath} must export a function or have a default export as a function`,
  );
}

export async function loadFromJavaScriptFile(
  filePath: string,
  functionName: string | undefined,
  args: unknown[],
  // biome-ignore lint/suspicious/noExplicitAny: I think this is hotloading JS
): Promise<any> {
  const fn = await resolveJavaScriptFileFunction(filePath, functionName);
  return fn(...args);
}

export function resolveAssertionFileUrl(fileUrl: string) {
  const reference = localFilePath(fileUrl);
  // Skip the drive colon on Windows before looking for an export selector.
  const separator = reference.indexOf(':', path.parse(reference).root.length);
  const script = separator === -1 ? reference : reference.slice(0, separator);
  const functionName = separator === -1 ? undefined : reference.slice(separator + 1);
  return { filePath: path.resolve(cliState.basePath || '', script), functionName };
}

export function processFileReference(fileRef: string): object | string {
  const basePath = cliState.basePath || '';
  const filePath = path.resolve(basePath, localFilePath(fileRef));
  const fileContent = fs.readFileSync(filePath, 'utf8');
  const extension = path.extname(filePath);
  if (['.json', '.yaml', '.yml'].includes(extension)) {
    return loadYaml(fileContent) as object;
  } else if (extension === '.txt') {
    return fileContent.trim();
  } else {
    throw new Error(`Unsupported file type: ${filePath}`);
  }
}

export function coerceString(value: string | object): string {
  if (typeof value === 'string') {
    return value;
  }
  return JSON.stringify(value);
}
