import { afterEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { getEnvString, getProcessEnv } from '../../src/envars';
import { getEnvOverridesProvider, setEnvOverridesProvider } from '../../src/envOverrides';
import {
  analyzeTemplateReference,
  extractVariablesFromTemplates,
  getNunjucksEngine,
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
  [
    String.raw`{% for row in rows %}{{ data["a\"b"] }} {{ data.🚀 }} {{ row[key] }}{% endfor %}`,
    ['rows', String.raw`data["a\"b"]`, 'data.🚀', 'key'],
  ],
  ['{% for item in data.rows %}{{ item.name }} {{ loop.index }}{% endfor %}', ['data.rows']],
  [
    '{{ query if enabled else 0 }}{% for x in rows %}{{ x }}{% endfor %}',
    ['query', 'enabled', 'rows'],
  ],
  [
    '{% set a = source %}{% for b in rows %}{% set c = a %}{{ c }}{% endfor %}{{ c }}',
    ['source', 'rows', 'c'],
  ],
  ['{% for item in data.rows %}{{ item }}{% endfor %}{{ item }}', ['data.rows', 'item']],
  ['{% for item in rows %}{{ item }}{% else %}{{ item }}{% endfor %}', ['rows', 'item']],
  [
    '{{-query-}} {%- for k, v in data["items"] -%}{{ k }}{{ v }}{% endfor %}',
    ['query', 'data["items"]'],
  ],
  [
    '{% for x in data.rows | sort %}{% for y in x.items %}{% if y and enabled %}{{ label }}{% endif %}{% endfor %}{% endfor %}',
    ['data.rows', 'enabled', 'label'],
  ],
  ['{# {% for x in nope %} #}{%for x\tin\tvalues%}{{ x }}{% endfor %}', ['values']],
  ['{# {% raw %} #}{% for item in data.items %}{{ item }}{% endfor %}', ['data.items']],
  ['{% set s = "{% raw %}" %}{% for item in data.items %}{{ item }}{% endfor %}', ['data.items']],
  [
    '{% raw %}{%- raw -%}{% endraw %}{% for item in data.items %}{{ item }}{% endfor %}',
    ['data.items'],
  ],
  [
    '{% raw %}{% verbatim %}{% endraw %}{% for item in data.items %}{{ item }}{% endfor %}',
    ['data.items'],
  ],
  [
    '{% raw %}{% raw %}{% endraw %}{% endraw %}{% for item in data.items %}{{ item }}{% endfor %}',
    ['data.items'],
  ],
  ['{% raw %}{{ hidden }}{% endraw %}', []],
  ['{%- for x in rows -%}{% raw %}{{- hidden -}}{% endraw %}{{ x }}{%- endfor -%}', ['rows']],
] as const)('extracts only free variables in %s', (template, expected) => {
  expect(extractVariablesFromTemplates([template])).toEqual(expected);
});

it('keeps best-effort extraction for deeply nested lookups', () => {
  const path = 'data' + '.key'.repeat(10_000);
  const template = `{{ ${path} }}{% for x in rows %}{{ x }}{% endfor %}`;
  expect(extractVariablesFromTemplates([template])).toEqual([path, 'rows']);
});

it.each(['raw', 'verbatim'])('uses the fallback for an unclosed %s block', (tag) => {
  const template = `{# {% end${tag} %} #}{% for x in rows %}{{ x }}{% endfor %}{% ${tag} %}{{ value }}{# {%- end${tag} -%} #}`;
  expect(extractVariablesFromTemplates([template])).toEqual(['value', 'rows']);
});

it.each(['raw', 'verbatim'])('keeps literal dashed %s tags inside raw blocks', (tag) => {
  const template = `{% ${tag} %}{%- ${tag} %}{% end${tag} %}{{ missing }}{% ${tag} %}{%- end${tag} %}{% end${tag} %}`;
  expect(extractVariablesFromTemplates([template])).toEqual(['missing']);
});

it('falls back when tag boundaries are inconclusive', () => {
  const template = '{{ r/"/ }}{% raw %}' + 'x'.repeat(100_000);
  expect(extractVariablesFromTemplates([template])).toEqual(['r/"/']);
});
