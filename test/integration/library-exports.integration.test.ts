import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

const distDir = path.resolve(__dirname, '../../dist/src');
const buildExists = fs.existsSync(distDir);
// The integration job runs before the build. CI also tests the installed package in test:package-artifact.
const describeIfBuildExists = buildExists ? describe : describe.skip;

/**
 * Follows the relative chunk imports out of a built entry file and returns the byte size of the
 * full reachable local graph plus the set of bare (external) specifiers it pulls. Used to measure
 * the contracts subpath's real footprint rather than just its thin re-export shim.
 */
function readModuleClosure(entryPath: string): { totalBytes: number; bareSpecifiers: Set<string> } {
  const visited = new Set<string>();
  const bareSpecifiers = new Set<string>();
  let totalBytes = 0;
  const stack = [entryPath];

  while (stack.length > 0) {
    const filePath = stack.pop() as string;
    if (visited.has(filePath)) {
      continue;
    }
    visited.add(filePath);

    const source = fs.readFileSync(filePath, 'utf8');
    totalBytes += Buffer.byteLength(source);

    for (const match of source.matchAll(/(?:from|require|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      if (specifier.startsWith('.')) {
        stack.push(path.resolve(path.dirname(filePath), specifier));
      } else {
        bareSpecifiers.add(specifier.replace(/^node:/, '').split('/')[0]);
      }
    }
  }

  return { totalBytes, bareSpecifiers };
}

describeIfBuildExists('Library exports', () => {
  it('exposes the same library API to ESM and CommonJS callers', async () => {
    const esm = await import(pathToFileURL(path.join(distDir, 'index.js')).href);
    const cjs = require(path.join(distDir, 'index.cjs'));
    expect(Object.keys(cjs).sort()).toEqual(Object.keys(esm).sort());

    for (const library of [esm, cjs]) {
      expect(library.evaluate).toBeTypeOf('function');
      expect(library.loadApiProvider).toBeTypeOf('function');
      expect(library.default.evaluate).toBe(library.evaluate);
      expect(library.AssertionSchema.parse).toBeTypeOf('function');
      expect(library.AtomicTestCaseSchema.parse).toBeTypeOf('function');
      expect(library.TestSuiteSchema.parse).toBeTypeOf('function');
    }
  });

  it('ships Node CLI entrypoints in an ES module package', () => {
    for (const entry of ['entrypoint.js', 'main.js']) {
      expect(fs.readFileSync(path.join(distDir, entry), 'utf8')).toMatch(
        /^#!\/usr\/bin\/env node\r?\n/,
      );
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(distDir, 'package.json'), 'utf8'));
    expect(pkg.type).toBe('module');
  });

  it('should have lightweight, zod-only contracts builds', () => {
    // The contracts entry files are thin re-export shims; the real footprint lives in the shared
    // chunks they import. Measure the whole transitive closure (entry + every reachable local
    // chunk), not just the shim, so a regression that inlines a heavy dep into a chunk is caught.
    for (const entry of ['contracts.js', 'contracts.cjs']) {
      const { totalBytes, bareSpecifiers } = readModuleClosure(path.join(distDir, entry));
      // With custom code and WebSocket contracts: ~124 KB runtime and ~1.46 MB declarations.
      // Allow roughly 10% headroom; Zod remains the only external below.
      expect(totalBytes).toBeLessThan(136000);
      // Leaf-safe contract: zod is the ONLY external the subpath may pull. This catches both a
      // newly-leaked dependency (extra entry) AND zod accidentally being inlined (zod disappears).
      expect([...bareSpecifiers].sort()).toEqual(['zod']);
    }

    for (const declaration of ['contracts.d.ts', 'contracts.d.cts']) {
      const declarationPath = path.join(distDir, declaration);
      expect(fs.existsSync(declarationPath)).toBe(true);
      expect(fs.statSync(declarationPath).size).toBeLessThan(1590000);
    }
  });

  it.each(['js', 'cjs'])('exposes portable schemas from contracts.%s', async (extension) => {
    const entry = path.join(distDir, `contracts.${extension}`);
    const contracts =
      extension === 'cjs' ? require(entry) : await import(pathToFileURL(entry).href);
    expect(contracts.traceSpanCountBoundsError({ min: 0 })).toBeUndefined();
    expect(contracts.traceSpanDurationConfigError({ max: 0, attributes: [] })).toMatch(
      /attributes/,
    );
    expect(contracts.traceErrorSpansConfigError(-1)).toMatch(/integer/);
    expect(contracts.EmailSchema).toBeDefined();
    expect(contracts.GetUserResponseSchema).toBeDefined();
    expect(contracts.InputsSchema).toBeDefined();
    expect(contracts.PromptSchema).toBeDefined();
    expect(contracts.McpAuthInputSchema.safeParse({ type: 'api_key' }).success).toBe(false);
    expect(contracts.McpAuthSchema.parse({ type: 'none' })).toBeUndefined();
    expect(contracts.McpConfigInputSchema.safeParse({ server: {} }).success).toBe(false);
    expect(contracts.McpConfigSchema.parse({}).enabled).toBe(true);
    expect(contracts.HttpProviderConfigInputSchema.safeParse({ method: 'GET' }).success).toBe(true);
    expect(contracts.HttpProviderConfigInputSchema.safeParse({ method: 'POST' }).success).toBe(
      true,
    );
    expect(contracts.HttpAuthInputSchema.safeParse({ type: 'api_key', value: 'key' }).success).toBe(
      false,
    );
    expect(contracts.McpAuthInputJsonSchema.$schema).toBe(
      'http://json-schema.org/draft-07/schema#',
    );
  });
});
