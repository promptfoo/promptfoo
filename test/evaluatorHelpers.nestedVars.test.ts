import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  carryRuntimeVars,
  markRuntimeVar,
  renderPrompt,
  runtimeVarKeys,
  snapshotRuntimeVars,
  withVariableSources,
} from '../src/evaluatorHelpers';
import { runPython } from '../src/python/pythonUtils';
import { mockProcessEnv } from './util/utils';

import type { Prompt, VarValue } from '../src/types/index';

const { readFile, scripts } = vi.hoisted(() => ({
  readFile: vi.fn(),
  scripts: new Map<string, unknown>(),
}));

vi.mock('fs/promises', () => ({ default: { readFile }, readFile }));
vi.mock('../src/esm', () => ({
  getDirectory: () => '/test/dir',
  importModule: async (file: string) => scripts.get(file),
}));
vi.mock('../src/python/pythonUtils', () => ({ runPython: vi.fn() }));

function mockDynamicModule(file: string, source: unknown) {
  scripts.set(path.resolve(file), source);
}

function toPrompt(text: string): Prompt {
  return {
    raw: text,
    label: text,
  };
}
describe('evaluatorHelpers', () => {
  beforeEach(() => {
    readFile.mockReset();
    vi.mocked(runPython).mockReset();
    scripts.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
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
    it('protects a nested runtime value copied by a direct prompt function', async () => {
      const vars = {
        wrapper: { child: markRuntimeVar({ text: '{{ secret }}' }), file: 'file://ok.txt' },
        secret: 'private',
        nested: { text: '' },
        note: '',
      };
      readFile.mockResolvedValue('loaded');
      const prompt: Prompt = {
        ...toPrompt('direct'),
        function: async () => {
          vars.nested.text = vars.wrapper.child.text;
          vars.note = vars.wrapper.child.text;
          return '{{ nested.text }} | {{ note }} | {{ wrapper.file }}';
        },
      };
      expect(await renderPrompt(prompt, vars)).toBe('{{ secret }} | {{ secret }} | loaded');
    });

    it('restores a replaced runtime child on every turn, even with a reused parent', async () => {
      const file = 'file://private.txt';
      const vars = { data: { inner: markRuntimeVar({ file }), sibling: 'file://ok.txt' } };
      const restore = snapshotRuntimeVars(vars);
      readFile.mockResolvedValue('loaded');
      const prompt = toPrompt('{{ data.inner.file }} | {{ data.sibling }}');
      for (let turn = 0; turn < 2; turn++) {
        vars.data.inner = { ...vars.data.inner };
        const copy = structuredClone(vars);
        restore(copy);
        for (const row of [vars, copy]) {
          expect(await renderPrompt(prompt, { ...row })).toBe(file + ' | loaded');
        }
      }
      expect(readFile).toHaveBeenCalledTimes(4);
    });

    it.each(['input', 'copy'])(
      'keeps model references literal when a transform reorders the %s',
      async (order) => {
        const data = [
          markRuntimeVar({ path: 'file://private.txt', script: 'file:///vars/private.js' }),
          {},
        ];
        const vars = { data, configured: 'file://ok.txt' };
        const restore = snapshotRuntimeVars(vars);
        const run = vi.fn(() => ({ output: 'executed' }));
        mockDynamicModule('/vars/private.js', run);
        readFile.mockResolvedValue('loaded');
        if (order === 'input') {
          data.reverse();
        }
        const copy = structuredClone(vars);
        if (order === 'copy') {
          copy.data.reverse();
        }
        restore(copy);
        const prompt = toPrompt('{{ data[1].path }} | {{ data[1].script }} | {{ configured }}');
        expect(await renderPrompt(prompt, copy)).toBe(
          'file://private.txt | file:///vars/private.js | loaded',
        );
        expect(run).not.toHaveBeenCalled();
        expect(readFile).toHaveBeenCalledTimes(1);
      },
    );

    it('retains a configured sibling when the input array moves before cloning', async () => {
      const file = 'file://private.txt';
      const vars = { data: [markRuntimeVar({ file }), { file: 'file://ok.txt' }] };
      const restore = snapshotRuntimeVars(vars);
      vars.data.reverse();
      const copy = structuredClone(vars);
      restore(copy);
      readFile.mockResolvedValue('loaded');
      const prompt = toPrompt('{{ data[0].file }} | {{ data[1].file }}');
      expect(await renderPrompt(prompt, copy)).toBe('loaded | ' + file);
      expect(readFile).toHaveBeenCalledTimes(1);
    });

    it('does not project remote columns through a script result', async () => {
      const vars = { query: '{{expected}}', expected: 'answer', local: 'file:///vars/copy.js' };
      mockDynamicModule('/vars/copy.js', () => ({ output: vars.query }));
      const metadata = { __promptfoo: { remote: true, literalVars: ['query', 'expected'] } };
      const prompt: Prompt = {
        ...toPrompt('copied'),
        function: async ({ vars: input }) => String(input.local),
      };
      await withVariableSources({ vars, metadata }, [], async () => {
        expect(await renderPrompt(prompt, vars)).toBe('{{expected}}');
        expect(await renderPrompt(prompt, vars)).toBe('{{expected}}');
      });
    });

    it('renders templates from configured variable scripts without opaque inputs', async () => {
      const vars = {
        sessionId: 'ordinary',
        greeting: 'file:///vars/greet.js',
        reply: 'file:///vars/reply.py',
        person: { name: 'Ada' },
      };
      mockDynamicModule('/vars/greet.js', () => ({ output: 'Hello {{ person.name }}' }));
      vi.mocked(runPython).mockResolvedValue({ output: 'Bye {{ person.name }}' });
      await withVariableSources({ vars }, [], async () => {
        const prompt = toPrompt('{{ greeting }} | {{ reply }}');
        expect(await renderPrompt(prompt, vars)).toBe('Hello Ada | Bye Ada');
        expect(await renderPrompt(prompt, vars)).toBe('Hello Ada | Bye Ada');
      });
    });

    it('renders templates written by a trusted script without authorizing file reads', async () => {
      const vars = {
        setup: 'file:///vars/write.js',
        person: { name: 'Ada' },
        note: 'plain',
      };
      mockDynamicModule('/vars/write.js', (_key: string, _prompt: string, other: typeof vars) => {
        Object.assign(other, {
          note: 'Hello {{ person.name }}',
          added: '{{ person.name }}',
          path: 'file://private.txt',
        });
        return { output: 'ok' };
      });
      const prompt = toPrompt('{{ note }} | {{ added }} | {{ path }}');
      await withVariableSources({ vars }, [], async () => {
        expect(await renderPrompt(prompt, vars)).toBe('Hello Ada | Ada | file://private.txt');
        expect(await renderPrompt(prompt, vars)).toBe('Hello Ada | Ada | file://private.txt');
      });
      expect(readFile).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'renders templates written inside arrays without authorizing files (unused session %s)',
      async (session) => {
        const vars = {
          setup: 'file:///vars/write.js',
          ...(session && { sessionId: 'id' }),
          name: 'Ada',
          message: '{{ values }}',
          updated: ['plain'],
          second: '{{ updated }}',
        };
        mockDynamicModule('/vars/write.js', (_key: string, _prompt: string, other: typeof vars) => {
          other.updated[0] = '{{ name }}';
          Object.assign(other, { values: ['{{ name }}'], paths: ['file://private.txt'] });
          return { output: 'ok' };
        });
        const prompt = toPrompt('{{ message }} | {{ second }} | {{ paths[0] }}');
        const metadata = session ? { __promptfoo: { literalVars: ['sessionId'] } } : undefined;
        await withVariableSources({ vars, metadata }, [], async () => {
          expect(await renderPrompt(prompt, vars)).toBe('Ada | Ada | file://private.txt');
          expect(await renderPrompt(prompt, vars)).toBe('Ada | Ada | file://private.txt');
        });
        expect(readFile).not.toHaveBeenCalled();
      },
    );

    it.each(['clone', 'script'])(
      'keeps data used by a prompt function literal after a %s',
      async (kind) => {
        const vars = {
          doc: { parts: ['{', '{ secret }}'] },
          secret: 'private',
          greeting: kind === 'script' ? 'file:///vars/copy.js' : '',
        };
        mockDynamicModule('/vars/copy.js', () => ({ output: vars.doc.parts.join('') }));
        const test = {
          vars,
          metadata: { __promptfoo: { literalVars: ['doc'], importedVars: ['doc'] } },
        };
        const prompt: Prompt = {
          ...toPrompt('greet'),
          function: async ({ vars: input }) =>
            kind === 'script'
              ? String(input.greeting)
              : (structuredClone(input).doc as typeof vars.doc).parts.join(''),
        };
        await withVariableSources(test, [], async () => {
          expect(await renderPrompt(prompt, vars)).toBe('{{ secret }}');
          expect(await renderPrompt(prompt, vars)).toBe('{{ secret }}');
        });
      },
    );

    it.each(['direct', 'child', 'nested'])(
      'observes a prompt reading imported data through a %s alias',
      async (kind) => {
        const part = { text: '{{ secret }}' };
        const doc = { part };
        const alias = kind === 'direct' ? doc : kind === 'child' ? part : { part };
        const vars = { doc, alias, secret: 'private' };
        const metadata = { __promptfoo: { literalVars: ['doc'], importedVars: ['doc'] } };
        const prompt: Prompt = {
          ...toPrompt('greet'),
          function: async ({ vars: input }) => {
            const value = input.alias as typeof alias;
            return 'part' in value ? value.part.text : value.text;
          },
        };
        await withVariableSources({ vars, metadata }, [], async () => {
          expect(await renderPrompt(prompt, vars)).toBe('{{ secret }}');
        });
      },
    );

    it('checks imported data when serializing a structured prompt result', async () => {
      const vars = { doc: { text: '{{ secret }}' }, secret: 'private' };
      const metadata = { __promptfoo: { literalVars: ['doc'], importedVars: ['doc'] } };
      const prompt: Prompt = {
        ...toPrompt('greet'),
        function: async ({ vars: input }) => ({ prompt: [input] }),
      };
      const rendered = await withVariableSources({ vars, metadata }, [], () =>
        renderPrompt(prompt, vars),
      );
      expect(JSON.parse(rendered)[0].doc.text).toBe('{{ secret }}');
    });

    it('keeps scripts reading a later conversation literal', async () => {
      const vars = {
        greeting: 'file:///vars/greet.js',
        _conversation: markRuntimeVar([{ output: '{{ secret }}' }]),
        secret: 'hidden',
      };
      mockDynamicModule('/vars/greet.js', () => vars._conversation[0]);
      const prompt = toPrompt('{{ greeting }}');
      const result = await withVariableSources({ vars }, [], () => renderPrompt(prompt, vars));
      expect(result).toBe('{{ secret }}');
    });

    it('keeps model templates copied by a variable script literal', async () => {
      const vars = {
        setup: 'file:///vars/copy.js',
        saved: '{{ secret }}',
        note: 'plain',
        secret: 'hidden',
      };
      mockDynamicModule('/vars/copy.js', (_key: string, _prompt: string, other: typeof vars) => {
        other.note = other.saved;
        return { output: other.saved };
      });
      await withVariableSources({ vars }, ['saved'], async () => {
        const prompt = toPrompt('{{ note }} | {{ setup }}');
        expect(await renderPrompt(prompt, vars)).toBe('{{ secret }} | {{ secret }}');
        expect(await renderPrompt(prompt, vars)).toBe('{{ secret }} | {{ secret }}');
      });
    });
    it('rechecks sources after an earlier script copies stored data into a nested variable', async () => {
      const vars = {
        setup: 'file:///vars/setup.js',
        context: { data: {} },
        saved: markRuntimeVar({
          text: 'file://unexpected.txt',
          derived: 'file:///vars/model.js',
          python: 'file://model.py',
        }),
      };
      const unexpected = vi.fn(() => ({ output: 'executed' }));
      mockDynamicModule('/vars/model.js', unexpected);
      mockDynamicModule('/vars/setup.js', (_key: string, _prompt: string, other: typeof vars) => {
        Object.assign(other.context.data, other.saved);
        return { output: 'ok' };
      });
      vi.mocked(runPython).mockResolvedValue({ output: 'executed' });
      readFile.mockResolvedValue('loaded');
      const prompt = toPrompt(
        '{{ context.data.text }} {{ context.data.derived }} {{ context.data.python }}',
      );
      const output = await renderPrompt(prompt, vars);
      expect(output).toBe('file://unexpected.txt file:///vars/model.js file://model.py');
      expect(readFile).not.toHaveBeenCalled();
      expect(unexpected).not.toHaveBeenCalled();
      expect(runPython).not.toHaveBeenCalled();
    });

    it('keeps an alias of a skipped object opaque', async () => {
      const payload = { text: 'file://data/private.txt' };
      const vars = { other: payload, payload };
      readFile.mockResolvedValue('unexpected');
      const output = await renderPrompt(toPrompt('{{ other.text }}'), vars, {}, undefined, [
        'payload',
      ]);
      expect(output).toBe(payload.text);
      expect(readFile).not.toHaveBeenCalled();
    });

    it('does not evaluate a tag assembled with stored output returned by a script', async () => {
      const vars = {
        left: '{{',
        derived: 'file:///vars/copy.js',
        alias: '{{ left }}{{ derived }}',
        secret: 'hidden',
        saved: 'secret}}',
      };
      mockDynamicModule('/vars/copy.js', () => ({ output: vars.saved }));
      const rendered = await withVariableSources({ vars }, ['saved'], () =>
        renderPrompt(toPrompt('{{ alias }}'), vars),
      );
      expect(rendered).toBe('{{secret}}');
    });

    it('finishes rendering a filtered expression beside an alias on later turns', async () => {
      const vars = { greeting: '{{name}} / {{tail | upper}}', name: 'Ada', tail: 'end' };
      const prompt = toPrompt('{{ greeting }}');
      await withVariableSources({ vars }, [], async () => {
        expect(await renderPrompt(prompt, vars)).toBe('Ada / END');
        expect(await renderPrompt(prompt, { ...vars })).toBe('Ada / END');
      });
    });

    it('renders trusted file templates on later turns without loading paths produced by substitution', async () => {
      const vars = {
        greeting: 'file://greet.txt',
        name: 'Lee',
        person: { title: 'Dr' },
        path: '{{ saved }}',
        saved: 'file://model.txt',
      };
      const prompt = toPrompt('{{ greeting }} | {{ path }}');
      readFile.mockResolvedValue('Hello {{ name }} {{ person.title }}');
      await withVariableSources({ vars }, ['saved'], async () => {
        expect(await renderPrompt(prompt, vars)).toBe('Hello Lee Dr | file://model.txt');
        expect(await renderPrompt(prompt, { ...vars })).toBe('Hello Lee Dr | file://model.txt');
      });
      expect(readFile).toHaveBeenCalledTimes(1);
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
      readFile.mockResolvedValueOnce('loaded from nested file');
      const renderedPrompt = await renderPrompt(prompt, vars, {});
      expect(readFile).toHaveBeenCalledWith(expect.stringContaining('report.txt'), 'utf8');
      expect(renderedPrompt).toBe('Report: loaded from nested file');
    });
    it('should load file:// references nested inside a var array', async () => {
      const prompt = toPrompt('First: {{ docs[0] }}');
      const vars = {
        docs: ['file://data/a.txt', 'file://data/b.txt'],
      };
      readFile.mockResolvedValueOnce('first document').mockResolvedValueOnce('second document');
      const renderedPrompt = await renderPrompt(prompt, vars, {});
      expect(readFile).toHaveBeenCalledTimes(2);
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
      expect(readFile).not.toHaveBeenCalled();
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
      readFile.mockResolvedValueOnce('loaded report');
      const renderedPrompt = await renderPrompt(toPrompt('{{ circular.report }}'), vars, {});
      expect(renderedPrompt).toBe('loaded report');
      expect(readFile).toHaveBeenCalledTimes(1);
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
      expect(readFile).not.toHaveBeenCalled();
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
      expect(readFile).not.toHaveBeenCalled();
    });
    it('should keep an own __proto__ key when rebuilding a nested variable', async () => {
      const vars = {
        payload: JSON.parse('{"__proto__": {"marker": true}, "report": "file://data/report.txt"}'),
      };
      readFile.mockResolvedValueOnce('loaded report');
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
    it('keeps nested script updates visible to later sources and the caller', async () => {
      readFile.mockResolvedValue('stale');
      const vars = {
        context: { setup: 'file:///vars/setup.js', sibling: 'file://old.txt' },
        note: 'file://old.txt',
        observed: 'file:///vars/read.js',
      };
      mockDynamicModule('/vars/setup.js', (_key: string, _prompt: string, other: typeof vars) => {
        other.note = 'updated';
        other.context.sibling = 'changed';
        return { output: 'done' };
      });
      mockDynamicModule('/vars/read.js', (_key: string, _prompt: string, other: typeof vars) => ({
        output: other.note,
      }));
      const prompt = toPrompt('{{ note }} / {{ observed }}');
      expect(await renderPrompt(prompt, vars)).toBe('updated / updated');
      expect(vars.note).toBe('updated');
      expect(vars.context.sibling).toBe('changed');
      expect(readFile).not.toHaveBeenCalled();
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
      readFile.mockResolvedValueOnce('report body');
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
      readFile.mockResolvedValue('SECRET BODY');
      const renderedPrompt = await renderPrompt(
        toPrompt('{{ saved.result.report }}'),
        {
          saved,
        },
        {},
      );
      expect(renderedPrompt).toBe('file://data/secret.txt');
      expect(readFile).not.toHaveBeenCalled();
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
      readFile.mockResolvedValue('SECRET BODY');
      const renderedPrompt = await renderPrompt(
        toPrompt('{{ attack.message.content }}'),
        vars,
        {},
        undefined,
        ['attack'],
      );
      expect(renderedPrompt).toBe('file://data/secret.txt');
      expect(readFile).not.toHaveBeenCalled();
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
      readFile.mockResolvedValue('SECRET BODY');
      const renderedPrompt = await renderPrompt(toPrompt('{{ saved.result }}'), copied, {});
      expect(renderedPrompt).toBe('file://data/secret.txt');
      expect(readFile).not.toHaveBeenCalled();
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
      readFile.mockResolvedValue('SECRET BODY');
      const renderedPrompt = await renderPrompt(toPrompt('{{ selected.report }}'), vars, {});
      expect(renderedPrompt).toBe('file://data/secret.txt');
      expect(readFile).not.toHaveBeenCalled();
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
      readFile.mockResolvedValue('report body');
      const renderedPrompt = await renderPrompt(toPrompt('{{ bundle.report }}'), vars, {});
      expect(renderedPrompt).toBe('report body');
      expect(readFile).toHaveBeenCalledTimes(1);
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
      readFile.mockResolvedValueOnce('loaded summary');
      const renderedPrompt = await renderPrompt(prompt, vars, {});
      expect(renderedPrompt).toBe('loaded summary');
      expect((vars.history as Record<string, VarValue>)._conversation).toBe(conversation);
      // Only the summary is read; the conversation entry is left alone.
      expect(readFile).toHaveBeenCalledTimes(1);
    });
  });
});
