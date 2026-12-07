import fs from 'fs';
import fsPromises from 'fs/promises';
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
  if (typeof provider !== 'object' || provider === null) {
    return clone(assertion);
  }
  const copiedProvider = isApiProvider(provider)
    ? provider
    : Object.fromEntries(
        Object.entries(provider).map(([key, value]) => [
          key,
          isApiProvider(value) ? value : clone(value),
        ]),
      );
  return { ...clone(rest), provider: copiedProvider };
}

export function getFinalTest(test: TestCase, assertion: Assertion) {
  // Deep copy. Omit live ApiProvider instances: rfdc does not copy prototype
  // methods, and SDK clients (e.g. Anthropic) contain circular refs that make
  // the default clone recurse until it blows the stack.
  const ret = clone({
    ...test,
    ...(test.options &&
      test.options.provider && {
        options: {
          ...test.options,
          provider: undefined,
        },
      }),
    ...(test.provider && {
      provider: undefined,
    }),
    ...(test.assert && {
      assert: undefined,
    }),
  });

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

  // Assertion provider overrides test provider
  ret.options = ret.options || {};
  // NOTE: Clone does not copy functions so we set the provider again
  if (test.provider) {
    ret.provider = test.provider;
  }
  if (test.assert) {
    ret.assert = test.assert.map(cloneAssertion);
  }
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

export async function readAssertions(filePath: string): Promise<Assertion[]> {
  try {
    const assertions = loadYaml(await fsPromises.readFile(filePath, 'utf-8')) as Assertion[];
    if (!Array.isArray(assertions) || assertions[0]?.type === undefined) {
      throw new Error('Assertions file must be an array of assertion objects');
    }
    return assertions;
  } catch (err) {
    throw new Error(`Failed to read assertions from ${filePath}:\n${err}`);
  }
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
