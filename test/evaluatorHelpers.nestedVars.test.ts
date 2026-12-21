import * as fs from 'fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  carryRuntimeVars,
  markRuntimeVar,
  renderPrompt,
  runtimeVarKeys,
} from '../src/evaluatorHelpers';
import { runPython } from '../src/python/pythonUtils';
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
});
