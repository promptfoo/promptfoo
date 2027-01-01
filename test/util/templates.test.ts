import { afterEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { getEnvString, getProcessEnv } from '../../src/envars';
import { getEnvOverridesProvider, setEnvOverridesProvider } from '../../src/envOverrides';
import {
  analyzeTemplateReference,
  extractVariablesFromTemplate,
  extractVariablesFromTemplates,
  getNunjucksEngine,
  isTemplateGlobalVariable,
  isTemplateRendererGlobalVariable,
  templateReferencesVariable,
} from '../../src/util/templates';

it('collects distinct variables across prompts in discovery order', () => {
  const prompts = [
    '{# {{ignored}} #}{{user_2.name | trim}} {% if active %}{{id}} {{id}}{% endif %}',
    '{{id}} {% for item in values %}{{item}}{% endfor %}',
  ];
  expect(extractVariablesFromTemplates(prompts)).toEqual(['user_2.name', 'active', 'id', 'values']);
});

describe('conversation-dependent templates', () => {
  // Each example has a free reference to _conversation and a non-variable or bound name "local".
  it.each([
    '{{ obj.local[_conversation] }}',
    '{% if false %}local{% elif _conversation %}yes{% endif %}',
    '{{ "local" if x else _conversation }}',
    '{{ {local: _conversation}["local"][0].output }}',
    '{{ fn(local=_conversation) }}',
    '{{ _conversation | local | length }}',
    '{{ input | local(_conversation) }}',
    '{{ input is local(_conversation) }}',
    '{{ _conversation is local }}',
    '{% for i in _conversation %}{% set local = [] %}{{ local }}{% endfor %}',
    '{% for local, _conversation in _conversation %}{{ local }}{% endfor %}',
    '{% for _conversation in items %}local{% else %}{{ _conversation }}{% endfor %}',
    '{% for local in items %}{% for x in local %}{{ _conversation }}{% endfor %}{% endfor %}',
    '{% asyncEach local in _conversation %}{{ local }}{% endeach %}',
    '{% asyncAll local in _conversation %}{{ local }}{% endall %}',
    '{% set local, _conversation = _conversation %}{{ local }}',
    '{% set local %}{{ _conversation }}{% endset %}{{ local }}',
    '{% macro local() %}{{ _conversation }}{% endmacro %}{{ local() }}',
    '{% macro render(local, _conversation=_conversation) %}{{ local }}{% endmacro %}',
    '{% macro render(local=[], history=local) %}{{ _conversation }}{% endmacro %}',
    '{% macro render(local, history=local) %}{{ _conversation }}{% endmacro %}',
    '{% import _conversation as local %}{{ local }}',
    '{% from _conversation import local %}{{ local }}',
    '{% from _conversation import fn as local %}{{ local }}',
    '{% include _conversation %}{# local #}',
    '{% extends _conversation %}{% block local %}{% endblock %}',
    '{% block local %}{{ _conversation }}{% endblock %}',
    '{% call(local, history=_conversation) m() %}{{ local }}{% endcall %}',
    '{% call(local=[], history=local) m() %}{{ _conversation }}{% endcall %}',
  ])('distinguishes a free variable from a local name in %s', (template) => {
    expect(analyzeTemplateReference(template, '_conversation')).toEqual({
      referenced: true,
      parsed: true,
    });
    expect(templateReferencesVariable(template, 'local')).toBe(false);
  });

  it('ignores literal names inside comments, strings, raw tags and larger identifiers', () => {
    const source =
      '{# _conversation #}{{ "_conversation" }} {% raw %}{{ _conversation }}{% endraw %} {{ pre_conversation_context }}';
    expect(templateReferencesVariable(source, '_conversation')).toBe(false);
    expect(templateReferencesVariable(source, 'pre_conversation_context')).toBe(true);
  });

  it('keeps the source name free after aliasing an import', () => {
    expect(templateReferencesVariable('{% from "f" import fn as helper %}{{fn}}', 'fn')).toBe(true);
  });

  it('flags a malformed mention as an unparsed dependency so callers avoid caching the decision', () => {
    expect(analyzeTemplateReference('{{ _conversation', '_conversation')).toEqual({
      referenced: true,
      parsed: false,
    });
    expect(analyzeTemplateReference('{{ question', '_conversation')).toEqual({
      referenced: false,
      parsed: true,
    });
    expect(templateReferencesVariable('{{ _conversation }}', '')).toBe(false);
  });
});

describe('prompt rendering', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('applies the load and custom filters with unescaped output', () => {
    const engine = getNunjucksEngine({
      label: (item: { name: string }, prefix: string) => prefix + item.name,
    });
    const template = '{{ data | load | label("name: ") }}';
    expect(engine.renderString(template, { data: '{"name":"<Ada>"}' })).toBe('name: <Ada>');
    expect(() => engine.renderString(template, { data: 'invalid' })).toThrow();
  });

  it('rejects missing variables only when strict rendering is requested', () => {
    expect(getNunjucksEngine().renderString('{{absent}}', {})).toBe('');
    expect(() => getNunjucksEngine({}, true).renderString('{{absent}}', {})).toThrow(/undefined/);
  });

  it('applies scoped disablement at render time while keeping grader templates active', () => {
    const ordinary = getNunjucksEngine();
    const grader = getNunjucksEngine({}, false, true);
    const template = '{{name}}';
    cliState.withEnv({ PROMPTFOO_DISABLE_TEMPLATING: 'true' }, () => {
      expect(ordinary.renderString(template, { name: 'Ada' })).toBe(template);
      expect(grader.renderString(template, { name: 'Ada' })).toBe('Ada');
    });
    expect(ordinary.renderString(template, { name: 'Ada' })).toBe('Ada');
    vi.stubEnv('PROMPTFOO_DISABLE_TEMPLATING', 'true');
    expect(ordinary.renderString(template, { name: 'Ada' })).toBe(template);
  });

  it('resolves environment values through the current suite, file and process scopes', () => {
    const engine = getNunjucksEngine();
    vi.stubEnv('PROMPTFOO_TEST_SOURCE', 'host');
    const render = () => engine.renderString('{{env.PROMPTFOO_TEST_SOURCE}}', {});
    cliState.withEnvFileOverrides({ PROMPTFOO_TEST_SOURCE: 'file' }, () => {
      expect(render()).toBe('file');
      cliState.withEnv({ PROMPTFOO_TEST_SOURCE: 'suite' }, () => {
        expect(render()).toBe('suite');
      });
      expect(render()).toBe('file');
    });
    expect(cliState.withConfig({ env: { PROMPTFOO_TEST_SOURCE: 'config' } }, render)).toBe(
      'config',
    );
    expect(render()).toBe('host');
  });

  it.each(['PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS', 'PROMPTFOO_SELF_HOSTED'])(
    'exposes only suite-authored environment values under %s',
    (flag) => {
      const engine = getNunjucksEngine();
      vi.stubEnv(flag, 'true');
      vi.stubEnv('HOST_VALUE', 'host');
      cliState.withEnvFileOverrides({ FILE_VALUE: 'file' }, () =>
        cliState.withEnv({ AUTHORED: 'allowed' }, () => {
          expect(
            engine.renderString('{{env.HOST_VALUE}}/{{env.FILE_VALUE}}/{{env.AUTHORED}}', {}),
          ).toBe('//allowed');
          expect(Object.keys(engine.getGlobal('env'))).toEqual(['AUTHORED']);
        }),
      );
    },
  );

  it('keeps provider credentials separate from template and subprocess environments', () => {
    vi.stubEnv('PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS', 'true');
    vi.stubEnv('OPENAI_API_KEY', undefined);
    vi.stubEnv('ANTHROPIC_API_KEY', undefined);
    const previousProvider = getEnvOverridesProvider();
    setEnvOverridesProvider(
      (layer) => {
        if (layer === 'provider') {
          return { OPENAI_API_KEY: 'provider-key', ANTHROPIC_API_KEY: 'provider-secret' };
        }
        return layer === 'suite'
          ? { OPENAI_API_KEY: 'caller-owned-key', PROMPTFOO_AUTHOR: 'caller' }
          : undefined;
      },
      { providerLayer: true },
    );
    try {
      expect(getEnvString('OPENAI_API_KEY')).toBe('provider-key');
      expect(getEnvString('ANTHROPIC_API_KEY')).toBe('provider-secret');
      expect(getEnvString('PROMPTFOO_AUTHOR')).toBe('caller');
      expect(getProcessEnv().OPENAI_API_KEY).toBeUndefined();
      expect(getProcessEnv().ANTHROPIC_API_KEY).toBeUndefined();
      const engine = getNunjucksEngine();
      expect(
        engine.renderString(
          '{{env.OPENAI_API_KEY}}/{{env["ANTHROPIC_API_KEY"]}}/{{env.PROMPTFOO_AUTHOR}}',
          {},
        ),
      ).toBe('caller-owned-key//caller');
      expect(Object.keys(engine.getGlobal('env')).sort()).toEqual([
        'OPENAI_API_KEY',
        'PROMPTFOO_AUTHOR',
      ]);
    } finally {
      setEnvOverridesProvider(previousProvider);
    }
  });
});

it.each([
  ['城市', '城市列表'],
  ['城市', 'cities'],
  ['city', '城市列表'],
])('extracts the iterable from a loop binding %s in %s', (item, iterable) => {
  const template = `{% for ${item} in ${iterable} %}{{ ${item} }}{% endfor %}`;

  expect(extractVariablesFromTemplates([template])).toEqual([iterable]);
});

it.each([
  ['dotted', '{% for item in data.items %}{{ item }}{% endfor %}', 'data.items'],
  ['property access', '{% for item in data.items %}{{ item.name }}{% endfor %}', 'data.items'],
  ['bracketed', '{% for item in data["items"] %}{{ item }}{% endfor %}', 'data.items'],
  ['filtered', '{% for item in data.items | reverse %}{{ item }}{% endfor %}', 'data.items'],
  ['whitespace control', '{%- for item in data.items -%}{{ item }}{%- endfor -%}', 'data.items'],
  ['key/value', '{% for key, value in data.items %}{{ key }}{{ value }}{% endfor %}', 'data.items'],
])(
  'extracts the iterable from a %s loop without adding the loop binding',
  (_, template, iterable) => {
    expect(extractVariablesFromTemplate(template)).toEqual([iterable]);
  },
);

it('does not treat a nested loop iterable from an outer binding as a template variable', () => {
  const template =
    '{% for row in data.rows %}{% for cell in row.cells %}{{ cell }}{% endfor %}{% endfor %}';

  expect(extractVariablesFromTemplate(template)).toEqual(['data.rows']);
});

it('keeps free references outside a loop binding scope', () => {
  const template = '{{ item.name }}{% for item in values %}{{ item }}{% endfor %}';

  expect(extractVariablesFromTemplate(template)).toEqual(['item.name', 'values']);
});

it('treats the implicit loop object as bound inside the loop body', () => {
  const template = '{% for c in query %}{{ c }}{{ loop.index }}{% endfor %}';

  expect(extractVariablesFromTemplate(template)).toEqual(['query']);
  expect(extractVariablesFromTemplate('{{ loop.index }}')).toEqual(['loop.index']);
});

it('collects free variables from compound loop iterable expressions', () => {
  const template = '{% for item in [missing] %}{{ item }}{% endfor %}';

  expect(extractVariablesFromTemplate(template)).toEqual(['missing']);
});

it('collects dynamic index dependencies from nested loop iterable paths', () => {
  const template = '{% for item in data[locale].items %}{{ item }}{% endfor %}';

  expect(extractVariablesFromTemplate(template)).toEqual(['data[locale].items', 'locale']);
});

it('extracts call-rooted lookup chains iteratively', () => {
  const template = `{{ make()${'.x'.repeat(5000)} }}`;

  expect(extractVariablesFromTemplate(template)).toEqual(['make']);
});

it('extracts from deeply nested filter chains without overflowing the stack', () => {
  const template = `{{ missing${' | trim'.repeat(3000)} }}`;

  expect(extractVariablesFromTemplate(template)).toEqual(['missing']);
  expect(analyzeTemplateReference(template, 'missing')).toEqual({
    referenced: true,
    parsed: true,
  });
});

it('walks deep generic expression chains without overflowing the stack', () => {
  const template = `{{ missing${'+1'.repeat(8000)} }}`;

  expect(extractVariablesFromTemplate(template)).toEqual(['missing']);
  expect(analyzeTemplateReference(template, 'missing')).toEqual({
    referenced: true,
    parsed: true,
  });
});

it('collects unresolved references after many local set bindings', () => {
  const bindings = Array.from({ length: 6000 }, (_, index) => `{% set x${index} = 1 %}`).join('');

  expect(extractVariablesFromTemplate(`${bindings}{{ missing }}`)).toEqual(['missing']);
});

it('collects filter arguments without treating template globals as prompt inputs', () => {
  const template = '{{ prompt | default(env.DEFAULT_QUERY) }}';

  expect(extractVariablesFromTemplate(template)).toEqual(['prompt', 'env.DEFAULT_QUERY']);
  expect(isTemplateGlobalVariable('env.DEFAULT_QUERY')).toBe(true);
  expect(isTemplateGlobalVariable('_conversation')).toBe(true);
  expect(isTemplateGlobalVariable('range')).toBe(true);
  expect(isTemplateGlobalVariable('cycler')).toBe(true);
  expect(isTemplateGlobalVariable('joiner')).toBe(true);
  expect(isTemplateRendererGlobalVariable('env.DEFAULT_QUERY')).toBe(true);
  expect(isTemplateRendererGlobalVariable('range')).toBe(true);
  expect(isTemplateRendererGlobalVariable('cycler')).toBe(true);
  expect(isTemplateRendererGlobalVariable('joiner')).toBe(true);
  expect(isTemplateRendererGlobalVariable('_conversation')).toBe(false);
  expect(isTemplateRendererGlobalVariable('dict')).toBe(false);
  expect(isTemplateGlobalVariable('dict')).toBe(false);
  expect(isTemplateGlobalVariable('namespace')).toBe(false);
  expect(isTemplateGlobalVariable('lipsum')).toBe(false);
  expect(isTemplateGlobalVariable('prompt')).toBe(false);
});

it('collects free variables from macro and caller default arguments', () => {
  const template = '{% macro show(value=missing) %}{{ value }}{% endmacro %}{{ show() }}';

  expect(extractVariablesFromTemplate(template)).toEqual(['missing']);
});

it('collects free variables from import template expressions', () => {
  const template = '{% import missingTemplate as m %}{{ m.render() }}';
  const fromTemplate = '{% from missingTemplate import fn as local %}{{ local() }}';

  expect(extractVariablesFromTemplate(template)).toEqual(['missingTemplate']);
  expect(extractVariablesFromTemplate(fromTemplate)).toEqual(['missingTemplate']);
});

it('does not backtrack on an unterminated for tag', () => {
  expect(extractVariablesFromTemplate(`{% for ${' '.repeat(4000)}`)).toEqual([]);
});
