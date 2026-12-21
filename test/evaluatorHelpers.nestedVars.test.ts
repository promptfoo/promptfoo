import * as fs from 'fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  carryRuntimeVars,
  copySettledLeaves,
  markRuntimeVar,
  renderPrompt,
  resolveVariables,
  runtimeVarKeys,
  withVariableSources,
} from '../src/evaluatorHelpers';
import { runPython } from '../src/python/pythonUtils';
import { getLoadedFileMimeType } from '../src/util/file';
import { createMockProvider } from './factories/provider';
import { mockProcessEnv } from './util/utils';

import type { Prompt, VarValue } from '../src/types/index';

// Use vi.hoisted to define mocks and helpers that need to be accessible in vi.mock factories
const { actualPathResolve, dynamicModuleMocks, fsMocks, mockDynamicModule, mockPathResolve } =
  vi.hoisted(() => {
    const actualPath = require('path');
    const actualPathResolve = actualPath.resolve.bind(actualPath);
    const mockPathResolve = vi.fn((...paths: string[]) => actualPathResolve(...paths));
    const dynamicModuleMocks = new Map<string, any>();
    const mockDynamicModule = (filePath: string, moduleExport: any) => {
      const resolvedPath = actualPathResolve(filePath);
      dynamicModuleMocks.set(resolvedPath, moduleExport);
    };
    const fsMocks = {
      readFileSync: vi.fn(),
      writeFileSync: vi.fn(),
      statSync: vi.fn(),
      readdirSync: vi.fn(),
      existsSync: vi.fn(),
      mkdirSync: vi.fn(),
    };
    return {
      actualPathResolve,
      dynamicModuleMocks,
      fsMocks,
      mockDynamicModule,
      mockPathResolve,
    };
  });
vi.mock('path', async () => {
  const actual = await vi.importActual<typeof import('path')>('path');
  return {
    ...actual,
    resolve: (...paths: string[]) => mockPathResolve(...paths),
  };
});
vi.mock('proxy-agent', () => ({
  ProxyAgent: vi.fn().mockImplementation(() => ({})),
}));
vi.mock('glob/raw', () => ({
  globSync: vi.fn(),
}));
vi.mock('node:module', () => {
  const mockRequire: NodeJS.Require = {
    resolve: vi.fn() as unknown as NodeJS.RequireResolve,
  } as unknown as NodeJS.Require;
  return {
    createRequire: vi.fn().mockReturnValue(mockRequire),
  };
});
vi.mock('fs', () => ({
  ...fsMocks,
  promises: {
    readFile: fsMocks.readFileSync,
  },
}));
vi.mock('fs/promises', () => ({
  default: {
    readFile: fsMocks.readFileSync,
  },
  readFile: fsMocks.readFileSync,
}));
const mockGetText = vi.fn().mockResolvedValue({
  text: 'Extracted PDF text',
});
const mockDestroy = vi.fn().mockResolvedValue(undefined);
vi.mock('pdf-parse', () => ({
  __esModule: true,
  PDFParse: vi.fn().mockImplementation(function () {
    return {
      getText: mockGetText,
      destroy: mockDestroy,
    };
  }),
}));
vi.mock('../src/esm', () => ({
  getDirectory: () => '/test/dir',
  importModule: vi.fn(async (filePath: string, functionName?: string) => {
    // Check if we have a dynamic mock for this path
    const resolvedPath = actualPathResolve(filePath);
    if (dynamicModuleMocks.has(resolvedPath)) {
      const mod = dynamicModuleMocks.get(resolvedPath);
      if (functionName) {
        return mod[functionName];
      }
      return mod;
    }
    // For tests that don't set up dynamic mocks, return a simple function
    return (varName: string) => ({
      output: `Dynamic value for ${varName}`,
    });
  }),
  resolvePackageEntryPoint: vi.fn((packageName: string, _baseDir: string) => {
    // Return a mock path for the package (matches what dynamic module mocks expect)
    return `/node_modules/${packageName}/index.js`;
  }),
}));
vi.mock('../src/database', () => ({
  getDb: vi.fn(),
}));
vi.mock('../src/util/transform', () => ({
  transform: vi.fn(),
}));
vi.mock('../src/python/pythonUtils', () => ({
  runPython: vi.fn(),
}));
function toPrompt(text: string): Prompt {
  return {
    raw: text,
    label: text,
  };
}
describe('evaluatorHelpers', () => {
  /**
   * Reset shared mock state before each test to ensure test isolation.
   *
   * - dynamicModuleMocks: Clears the Map used by mockDynamicModule() to prevent
   *   module mocks from leaking between tests (e.g., renderPrompt external JS tests)
   * - mockPathResolve: Resets to default implementation since some tests override it
   *   with custom behavior (e.g., collectFileMetadata returns only the last path segment)
   * - vi.clearAllMocks(): Clears call history for all mocks to ensure clean assertions
   */
  beforeEach(() => {
    vi.clearAllMocks();
    // `clearAllMocks()` only drops call history. A test that installs a default
    // implementation — not just `mockReturnValueOnce` — would otherwise keep
    // answering for every later test in this file, masking loader regressions.
    vi.mocked(fs.readFileSync).mockReset();
    vi.mocked(runPython).mockReset();
    dynamicModuleMocks.clear();
    mockPathResolve.mockReset();
    mockPathResolve.mockImplementation((...paths: string[]) => actualPathResolve(...paths));
  });
  describe('renderPrompt', () => {
    beforeEach(() => {
      mockProcessEnv({
        PROMPTFOO_DISABLE_TEMPLATING: undefined,
      });
      mockProcessEnv({
        PROMPTFOO_DISABLE_JSON_AUTOESCAPE: undefined,
      });
    });
    it('should resolve an alias that points at a stored array in a JSON prompt', async () => {
      // A storeOutputAs register holds an array; `alias` points at it. The JSON
      // branch substitutes `{{ alias }}` once and Nunjucks does not re-render the
      // substituted value, so without pre-rendering the alias the prompt would
      // send the literal `{{ saved }}` instead of the stored reply.
      const prompt = toPrompt('{"message": "{{ alias }}"}');
      const renderedPrompt = await renderPrompt(
        prompt,
        {
          saved: markRuntimeVar(['model reply']),
          alias: '{{ saved }}',
        },
        {},
      );
      expect(JSON.parse(renderedPrompt)).toEqual({
        message: 'model reply',
      });
    });
    it('isolates register names across concurrent JSON renders', async () => {
      // A storeOutputAs register whose value is a primitive template string
      // (`saved = '{{ env.OPENAI_API_KEY }}'`) carries provenance by name, not
      // an object tag. The JSON pre-render pass must leave it literal instead of
      // evaluating `env` and leaking the secret into the prompt.
      const saved = '{{ customer }}';
      const run = () =>
        renderPrompt(toPrompt('{"message": "{{ saved }}"}'), { saved, customer: 'customer input' });
      const [registered, authored] = await Promise.all([
        withVariableSources([{ vars: { saved } }], ['saved'], run),
        withVariableSources([{ vars: { saved } }], [], run),
      ]);
      expect(JSON.parse(registered).message).toBe(saved);
      expect(JSON.parse(authored).message).toBe('customer input');
    });
    it('leaves the environment template in a primitive register literal', async () => {
      const saved = '{{ env.OPENAI_API_KEY }}';
      const rendered = await withVariableSources([{ vars: { saved } }], ['saved'], () =>
        renderPrompt(toPrompt('{"message":"{{ saved }}"}'), { saved }),
      );
      expect(JSON.parse(rendered).message).toBe(saved);
    });
    it('should load file:// references nested inside a var object', async () => {
      const prompt = toPrompt('Report: {{ reporting_period.previous.report }}');
      const vars = {
        reporting_period: {
          current: {
            period: '2023-12-31',
          },
          previous: {
            period: '2024-02-15',
            report: 'file://data/report.txt',
          },
        },
      };
      vi.spyOn(fs, 'readFileSync').mockReturnValueOnce('loaded from nested file');
      const renderedPrompt = await renderPrompt(prompt, vars, {});
      expect(fs.readFileSync).toHaveBeenCalledWith(expect.stringContaining('report.txt'), 'utf8');
      expect(renderedPrompt).toBe('Report: loaded from nested file');
    });
    it('should load file:// references nested inside a var array', async () => {
      const prompt = toPrompt('First: {{ docs[0] }}');
      const vars = {
        docs: ['file://data/a.txt', 'file://data/b.txt'],
      };
      vi.spyOn(fs, 'readFileSync')
        .mockReturnValueOnce('first document')
        .mockReturnValueOnce('second document');
      const renderedPrompt = await renderPrompt(prompt, vars, {});
      expect(fs.readFileSync).toHaveBeenCalledTimes(2);
      expect(renderedPrompt).toBe('First: first document');
    });
    it('should leave nested variables untouched when they hold no file references', async () => {
      const prompt = toPrompt('{{ reporting_period.previous.period }}');
      const reportingPeriod = {
        current: {
          period: '2023-12-31',
        },
        previous: {
          period: '2024-02-15',
        },
      };
      const vars = {
        reporting_period: reportingPeriod,
      };
      const renderedPrompt = await renderPrompt(prompt, vars, {});
      expect(renderedPrompt).toBe('2024-02-15');
      // Same object, not a structural copy: large variables are not rebuilt on
      // every render.
      expect(vars.reporting_period).toBe(reportingPeriod);
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });
    it('should not recurse forever on circular structured variables', async () => {
      const circular: Record<string, VarValue> = {
        label: 'plain value',
      };
      circular.self = circular;
      const vars = {
        circular,
      };
      const renderedPrompt = await renderPrompt(toPrompt('{{ circular.label }}'), vars, {});
      expect(renderedPrompt).toBe('plain value');
    });
    it('should terminate when a circular variable also holds a file reference', async () => {
      const circular: Record<string, VarValue> = {
        report: 'file://data/report.txt',
      };
      circular.self = circular;
      const vars = {
        circular,
      };
      vi.spyOn(fs, 'readFileSync').mockReturnValueOnce('loaded report');
      const renderedPrompt = await renderPrompt(toPrompt('{{ circular.report }}'), vars, {});
      expect(renderedPrompt).toBe('loaded report');
      expect(fs.readFileSync).toHaveBeenCalledTimes(1);
    });
    it('should leave a self-referential placeholder literal instead of expanding it', () => {
      const vars: Record<string, VarValue> = {
        a: '{{ a }}{{ a }}',
      };
      const resolved = resolveVariables(vars);

      // The cycle must not expand quadratically or run out of stack space; the
      // placeholder stays literal for the final Nunjucks render.
      expect(resolved.a).toBe('{{ a }}{{ a }}');
    });
    it('should not dereference a top-level _conversation var', async () => {
      const vars = {
        _conversation: [
          {
            role: 'assistant',
            content: 'file://data/reply.txt',
          },
        ],
      };
      const renderedPrompt = await renderPrompt(
        toPrompt('{{ _conversation[0].content }}'),
        vars,
        {},
      );
      expect(renderedPrompt).toBe('file://data/reply.txt');
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });
    it('should not dereference structured values the model produced at runtime', async () => {
      const saved = markRuntimeVar({
        result: {
          report: 'file://data/secret.txt',
        },
        summary: 'model summary',
      });
      const renderedPrompt = await renderPrompt(
        toPrompt('{{ saved.summary }} {{ saved.result.report }}'),
        {
          saved,
        },
        {},
      );
      expect(renderedPrompt).toBe('model summary file://data/secret.txt');
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });
    it('should not substitute placeholders inside a structured value the model produced', async () => {
      const saved = markRuntimeVar({
        result: '{{ secret }}',
      });
      const renderedPrompt = await renderPrompt(
        toPrompt('[{{ saved.result }}]'),
        {
          saved,
          secret: 'DO-NOT-INLINE',
        },
        {},
      );

      // The register carries model output: a placeholder in it is text the model
      // wrote, not a reference for promptfoo to expand.
      expect(renderedPrompt).toBe('[{{ secret }}]');
    });
    it('should keep an own __proto__ key when rebuilding a nested variable', async () => {
      const vars = {
        payload: JSON.parse('{"__proto__": {"marker": true}, "report": "file://data/report.txt"}'),
      };
      vi.spyOn(fs, 'readFileSync').mockReturnValueOnce('loaded report');
      await renderPrompt(toPrompt('{{ payload.report }}'), vars, {});
      const rebuilt = vars.payload as Record<string, VarValue>;
      expect(Object.prototype.hasOwnProperty.call(rebuilt, '__proto__')).toBe(true);
      expect(rebuilt.report).toBe('loaded report');
      expect(
        (
          rebuilt as {
            marker?: boolean;
          }
        ).marker,
      ).toBeUndefined();
    });
    it('should pass the full variable map to a .js source nested in a var', async () => {
      const calls: unknown[][] = [];
      mockDynamicModule('/vars/load_prompt.js', (...args: unknown[]) => {
        calls.push(args);
        const scriptVars = args[2] as Record<string, VarValue>;
        return {
          output: `prompt for ${scriptVars.role}`,
        };
      });
      const vars = {
        role: 'sales',
        context: {
          prompt: 'file:///vars/load_prompt.js',
        },
      };
      const renderedPrompt = await renderPrompt(toPrompt('{{ context.prompt }}'), vars, {});
      expect(renderedPrompt).toBe('prompt for sales');
      // The source is named by its dotted path, while the script still sees the
      // sibling variables it documents as `otherVars`.
      expect(calls[0][0]).toBe('context.prompt');
    });
    it('should expose already loaded nested siblings to a nested script', async () => {
      const seen: unknown[] = [];
      mockDynamicModule('/vars/derive.js', (...args: unknown[]) => {
        const scriptVars = args[2] as Record<string, VarValue>;
        seen.push((scriptVars.context as Record<string, VarValue>).text);
        return {
          output: 'derived',
        };
      });
      const vars = {
        context: {
          text: 'file://data/report.txt',
          derived: 'file:///vars/derive.js',
        },
      };
      vi.spyOn(fs, 'readFileSync').mockReturnValueOnce('report body');
      const renderedPrompt = await renderPrompt(toPrompt('{{ context.derived }}'), vars, {});
      expect(renderedPrompt).toBe('derived');
      // A top-level sibling is loaded before the script runs, so a nested source
      // must see the same value its flat equivalent would.
      expect(seen).toEqual(['report body']);
    });
    it('should not dereference a frozen value the model produced at runtime', async () => {
      // A custom provider or an output transform may freeze its response, and a
      // frozen object accepts no tag property.
      const saved = markRuntimeVar(
        Object.freeze({
          result: {
            report: 'file://data/secret.txt',
          },
        }),
      );
      vi.spyOn(fs, 'readFileSync').mockReturnValue('SECRET BODY');
      const renderedPrompt = await renderPrompt(
        toPrompt('{{ saved.result.report }}'),
        {
          saved,
        },
        {},
      );
      expect(renderedPrompt).toBe('file://data/secret.txt');
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });
    it('should not load a nested file reference inside a skipped variable', async () => {
      // Red team providers put the values the attacker's JSON supplied into
      // `skipRenderVars`, because those values are data. The walk has to honour
      // that, or a reply shaped like this one reads the file into the prompt.
      const vars = {
        attack: {
          message: {
            content: 'file://data/secret.txt',
          },
        },
      };
      vi.spyOn(fs, 'readFileSync').mockReturnValue('SECRET BODY');
      const renderedPrompt = await renderPrompt(
        toPrompt('{{ attack.message.content }}'),
        vars,
        {},
        undefined,
        ['attack'],
      );
      expect(renderedPrompt).toBe('file://data/secret.txt');
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });
    it('should keep settled leaves when a transform copies the variable map', async () => {
      // A `.py`/`.js` transform returns JSON, so the standings — keyed on the
      // container that holds them — are gone. Without them the second render
      // treats the payload text left in `data.attack` as a file to load.
      vi.spyOn(fs, 'readFileSync').mockReturnValue('SECRET BODY');
      const vars: Record<string, VarValue> = {
        payload: 'file://data/secret.txt',
        data: {
          attack: '{{ payload }}',
        },
      };
      const first = resolveVariables(vars, ['payload']);
      expect(first.data).toEqual({
        attack: 'file://data/secret.txt',
      });
      const copied = JSON.parse(JSON.stringify(first)) as Record<string, VarValue>;
      copySettledLeaves(first, copied);
      const rendered = await renderPrompt(toPrompt('Attack: {{ data.attack }}'), copied, {});

      // The top-level `payload` is loaded by the file walk either way; what
      // matters is that the settled leaf keeps its text instead of becoming the
      // file's contents.
      expect(rendered).toBe('Attack: file://data/secret.txt');
    });
    it('should not carry standings onto a freshly rebuilt transform template', async () => {
      // A transform may intentionally rebuild `data` for the next turn with a
      // new template. The old standing on `data.attack` must not freeze the new
      // placeholder, or the rebuilt template would stay unresolved.
      vi.spyOn(fs, 'readFileSync').mockReturnValue('SECRET BODY');
      const vars: Record<string, VarValue> = {
        payload: 'file://data/secret.txt',
        data: {
          attack: '{{ payload }}',
        },
      };
      const first = resolveVariables(vars, ['payload']);
      // Rebuilt by the transform: a fresh container holding a fresh template,
      // with the next turn's payload carried back so `{{ payload }}` still has a
      // resolvable value to check against.
      const rebuilt: Record<string, VarValue> = {
        payload: 'file://data/secret.txt',
        data: {
          attack: '{{ payload }}',
        },
      };
      copySettledLeaves(first, rebuilt);

      // The rebuilt leaf has no standing of its own, so its placeholder still
      // resolves and the file payload loads instead of being frozen as text.
      const rendered = await renderPrompt(toPrompt('Attack: {{ data.attack }}'), rebuilt, {});
      expect(rendered).toBe('Attack: SECRET BODY');
    });
    it('should walk a sparse array without throwing on holes', async () => {
      // A hole in a sparse array has no element; the walker must skip it instead
      // of destructuring `undefined` as a child tuple. Build the hole explicitly
      // (a `push(undefined)` entry is an owned element, not a hole) and exercise
      // the rendering path so the nested scanner sees the array.
      const sparse: (VarValue | undefined)[] = new Array(3);
      sparse[1] = '{{ name }}';
      delete sparse[0];
      const variables: Record<string, VarValue> = {
        name: 'John',
        sparse,
      };
      expect(0 in sparse).toBe(false);
      const rendered = await renderPrompt(toPrompt('{{ sparse[1] }}'), variables, {});
      expect(rendered).toBe('John');
    });
    it('should keep aliased conversation history opaque', async () => {
      // `transformVars` can hand the history back under a new name
      // (`history: vars._conversation`). Skipping the reserved key only protects
      // the key, so the tag has to sit on the value.
      const conversation = [
        {
          role: 'user',
          content: 'file://data/secret.txt',
        },
      ];
      const vars = {
        _conversation: markRuntimeVar(conversation),
        history: conversation,
      };
      vi.spyOn(fs, 'readFileSync').mockReturnValue('SECRET BODY');
      const renderedPrompt = await renderPrompt(
        toPrompt('History: {{ history[0].content }}'),
        vars,
        {},
      );
      expect(renderedPrompt).toBe('History: file://data/secret.txt');
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });
    it('should tag a conversation entry appended after the history was tagged', async () => {
      // The history is re-tagged on every turn, so the array itself is already
      // in the tag set. Skipping tagged containers would leave the entry the
      // model just appended untagged, and `selected: vars._conversation.at(-1)`
      // would hand it to the walkers as ordinary configuration.
      const conversation: VarValue[] = [
        {
          role: 'user',
          content: 'hello',
        },
      ];
      markRuntimeVar(conversation);
      conversation.push({
        role: 'assistant',
        content: 'file://data/secret.txt',
      });
      markRuntimeVar(conversation);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('SECRET BODY');
      const vars: Record<string, VarValue> = {
        _conversation: conversation,
        selected: conversation[1],
      };
      const renderedPrompt = await renderPrompt(
        toPrompt('Selected: {{ selected.content }}'),
        vars,
        {},
      );
      expect(renderedPrompt).toBe('Selected: file://data/secret.txt');
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });
    it('should walk a shared subtree once when copying settled standings', () => {
      // Iterative runs call this every turn, and without a transform the source
      // and destination maps hold the same objects. `[v, v]` repeats each level,
      // so sixteen of them are 65536 paths over 17 containers.
      let reads = 0;
      const leaf = Object.defineProperty({}, 'attack', {
        get: () => {
          reads++;
          return 'payload';
        },
        enumerable: true,
      });
      let nested: VarValue = leaf as VarValue;
      for (let level = 0; level < 16; level++) {
        nested = [nested, nested];
      }
      copySettledLeaves(nested, nested);
      expect(reads).toBe(0);
    });
    it('should not loop on a self-referencing pair when copying settled standings', () => {
      const source: Record<string, VarValue> = {
        attack: 'payload',
      };
      source.self = source;
      const target: Record<string, VarValue> = {
        attack: 'payload',
      };
      target.self = target;
      expect(() => copySettledLeaves(source, target)).not.toThrow();
    });
    it('should not expand the standings of shared aliases', () => {
      // A memo hit means nothing descends into that subtree again this pass, so
      // listing its settled leaves under every alias path is dead weight — and
      // `[v, v]` doubles them per level. Twenty-one wrappers are 2M paths over
      // 22 containers, which took seconds and now takes milliseconds.
      //
      // The bound is deterministic: count how often the shared leaf itself is
      // visited instead of measuring wall-clock, which a loaded CI worker's
      // scheduling pause or GC can inflate past 250ms. Without memoization the
      // leaf is reached 2^21 times; with it the cached subtree is not re-walked.
      let reads = 0;
      const leaf = Object.defineProperty({}, 'text', {
        get: () => {
          reads++;
          return '{{ payload }}';
        },
        enumerable: true,
      });
      let nested: VarValue = leaf as VarValue;
      for (let level = 0; level < 21; level++) {
        nested = [nested, nested];
      }
      const vars: Record<string, VarValue> = {
        payload: 'file://data/secret.txt',
        data: nested,
      };
      const resolved = resolveVariables(vars, ['payload'], new Set());
      let node: VarValue = resolved.data;
      for (let level = 0; level < 21; level++) {
        node = (node as VarValue[])[0];
      }
      expect((node as Record<string, VarValue>).text).toBe('file://data/secret.txt');
      // One visit during resolution, one for the final assertion read.
      expect(reads).toBeLessThanOrEqual(2);
    });
    it('should resolve every placeholder in one nested leaf', async () => {
      // The pass limit bounds reference chains, not how many placeholders one
      // string holds; an object-valued variable is not rendered by Nunjucks
      // afterwards, so an unreplaced reference reaches the model literally.
      const vars: Record<string, VarValue> = {
        name: 'Ada',
        data: {
          report: Array(6).fill('{{ name }}').join(' '),
        },
      };
      const rendered = await renderPrompt(toPrompt('{{ data.report }}'), vars, {});
      expect(rendered).toBe('Ada Ada Ada Ada Ada Ada');
    });
    it('should run a shared variable source once per position', async () => {
      // A `.js`/`.py` source is called with its own variable path, so a
      // container shared by two variables cannot reuse the first output.
      vi.mocked(runPython).mockImplementation(async (_file, _fn, args) => ({
        output: (args as string[])[0],
      }));
      const shared: VarValue = {
        generated: 'file://derive.py',
      };
      const vars: Record<string, VarValue> = {
        a: shared,
        b: shared,
      };
      const rendered = await renderPrompt(
        toPrompt('A: {{ a.generated }} B: {{ b.generated }}'),
        vars,
        {},
      );
      expect(rendered).toBe('A: a.generated B: b.generated');
    });
    it('should load a shared file subtree once per render', async () => {
      // `[v, v]` is two paths per level but one container per level, so twelve
      // wrappers hold 4096 paths over 13 containers and used to read the file
      // 4096 times — even for a prompt that never mentions the variable. The two
      // reads that remain are the innermost pair, where the leaf itself sits at
      // two positions.
      let nested: VarValue = 'file://data/secret.txt';
      for (let level = 0; level < 12; level++) {
        nested = [nested, nested];
      }
      vi.spyOn(fs, 'readFileSync').mockReturnValue('SECRET BODY');
      await renderPrompt(
        toPrompt('Static prompt'),
        {
          clips: nested,
        },
        {},
      );
      expect(fs.readFileSync).toHaveBeenCalledTimes(2);
    });
    it('should keep a register opaque after a transform copies the variable map', async () => {
      // A `.py`/`.js` transform returns JSON, so the per-turn variables are a deep
      // copy and object identity — the only thing the tag can key on — is gone.
      const vars = {
        saved: markRuntimeVar({
          result: 'file://data/secret.txt',
        }),
      };
      const copied = JSON.parse(JSON.stringify(vars)) as Record<string, VarValue>;
      carryRuntimeVars(runtimeVarKeys(vars), copied);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('SECRET BODY');
      const renderedPrompt = await renderPrompt(toPrompt('{{ saved.result }}'), copied, {});
      expect(renderedPrompt).toBe('file://data/secret.txt');
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });
    it('should keep a child of a register opaque when it becomes its own variable', async () => {
      // `transformVars` can select a subtree out of the register and return it as
      // a separate key, so the tag has to cover the descendants as well.
      const saved = markRuntimeVar({
        result: {
          report: 'file://data/secret.txt',
        },
      });
      const vars = {
        saved,
        selected: (saved as Record<string, VarValue>).result,
      };
      vi.spyOn(fs, 'readFileSync').mockReturnValue('SECRET BODY');
      const renderedPrompt = await renderPrompt(toPrompt('{{ selected.report }}'), vars, {});
      expect(renderedPrompt).toBe('file://data/secret.txt');
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });
    it('should leave a tagged array alone next to a file reference', async () => {
      // `scanNestedReferences()` reports nothing for a tagged array, so the walk
      // only runs because of the sibling. The array branch has to honour the tag
      // on its own, exactly like the object branch.
      const vars = {
        bundle: {
          saved: markRuntimeVar(['file://data/secret.txt']),
          report: 'file://data/report.txt',
        },
      };
      vi.spyOn(fs, 'readFileSync').mockReturnValue('report body');
      const renderedPrompt = await renderPrompt(toPrompt('{{ bundle.report }}'), vars, {});
      expect(renderedPrompt).toBe('report body');
      expect(fs.readFileSync).toHaveBeenCalledTimes(1);
      expect((vars.bundle as Record<string, VarValue>).saved).toEqual(['file://data/secret.txt']);
    });
    it('should expose later siblings to a nested script', async () => {
      const seen: unknown[] = [];
      mockDynamicModule('/vars/derive.js', (...args: unknown[]) => {
        const scriptVars = args[2] as Record<string, VarValue>;
        seen.push((scriptVars.context as Record<string, VarValue>).role);
        return {
          output: 'derived',
        };
      });
      const vars = {
        context: {
          derived: 'file:///vars/derive.js',
          role: 'sales',
        },
      };
      const renderedPrompt = await renderPrompt(toPrompt('{{ context.derived }}'), vars, {});
      expect(renderedPrompt).toBe('derived');
      // `role` is not visited yet and needs no loading, so it must still be there
      // when the script runs.
      expect(seen).toEqual(['sales']);
    });
    it('should not load a skipped payload as a file on a later render', async () => {
      // The iterative red team strategy renders the same variables once per turn.
      const vars = {
        payload: 'file://data/secret.txt',
        data: {
          attack: '{{ payload }}',
        },
      };
      vi.spyOn(fs, 'readFileSync').mockReturnValue('SECRET BODY');
      const first = await renderPrompt(toPrompt('{{ data.attack }}'), vars, {}, undefined, [
        'payload',
      ]);
      const second = await renderPrompt(toPrompt('{{ data.attack }}'), vars, {}, undefined, [
        'payload',
      ]);
      expect(first).toBe('file://data/secret.txt');
      expect(second).toBe('file://data/secret.txt');
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });
    it('should keep a settled payload when a sibling placeholder is substituted', async () => {
      // Two placeholders remain in `text`, so the container is rebuilt again on
      // a later pass. The rebuild must carry the settled `attack` leaf with it.
      const vars = {
        payload: 'file://data/secret.txt',
        first: 'one',
        second: 'two',
        data: {
          attack: '{{ payload }}',
          text: '{{ first }} {{ second }}',
        },
      };
      vi.spyOn(fs, 'readFileSync').mockReturnValue('SECRET BODY');
      const first = await renderPrompt(
        toPrompt('{{ data.attack }} {{ data.text }}'),
        vars,
        {},
        undefined,
        ['payload'],
      );
      const second = await renderPrompt(
        toPrompt('{{ data.attack }} {{ data.text }}'),
        vars,
        {},
        undefined,
        ['payload'],
      );
      expect(first).toBe('file://data/secret.txt one two');
      expect(second).toBe('file://data/secret.txt one two');
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });
    it('should honour the standings of a container reused under a new parent', async () => {
      const payload = 'file://data/secret.txt';
      const vars = {
        payload,
        data: {
          attack: '{{ payload }}',
        },
      };
      vi.spyOn(fs, 'readFileSync').mockReturnValue('SECRET BODY');
      await renderPrompt(toPrompt('{{ data.attack }}'), vars, {}, undefined, ['payload']);

      // `transformVars` can put the same object under another parent. The
      // settled leaf belongs to the container, so it has to travel with it.
      const reparented = {
        payload,
        bundle: {
          data: vars.data,
        },
      };
      const renderedPrompt = await renderPrompt(
        toPrompt('{{ bundle.data.attack }}'),
        reparented,
        {},
        undefined,
        ['payload'],
      );
      expect(renderedPrompt).toBe('file://data/secret.txt');
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });
    it('keeps reused-container standings through a second resolveVariables pass', () => {
      const payload = 'file://data/secret.txt';
      const vars: Record<string, VarValue> = {
        payload,
        data: {
          attack: '{{ payload }}',
        },
      };
      const first = resolveVariables(vars, ['payload']);
      // The settled `data` container is reused under a new parent; its standings
      // must follow it so the second pass does not treat the skipped leaf as a
      // resolvable placeholder.
      const reparented = {
        payload,
        bundle: {
          data: first.data,
        },
      };
      const second = resolveVariables(reparented, ['payload']);
      expect((second.bundle as Record<string, VarValue>).data).toEqual({
        attack: 'file://data/secret.txt',
      });
    });
    it('should not coerce a plain wrapper holding a tagged register to text', () => {
      // A transform wraps a tagged array in a plain parent: `saved` is tagged,
      // `wrapper = [saved]`, and `data.text = '{{ wrapper }}'`. Coercing the
      // wrapper to a string would copy the model-written `{{ secret }}` into
      // `data.text`, which a later pass expands. Descendant opacity must block
      // the coercion even though the wrapper itself is untagged.
      const saved = markRuntimeVar(['{{ secret }}']);
      const wrapper = [saved];
      const vars = {
        saved,
        wrapper,
        data: {
          text: '{{ wrapper }}',
        },
      };
      const resolved = resolveVariables(vars);
      expect((resolved.data as Record<string, VarValue>).text).toBe('{{ wrapper }}');
    });
    it('should keep shared [v, v] wrappers opaque without flattening settled metadata', () => {
      // A shared subtree wrapped sixteen levels in `[v, v]` must not duplicate
      // descendant standings into every ancestor (which exploded to 2^16 root
      // entries). The tagged leaf stays opaque and the pass completes.
      const saved = markRuntimeVar(['{{ secret }}']);
      let node: VarValue = {
        text: '{{ saved }}',
      };
      for (let i = 0; i < 16; i++) {
        node = [node, node];
      }
      const resolved = resolveVariables({
        saved,
        root: node,
      });
      const serialized = JSON.stringify(resolved.root);
      expect(serialized).not.toContain('secret');
    });
    it('should not load or rebuild conversation history nested in a variable', async () => {
      const prompt = toPrompt('{{ history.summary }}');
      const conversation = [
        {
          role: 'assistant',
          content: 'file://data/ignored.txt',
        },
      ];
      const vars = {
        history: {
          _conversation: conversation,
          summary: 'file://data/report.txt',
        },
      };
      vi.spyOn(fs, 'readFileSync').mockReturnValueOnce('loaded summary');
      const renderedPrompt = await renderPrompt(prompt, vars, {});
      expect(renderedPrompt).toBe('loaded summary');
      expect((vars.history as Record<string, VarValue>)._conversation).toBe(conversation);
      // Only the summary is read; the conversation entry is left alone.
      expect(fs.readFileSync).toHaveBeenCalledTimes(1);
    });
  });
  describe('resolveVariables', () => {
    it('should resolve placeholders nested inside object and array values', () => {
      const variables = {
        file_content: 'REPORT-BODY',
        reporting_period: {
          previous: {
            report: '{{ file_content }}',
          },
          tags: ['quarterly', '{{file_content}}'],
        },
      };
      expect(resolveVariables(variables)).toEqual({
        file_content: 'REPORT-BODY',
        reporting_period: {
          previous: {
            report: 'REPORT-BODY',
          },
          tags: ['quarterly', 'REPORT-BODY'],
        },
      });
    });
    it('should follow reference chains across nesting levels', () => {
      const variables = {
        period: '2024-02-15',
        reporting_period: {
          previous: {
            period: '{{ outer }}',
          },
        },
        outer: '{{ period }}',
      };
      expect(resolveVariables(variables)).toEqual({
        period: '2024-02-15',
        reporting_period: {
          previous: {
            period: '2024-02-15',
          },
        },
        outer: '2024-02-15',
      });
    });
    it('should leave nested placeholders that reference unknown variables untouched', () => {
      const variables = {
        reporting_period: {
          previous: {
            report: '{{ missing }}',
          },
        },
      };
      expect(resolveVariables(variables)).toEqual({
        reporting_period: {
          previous: {
            report: '{{ missing }}',
          },
        },
      });
    });
    it('should not render conversation history nested in a variable', () => {
      const variables = {
        name: 'John',
        history: {
          _conversation: [
            {
              role: 'assistant',
              content: 'say {{ name }}',
            },
          ],
          summary: '{{ name }}',
        },
      };
      expect(resolveVariables(variables)).toEqual({
        name: 'John',
        history: {
          _conversation: [
            {
              role: 'assistant',
              content: 'say {{ name }}',
            },
          ],
          summary: 'John',
        },
      });
    });
    it('should not render a top-level _conversation var', () => {
      const variables = {
        country: 'France',
        _conversation: [
          {
            input: 'What is the capital of {{country}}?',
            output: 'Paris',
          },
        ],
      };
      expect(resolveVariables(variables)).toEqual({
        country: 'France',
        _conversation: [
          {
            input: 'What is the capital of {{country}}?',
            output: 'Paris',
          },
        ],
      });
    });
    it('should resolve a value shared by several positions, not just the first', () => {
      const shared = {
        report: '{{ body }}',
      };
      const variables = {
        body: 'REPORT-BODY',
        reports: Array(6).fill(shared),
      };
      const result = resolveVariables(variables);
      expect(result.reports).toEqual(
        Array(6).fill({
          report: 'REPORT-BODY',
        }),
      );
    });
    it('should keep a skipped payload opaque when it holds a known placeholder', () => {
      const variables = {
        secret: 'DO-NOT-INLINE',
        payload: '{{ secret }}',
        data: {
          attack: '{{ payload }}',
        },
      };
      const result = resolveVariables(variables, ['payload']);

      // The leaf now holds the payload verbatim. `secret` is a real variable, but
      // expanding it would reach inside the injected text and defeat the skip.
      expect(result.data).toEqual({
        attack: '{{ secret }}',
      });
      expect(result.payload).toBe('{{ secret }}');
    });
    it('should leave a register the model produced untouched', () => {
      const saved = markRuntimeVar({
        result: '{{ secret }}',
      });
      const variables = {
        secret: 'DO-NOT-INLINE',
        saved,
      };
      const result = resolveVariables(variables);

      // Same object, tag included: a register is data, not a template.
      expect(result.saved).toBe(saved);
      expect((result.saved as Record<string, VarValue>).result).toBe('{{ secret }}');
    });
    it('should keep resolving siblings of a leaf that references a skipped var', () => {
      const variables = {
        payload: '{{ secret }}',
        first: 'one',
        second: 'two',
        data: {
          attack: '{{ payload }}',
          text: '{{ first }} {{ second }}',
        },
      };
      const result = resolveVariables(variables, ['payload']);

      // The injected leaf keeps the literal payload text; its sibling is still
      // resolved instead of the whole container being frozen.
      expect(result.data).toEqual({
        attack: '{{ secret }}',
        text: 'one two',
      });
    });
    it('should leave a frozen register untouched', () => {
      const saved = markRuntimeVar(
        Object.freeze({
          result: '{{ secret }}',
        }),
      );
      const result = resolveVariables({
        secret: 'DO-NOT-INLINE',
        saved,
      });
      expect(result.saved).toBe(saved);
      expect((result.saved as Record<string, VarValue>).result).toBe('{{ secret }}');
    });
    it('should not stringify a container that carries a skipped payload', () => {
      const variables = {
        secret: 'DO-NOT-INLINE',
        payload: '{{ secret }}',
        data: ['{{ payload }}'],
        alias: '{{ data }}',
      };
      const result = resolveVariables(variables, ['payload']);

      // `String(['{{ payload }}'])` would copy the payload out of the array and
      // past the skip boundary.
      expect(result.alias).toBe('{{ data }}');
      expect(result.data).toEqual(['{{ secret }}']);
    });
    it('should not resolve placeholders inside a subtree selected from a register', () => {
      // `transformVars` can hand back one child of a register as its own variable,
      // e.g. `selected: vars.saved.result`. Both strings in it are model output.
      const saved = markRuntimeVar({
        result: {
          report: 'file://data/secret.txt',
          text: '{{ secret }}',
        },
      });
      const variables = {
        secret: 'DO-NOT-INLINE',
        saved,
        selected: (saved as Record<string, VarValue>).result,
      };
      const result = resolveVariables(variables);
      expect(result.selected).toEqual({
        report: 'file://data/secret.txt',
        text: '{{ secret }}',
      });
    });
    it('should not stringify a referenced runtime register', () => {
      const saved = markRuntimeVar(['{{ secret }}']);
      const variables = {
        secret: 'DO-NOT-INLINE',
        saved,
        data: {
          attack: '{{ saved }}',
        },
      };
      const once = resolveVariables(variables);
      const twice = resolveVariables(variables);

      // `String(['{{ secret }}'])` is `{{ secret }}`, which the next pass would
      // expand: the register would become a template for a later test.
      expect((once.data as Record<string, VarValue>).attack).toBe('{{ saved }}');
      expect((twice.data as Record<string, VarValue>).attack).toBe('{{ saved }}');
    });
    it('should not mistake a dotted key for the path it spells', () => {
      const variables = {
        secret: 'DO-NOT-INLINE',
        name: 'Bob',
        payload: '{{ secret }}',
        data: {
          section: {
            text: '{{ payload }}',
          },
          'section.text': '{{ name }}',
        },
      };
      const result = resolveVariables(variables, ['payload']);

      // The nested leaf is settled; the sibling whose key merely spells the same
      // path is not.
      expect(result.data).toEqual({
        section: {
          text: '{{ secret }}',
        },
        'section.text': 'Bob',
      });
    });
    it('should resolve a shared subtree once per pass', () => {
      // `[v, v]` wrapped twenty times holds 21 objects but a million paths, so
      // re-walking per path doubles the work at every level. Compact vars like
      // this are cheap to generate and were enough to stall an eval.
      let reads = 0;
      const leaf: Record<string, VarValue> = {};
      Object.defineProperty(leaf, 'text', {
        enumerable: true,
        get: () => {
          reads++;
          return 'plain';
        },
      });
      let nested: VarValue = leaf;
      for (let level = 0; level < 20; level++) {
        nested = [nested, nested];
      }
      const variables = {
        nested,
      };
      const result = resolveVariables(variables);

      // One read for the whole shared subtree with the memo, 2^20 without it.
      expect(reads).toBe(1);
      // Nothing to substitute, so the value keeps its identity.
      expect(result.nested).toBe(nested);
    });
    it('should not recurse forever on self-referencing variables', () => {
      const cyclic: Record<string, VarValue> = {
        label: '{{ name }}',
      };
      cyclic.self = cyclic;
      const variables = {
        name: 'John',
        cyclic,
      };
      const result = resolveVariables(variables);
      expect(result.cyclic).toMatchObject({
        label: 'John',
      });
    });
  });
  describe('Image Data URL Generation', () => {
    beforeEach(() => {
      // Override mockPathResolve to return only the last path segment for these tests
      mockPathResolve.mockImplementation((...paths: string[]) => {
        return paths[paths.length - 1];
      });

      // Mock fs.readFileSync to return predictable base64 data for different image types
      vi.mocked(fs.readFileSync).mockImplementation((filePath: fs.PathOrFileDescriptor) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.jpg') || pathStr.includes('.jpeg')) {
          // JPEG magic number: /9j/
          return Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAA', 'base64');
        } else if (pathStr.includes('.png')) {
          // PNG magic number: iVBORw0KGgo
          return Buffer.from('iVBORw0KGgoAAAANSUhEUgAA', 'base64');
        } else if (pathStr.includes('.gif')) {
          // GIF magic number: R0lGODlh
          return Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEA', 'base64');
        } else if (pathStr.includes('.webp')) {
          // WebP magic number: UklGR
          return Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAv', 'base64');
        } else if (pathStr.includes('.bmp')) {
          // BMP magic number: Qk0
          return Buffer.from('Qk02AAAAAAAAADYAAAAoAAAAAQ', 'base64');
        } else if (pathStr.includes('.svg')) {
          return Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
        } else {
          return Buffer.from('test-file-content');
        }
      });
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });
    it('should publish MIME provenance of a nested M4A load onto the caller vars', async () => {
      // The nested loader gets a throwaway holder, so its MIME map landed there
      // and an alias to the loaded bytes could not be typed later.
      vi.spyOn(fs, 'readFileSync').mockReturnValue(Buffer.from('test-audio-content'));
      const googleProvider = {
        ...createMockProvider({
          id: 'google:gemini-2.5-pro',
        }),
        getAudioInputFormat: () => 'google' as const,
      };
      const vars: Record<string, VarValue> = {
        nested: {
          clip: 'file://test-audio.m4a',
        },
      };
      await renderPrompt(toPrompt('{{ nested.clip }}'), vars, undefined, googleProvider);
      const base64 = Buffer.from('test-audio-content').toString('base64');
      expect(getLoadedFileMimeType(vars, base64)).toBe('audio/mp4');
    });
  });
});
