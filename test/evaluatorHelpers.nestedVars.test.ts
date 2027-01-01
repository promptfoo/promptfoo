import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  carryRuntimeVars,
  copySettledLeaves,
  markRuntimeVar,
  renderPrompt,
  resolveVariables,
  runtimeVarKeys,
  snapshotRuntimeVars,
  withVariableSources,
} from '../src/evaluatorHelpers';
import { runPython } from '../src/python/pythonUtils';
import { getLoadedFileMimeType } from '../src/util/file';
import { createMockProvider } from './factories/provider';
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
    it.each([false, true])(
      'resolves long JSON alias chains in either order (reversed %s)',
      async (reverse) => {
        const aliases = Array.from({ length: 20 }, (_, i) => [
          'a' + i,
          i === 0 ? 'Ada' : '{{ a' + (i - 1) + ' }}',
        ]);
        const vars = {
          ...Object.fromEntries(reverse ? aliases.reverse() : aliases),
          report: { title: '{{ a19 }} {{ saved }}' },
          saved: '{{ a19 }}',
        };
        const prompt = toPrompt('{"message":"{{ a19 }} | {{ report.title }}"}');
        const text = await renderPrompt(prompt, vars, {}, undefined, ['saved']);
        expect(JSON.parse(text).message).toBe('Ada | Ada {{ a19 }}');
      },
    );

    it('does not pre-render unrelated templates in a JSON prompt', async () => {
      const fail = vi.fn(() => {
        throw new Error('unexpected filter');
      });
      const text = await renderPrompt(
        toPrompt('{"message":"ok"}'),
        { unused: '{{ name | fail }}', name: 'Ada' },
        { fail },
      );
      expect(JSON.parse(text)).toEqual({ message: 'ok' });
      expect(fail).not.toHaveBeenCalled();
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
      const saved = '{{ customer }}';
      const run = () =>
        renderPrompt(toPrompt('{"message": "{{ saved }}"}'), { saved, customer: 'customer input' });
      const [registered, authored] = await Promise.all([
        withVariableSources({ vars: { saved } }, ['saved'], run),
        withVariableSources({ vars: { saved } }, [], run),
      ]);
      expect(JSON.parse(registered).message).toBe(saved);
      expect(JSON.parse(authored).message).toBe('customer input');
    });
    it('leaves the environment template in a primitive register literal', async () => {
      const saved = '{{ env.OPENAI_API_KEY }}';
      const rendered = await withVariableSources({ vars: { saved } }, ['saved'], () =>
        renderPrompt(toPrompt('{"message":"{{ saved }}"}'), { saved }),
      );
      expect(JSON.parse(rendered).message).toBe(saved);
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

    it('retains settled descendants across an in-place transform and a copy', async () => {
      const goal = 'file://private.txt';
      const vars = { goal, data: { inner: { text: '{{ goal }}' }, sibling: 'file://ok.txt' } };
      resolveVariables(vars, ['goal']);
      const restore = snapshotRuntimeVars(vars);
      vars.data.inner = { ...vars.data.inner };
      const copy = structuredClone(vars);
      restore(copy);
      readFile.mockResolvedValue('loaded');
      const prompt = toPrompt('{{ data.inner.text }} | {{ data.sibling }}');
      for (const row of [vars, copy]) {
        expect(await renderPrompt(prompt, row, {}, undefined, ['goal'])).toBe(goal + ' | loaded');
      }
      expect(readFile).toHaveBeenCalledTimes(2);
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

    it('renders a trusted file template under every name sharing the subtree', async () => {
      const file = { text: 'file://greet.txt' };
      const vars = { a: file, b: file, name: 'Lee' };
      readFile.mockResolvedValue('Hi {{ name }}');
      const rendered = await withVariableSources({ vars }, [], () =>
        renderPrompt(toPrompt('{{ a.text }} | {{ b.text }}'), vars),
      );
      expect(rendered).toBe('Hi Lee | Hi Lee');
    });

    it.each([
      ['a,b', ['a', 'b']],
      ['{literal}', ['{literal}']],
      ['Lee', ['{{ person.name }}']],
    ] as const)('keeps ordinary expressions active beside %s', async (text, tags) => {
      const vars = {
        tags: [...tags],
        person: { name: 'Lee' },
        message: '{{ tags }} / {{ person.name }}',
      };
      expect(await renderPrompt(toPrompt('{{ message }}'), vars)).toBe(text + ' / Lee');
    });

    it('does not complete a template with data nested inside an array', async () => {
      for (const values of [[markRuntimeVar(['secret }}'])], [['{{ saved }}']]]) {
        const vars = { values, saved: 'secret }}', secret: 'hidden', message: '{{ {{ values }}' };
        expect(await renderPrompt(toPrompt('{{ message }}'), vars, {}, undefined, ['saved'])).toBe(
          '{{ secret }}',
        );
      }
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
    it.each([
      '{{ combined }} / {{ item.combined }}',
      '{"text":"{{ combined }} / {{ item.combined }}"}',
    ])('resolves ordinary chains before inserting a skipped value in %s', async (raw) => {
      const combined = '{{ alias }} {{ payload }}';
      const vars = {
        combined,
        item: { combined },
        alias: '{{ name }}',
        name: 'Ada',
        payload: '{{ secret }}',
        secret: 'hidden',
      };
      for (let turn = 0; turn < 2; turn++) {
        const text = await renderPrompt(toPrompt(raw), vars, {}, undefined, ['payload']);
        expect(raw.startsWith('{"') ? JSON.parse(text).text : text).toBe(
          'Ada {{ secret }} / Ada {{ secret }}',
        );
      }
    });

    it('preserves only unchanged skipped leaves after a copied sibling changes', async () => {
      const vars = {
        data: { text: '{{ payload }}', sibling: 'before' },
        payload: 'file://model.txt',
        name: 'Ada',
      };
      resolveVariables(vars, ['payload']);
      const copy = structuredClone(vars);
      copy.data.sibling = 'after';
      copySettledLeaves(vars, copy);
      readFile.mockResolvedValue('loaded');
      const prompt = toPrompt('{{ data.text }}');
      expect(await renderPrompt(prompt, copy, {}, undefined, ['payload'])).toBe('file://model.txt');
      expect(readFile).not.toHaveBeenCalled();
      copy.data.text = '{{ name }}';
      expect(await renderPrompt(prompt, copy, {}, undefined, ['payload'])).toBe('Ada');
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
    it.each([false, true])(
      'preserves unchanged literal text across a JSON copy (reset=%s)',
      async (reset) => {
        const payload = 'file://data/secret.txt';
        const vars = { payload, data: { attack: '{{ payload }}' } };
        resolveVariables(vars, ['payload']);
        expect(vars.data.attack).toBe(payload);
        const copy = structuredClone(vars);
        if (reset) {
          copy.data.attack = '{{ payload }}';
        }
        copySettledLeaves(vars, copy);
        readFile.mockResolvedValue('loaded');
        const output = await renderPrompt(toPrompt('{{ data.attack }}'), copy);
        expect(output).toBe(reset ? 'loaded' : payload);
        expect(readFile).toHaveBeenCalledTimes(1);
      },
    );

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
      readFile.mockResolvedValue('SECRET BODY');
      const renderedPrompt = await renderPrompt(
        toPrompt('History: {{ history[0].content }}'),
        vars,
        {},
      );
      expect(renderedPrompt).toBe('History: file://data/secret.txt');
      expect(readFile).not.toHaveBeenCalled();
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
      readFile.mockResolvedValue('SECRET BODY');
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
      expect(readFile).not.toHaveBeenCalled();
    });
    it('does not inspect a subtree when copying to the same object', () => {
      const read = vi.fn(() => 'payload');
      const shared = Object.defineProperty({}, 'attack', { get: read, enumerable: true });
      copySettledLeaves(shared, shared);
      expect(read).not.toHaveBeenCalled();
    });

    it('handles cycles on both sides of a variable copy', () => {
      const source: Record<string, VarValue> = { attack: '{{ payload }}' };
      source.self = source;
      const target = structuredClone(source);
      expect(() => copySettledLeaves(source, target)).not.toThrow();
    });

    it('preserves a shared subtree without expanding its two million paths', () => {
      const read = vi.fn(() => '{{ payload }}');
      const leaf = Object.defineProperty({}, 'text', { get: read, enumerable: true });
      let data: VarValue = leaf;
      for (let i = 0; i < 21; i++) {
        data = [data, data];
      }
      const vars = resolveVariables({ payload: '{{ secret }}', data }, ['payload']);
      const copy = structuredClone(vars);
      copySettledLeaves(vars, copy);
      let node = resolveVariables({ data: copy.data, secret: 'hidden' }).data;
      for (let i = 0; i < 21; i++) {
        const [left, right] = node as VarValue[];
        expect(left).toBe(right);
        node = left;
      }
      expect(node).toEqual({ text: '{{ secret }}' });
      // The scan and the shallow copy each read the leaf once.
      expect(read.mock.calls.length).toBeLessThanOrEqual(2);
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
      readFile.mockResolvedValue('SECRET BODY');
      await renderPrompt(
        toPrompt('Static prompt'),
        {
          clips: nested,
        },
        {},
      );
      expect(readFile).toHaveBeenCalledTimes(2);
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
    it('keeps resolving configured siblings beside stored text on a later turn', async () => {
      const vars: Record<string, VarValue> = {
        payload: 'file://data/secret.txt',
        item: { attack: '{{ payload }}', title: '{{ later }}' },
      };
      const prompt = toPrompt('{{ item.attack }} | {{ item.title }}');
      readFile.mockResolvedValue('unexpected');
      await withVariableSources({ vars }, ['payload'], async () => {
        expect(await renderPrompt(prompt, vars)).toBe('file://data/secret.txt | {{ later }}');
        vars.later = 'ready';
        expect(await renderPrompt(prompt, vars)).toBe('file://data/secret.txt | ready');
      });
      expect(readFile).not.toHaveBeenCalled();
    });

    it('preserves literal text when a sibling changes on a later turn', async () => {
      const payload = 'file://data/secret.txt';
      const vars = {
        payload,
        first: 'one',
        second: 'two',
        data: { attack: '{{ payload }}', text: '{{ first }}' },
      };
      const prompt = toPrompt('{{ data.attack }} {{ data.text }}');
      readFile.mockResolvedValue('unexpected');
      const render = () => renderPrompt(prompt, vars, {}, undefined, ['payload']);
      expect(await render()).toBe(payload + ' one');
      vars.data.text = '{{ first }} {{ second }}';
      expect(await render()).toBe(payload + ' one two');
      expect(await render()).toBe(payload + ' one two');
      expect(readFile).not.toHaveBeenCalled();
    });

    it.each(['file://data/secret.txt', '{{ secret }}'])(
      'keeps %s literal when a transform moves its parent object',
      async (payload) => {
        const vars = { payload, data: { attack: '{{ payload }}' } };
        resolveVariables(vars, ['payload']);
        const moved = { secret: 'hidden', bundle: { data: vars.data } };
        readFile.mockResolvedValue('unexpected');
        expect(await renderPrompt(toPrompt('{{ bundle.data.attack }}'), moved)).toBe(payload);
        expect(readFile).not.toHaveBeenCalled();
      },
    );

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
  describe('media metadata', () => {
    it('should publish MIME provenance of a nested M4A load onto the caller vars', async () => {
      // The nested loader gets a throwaway holder, so its MIME map landed there
      // and an alias to the loaded bytes could not be typed later.
      readFile.mockResolvedValue(Buffer.from('test-audio-content'));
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
