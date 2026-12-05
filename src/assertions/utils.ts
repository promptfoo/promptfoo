import fs from 'fs';
import path from 'path';

import Clone from 'rfdc';
import cliState from '../cliState';
import { importModule } from '../esm';
import { type Assertion, isApiProvider, type TestCase } from '../types/index';
import { loadYaml } from '../util/yamlLoad';

const clone = Clone();

// Grading config accepts a provider directly or a map of roles (text, embedding, etc.).
// Keep live clients shared and give each assertion its own copy of ordinary options.
function cloneGradingProvider(provider: unknown) {
  if (!provider || typeof provider !== 'object' || isApiProvider(provider)) {
    return provider;
  }
  return Object.fromEntries(
    Object.entries(provider).map(([key, value]) => [
      key,
      isApiProvider(value) ? value : clone(value),
    ]),
  );
}

function cloneAssertionTree<T extends { provider?: unknown; assert?: TestCase['assert'] }>(
  config: T,
): T {
  const copy = { ...config };
  const { provider, assert, ...fields } = copy;
  Object.assign(copy, clone(fields));
  if (provider) {
    copy.provider = cloneGradingProvider(provider);
  }
  if (assert) {
    copy.assert = assert.map(cloneAssertionTree);
  }
  return copy;
}

export function getFinalTest(test: TestCase, assertion: Assertion) {
  const { options, provider, ...fields } = test;
  const ret = {
    ...cloneAssertionTree(fields),
    ...('provider' in test && { provider }),
    options: {
      ...clone({ ...options, provider: undefined }),
      provider: assertion.provider || options?.provider,
    },
  };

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

export function processFileReference(fileRef: string): object | string {
  const basePath = cliState.basePath || '';
  const filePath = path.resolve(basePath, fileRef.slice('file://'.length));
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
