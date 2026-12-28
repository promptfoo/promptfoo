import { format } from 'node:util';

import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  projectAssertionSchemas,
  sanitizeBody,
  sanitizeConfigForOutput,
  sanitizeHeaders,
  sanitizeObject,
  sanitizeQueryParams,
  sanitizeSchemaValidationMessage,
  sanitizeTracingConfigForPersistence,
  sanitizeUrl,
  sanitizeUrlForLogging,
} from '../../src/util/sanitizer';
import { gradingProvidersByRole } from '../factories/provider';

function captureWarnings() {
  return vi.spyOn(console, 'warn').mockImplementation(() => {});
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('assertion schema projection', () => {
  const credential = 'sk-' + 'a'.repeat(24);
  const privateUrl = 'https://example.test/?token=opaque';
  const constraint = { type: 'string', pattern: '^opaque$' };

  it('scrubs complete credential patterns that contain numeric diagnostics', () => {
    const pattern = 'must be >= 354621 opaque';
    const schema = {
      properties: {
        token: { allOf: [{ minimum: 354621 }, { exclusiveMaximum: 354622 }] },
        password: { pattern },
      },
    };
    const message =
      'data/password must match pattern "' + pattern + '", data/token must be < 354622';
    const sanitized = sanitizeSchemaValidationMessage(message, schema);
    expect(sanitized).not.toContain('opaque');
    expect(sanitized).not.toContain('35462');
  });

  function project<T>(value: T): T {
    const output = projectAssertionSchemas({ type: 'is-json', value });
    expect(JSON.stringify(output)).not.toContain('opaque');
    expect(JSON.stringify(output)).not.toContain(credential);
    expect(projectAssertionSchemas(output)).toEqual(output);
    return output.value;
  }

  it.each([
    'Bearer Token',
    '  BeArEr ToKeN  ',
    'Bearer-Token',
    'Token Secret',
    'Token Value',
    'API-Key Value',
    'Token Hash',
    'db_password',
    'userToken',
    'X-API-Token',
    'Ocp-Apim-Subscription-Key',
    'X-Session-Id',
    'X-Honeycomb-Team',
  ])('protects %s constraints, $defs, literal data and diagnostics together', (name) => {
    const sample = { [name]: 'opaque', 'Token count': 3 };
    const value = {
      type: 'object',
      properties: { [name]: { $ref: '#/$defs/' + encodeURIComponent(name) } },
      $defs: { [name]: { ...constraint, const: 'opaque' } },
      required: [name],
      default: sample,
      examples: [sample],
    };
    const safe = project(value);
    expect(safe.default).toEqual({ [safe.required[0]]: '[REDACTED]', 'Token count': 3 });
    expect(new Ajv().compile(safe)(safe.default)).toBe(true);

    const ajv = new Ajv({ allErrors: true });
    const validate = ajv.compile(value);
    expect(validate(sample)).toBe(true);
    expect(validate({ [name]: 'wrong' })).toBe(false);
    const error = ajv.errorsText(validate.errors);
    expect(error).toContain('opaque');
    expect(sanitizeSchemaValidationMessage(error, value)).not.toContain('opaque');
  });

  it('keeps ordinary schema identifiers, counts and header settings unchanged', () => {
    const data = {
      key: 2,
      token_count: 3,
      tokenCount: 4,
      token_budget: 5,
      tokenLimit: 6,
      tokenUsage: 7,
      'X-Cache-Key': 'public',
      'X-Request-Id': 'public',
      'Basic plan': '  Basic plan  ',
      '["a", "b"]': 'Idempotency-Key: public',
    };
    const value = {
      type: 'object',
      properties: Object.fromEntries(
        Object.entries(data).map(([name, item]) => [name, { const: item }]),
      ),
      required: Object.keys(data),
      const: data,
    };
    expect(project(value)).toEqual(value);
    expect(new Ajv().compile(value)(data)).toBe(true);
  });

  it.each([
    'Ocp-Apim-Subscription-Key: opaque',
    'Authorization: Bearer opaque',
    'X-API-Token: opaque',
    'X-Session-Id: opaque',
    'X-Honeycomb-Team: opaque',
    'Basic dTpw',
    'Bearer opaque',
    '  ' + credential,
    'password = opaque',
    'api_key=opaque',
    '?api_key=opaque',
    'file.json?api_key=opaque',
    '../file#token=opaque',
    privateUrl,
    '/apiKey/' + credential,
    '{"db_password":"opaque"}',
    '[{"X-Honeycomb-Team":"opaque"}]',
    '{"inner":{"?token=opaque":1}}',
    '{"settings":{"password":"opaque"},"settings":{}}',
  ])('masks the value-bearing name %s without changing its public field type', (name) => {
    const value = {
      type: 'object',
      properties: { [name]: { type: 'integer' }, label: { default: name } },
      required: [name],
      const: { [name]: 1 },
    };
    const safe = project(value);
    expect(safe.required[0]).not.toBe(name);
    expect(safe.properties.label.default).toBe(safe.required[0]);
    expect(project({ default: name }).default).not.toBe(name);
    expect(new Ajv().compile(safe)(safe.const)).toBe(true);
    const path = name.replace(/~/g, '~0').replace(/\//g, '~1');
    for (const schema of [value, safe]) {
      for (const message of [
        `data must have required property '${name}'`,
        `data/${path} must be integer`,
      ]) {
        const reason = sanitizeSchemaValidationMessage(message, schema);
        expect(reason).not.toMatch(/opaque|dTpw/);
        expect(reason).not.toContain(credential);
      }
    }
  });

  it.each([
    ['^password$', 'password'],
    ['^(?:password)$', 'password'],
    ['^(password|secret)$', 'secret'],
    [String.raw`^\x61piKey$`, 'apiKey'],
    [String.raw`^\u0070assword$`, 'password'],
    [String.raw`^\u{70}assword$`, 'password'],
  ])('recognizes static credential names in %s', (pattern, name) => {
    const value = {
      type: 'object',
      patternProperties: {
        [pattern]: { $ref: '#/definitions/field' },
        '^token_count$': { const: 7 },
      },
      definitions: { field: constraint },
    };
    expect(new Ajv().compile(value)({ [name]: 'opaque' })).toBe(true);
    const validate = new Ajv().compile(project(value));
    expect(validate({ [name]: '[REDACTED]', token_count: 7 })).toBe(true);
    expect(validate({ [name]: 'opaque' })).toBe(false);
    expect(validate({ token_count: 5 })).toBe(false);
  });

  it('renames colliding names consistently in data, propertyNames and dependencies', () => {
    const names = [credential, 'sk-' + 'b'.repeat(24), '[REDACTED]'];
    const data = Object.fromEntries(names.map((name) => [name, name]));
    const value = {
      type: 'object',
      properties: Object.fromEntries(names.map((name) => [name, { const: name }])),
      propertyNames: {
        anyOf: names.map((name) => ({
          pattern: name === '[REDACTED]' ? String.raw`^\[REDACTED\]$` : `^${name}$`,
        })),
      },
      required: names,
      dependencies: { [names[0]]: [names[1]] },
      default: data,
      examples: [data],
      const: data,
      enum: [data],
    };
    const safe = project(value);
    expect(new Set(safe.required).size).toBe(names.length);
    expect(safe.dependencies[safe.required[0]]).toEqual([safe.required[1]]);
    expect(safe.const).toEqual(Object.fromEntries(safe.required.map((name) => [name, name])));
    expect(new Ajv().compile(safe)(safe.const)).toBe(true);
  });

  it.each([credential, privateUrl])(
    'keeps renamed patternProperties and their pointers valid (%s)',
    (name) => {
      const pattern = '^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
      const token = encodeURIComponent(pattern.replace(/~/g, '~0').replace(/\//g, '~1'));
      const value = {
        type: 'object',
        patternProperties: { [pattern]: { type: 'integer' } },
        properties: { alias: { $ref: '#/patternProperties/' + token } },
        additionalProperties: false,
        examples: [{ [name]: 7 }],
      };
      const safe = project(value);
      const validate = new Ajv().compile(safe);
      expect(validate({ ...safe.examples[0], alias: 2 })).toBe(true);
      expect(validate({ alias: 'bad' })).toBe(false);
      expect(validate({ R: 1 })).toBe(false);
      expect(validate({ [name]: 1 })).toBe(false);
    },
  );

  it.each([
    ['urn:example:foo', './leaf', 'leaf'],
    ['https://example.test/root', 'leaf#', 'leaf'],
    ['https://example.test/root', 'leaf#/', 'leaf'],
    ['https://example.test/root', '#named', '#named'],
    ['https://example.test/root', 'leaf', 'root#/definitions/rule'],
    [
      'https://example.test/root',
      'leaf?name=a%20b&token=opaque',
      'https://example.test/leaf?name=a%20b&token=opaque',
    ],
    [
      'https://example.test/root',
      'apiKey/opaque1234567890',
      'https://example.test/apiKey/opaque1234567890',
    ],
  ])('resolves embedded %s / %s without masking unrelated rules', ($id, id, ref) => {
    const value = {
      $id,
      type: 'object',
      definitions: { rule: { $id: id, ...constraint } },
      properties: { password: { $ref: ref }, color: { enum: ['blue', 'red'] } },
    };
    expect(new Ajv().compile(value)({ password: 'opaque' })).toBe(true);
    const validate = new Ajv().compile(project(value));
    expect(validate({ password: '[REDACTED]', color: 'blue' })).toBe(true);
    expect(validate({ password: 'opaque' })).toBe(false);
    expect(validate({ color: 'green' })).toBe(false);
  });

  it.each([
    ['leaf?token=opaque1', 'leaf?token=opaque2'],
    [credential, 'sk-' + 'b'.repeat(24)],
  ])('keeps distinct resource IDs and relative references for %s', (first, second) => {
    const value = {
      $id: 'https://example.test/root',
      type: 'object',
      $defs: { a: { $id: first, type: 'string' }, b: { $id: second, type: 'number' } },
      properties: { a: { $ref: './' + first }, b: { $ref: './' + second } },
    };
    const safe = project(value);
    expect(safe.$defs.a.$id).not.toBe(safe.$defs.b.$id);
    expect(JSON.stringify(safe)).not.toContain(second);
    const validate = new Ajv().compile(safe);
    expect(validate({ a: 'ok', b: 2 })).toBe(true);
    expect(validate({ a: 1, b: 'wrong' })).toBe(false);
  });

  it.each(['$id', '$anchor', '$dynamicAnchor'])(
    'renames credential-shaped %s anchors',
    (keyword) => {
      const ref = '#' + credential;
      const value = {
        definitions: {
          reserved: { [keyword]: keyword === '$id' ? '#id' : 'id', type: 'string' },
          target: { [keyword]: keyword === '$id' ? ref : credential, type: 'number' },
        },
        type: 'object',
        properties: { alias: { $ref: ref } },
      };
      const validate = new Ajv({ strictSchema: false }).compile(project(value));
      expect(validate({ alias: 3 })).toBe(true);
      expect(validate({ alias: 'no' })).toBe(false);
    },
  );

  it.each(['#missing', '#/missing', '[REDACTED]'])(
    'protects possible local targets of an unresolved credential reference (%s)',
    ($ref) => {
      const value = {
        type: 'object',
        properties: { password: { $ref } },
        definitions: { target: constraint },
      };
      expect(project(value).definitions.target.type).toBe('string');
      const external = { ...value, properties: { password: { $ref: 'external.json' } } };
      expect(projectAssertionSchemas({ type: 'is-json', value: external }).value).toEqual(external);
    },
  );

  it.each(['#/examples/0', '#/examples/0#', '#/examples/0#/'])(
    'follows credential references in an annotation at %s',
    ($ref) => {
      const value = {
        $ref,
        examples: [{ type: 'object', properties: { password: { $ref: '#/default' } } }],
        default: { $ref: '#/$defs/field' },
        $defs: { field: { const: 'opaque' } },
      };
      expect(new Ajv().compile(value)({ password: 'opaque' })).toBe(true);
      const safe = project(value);
      expect(project(safe)).toEqual(safe);
      const validate = new Ajv().compile(safe);
      expect(validate({ password: '[REDACTED]' })).toBe(true);
      expect(validate({ password: 'opaque' })).toBe(false);
    },
  );

  it.each(['default', 'examples/0'])(
    'inherits an embedded $id along a pointer through %s',
    (path) => {
      const nested = { $id: 'nested/', properties: { item: { $ref: 'rule' } } };
      const value = {
        $id: 'https://example.test/root',
        type: 'object',
        definitions: { rule: { $id: 'nested/rule', const: 'opaque' } },
        ...(path === 'default' ? { default: nested } : { examples: [nested] }),
        properties: { password: { $ref: `#/${path}/properties/item` } },
      };
      expect(new Ajv().compile(value)({ password: 'opaque' })).toBe(true);
      expect(new Ajv().compile(project(value))({ password: '[REDACTED]' })).toBe(true);
    },
  );

  it.each(['rule', '#/extension/dbPassword/field'])(
    'keeps references into credential extension data (%s)',
    ($ref) => {
      const value = {
        extension: { dbPassword: { extra: 'opaque', field: { $id: 'rule', ...constraint } } },
        type: 'object',
        properties: { alias: { $ref } },
      };
      const validate = new Ajv({ strictSchema: false }).compile(project(value));
      expect(validate({ alias: '[REDACTED]' })).toBe(true);
      expect(validate({ alias: 'opaque' })).toBe(false);
    },
  );

  it('retains boolean reference targets but redacts unreferenced credential data', () => {
    const value = {
      type: 'object',
      default: { dbPassword: false, userToken: false },
      properties: {
        alias: { $ref: '#/default/dbPassword' },
        headers: { default: { allowed: false, password: 'opaque' } },
        item: { $ref: '#/properties/headers/default/allowed' },
      },
    };
    const safe = project(value);
    expect(safe.default).toEqual({ dbPassword: false, userToken: '[REDACTED]' });
    const validate = new Ajv().compile(safe);
    expect(validate({})).toBe(true);
    expect(validate({ alias: 'x' })).toBe(false);
    expect(validate({ item: 'x' })).toBe(false);
  });

  it('keeps Windows placeholders distinct in public literals and masks credential values', () => {
    const choices = ['%DATE%', '%CD%'];
    const sample = { cmd: choices[0], password: choices[1] };
    const value = {
      type: 'object',
      properties: {
        command: { enum: choices, default: choices[0] },
        nested: { enum: choices.map((cmd) => ({ cmd })) },
        password: { enum: choices },
      },
      examples: [sample, JSON.stringify(sample)],
    };
    const safe = project(value);
    expect(JSON.parse(project(JSON.stringify(value)))).toEqual(safe);
    expect(safe.properties.command).toEqual(value.properties.command);
    expect(safe.properties.nested).toEqual(value.properties.nested);
    expect(safe.properties.password.enum).toEqual(['[REDACTED]']);
    const masked = { ...sample, password: '[REDACTED]' };
    expect(safe.examples).toEqual([masked, JSON.stringify(masked)]);
    const validate = new Ajv().compile(safe);
    for (const command of choices) {
      expect(validate({ command, nested: { cmd: command } })).toBe(true);
    }
  });

  it('deduplicates masked enum values by JSON equality and redirects shifted pointers', () => {
    const value = {
      type: 'object',
      definitions: {
        sample: {
          enum: [
            { type: 'string', default: privateUrl },
            { default: 'https://example.test/?token=opaque2', type: 'string' },
            { type: 'integer' },
          ],
        },
      },
      properties: {
        word: { $ref: '#/definitions/sample/enum/1' },
        number: { $ref: '#/definitions/sample/enum/2' },
        data: {
          enum: [
            [{ id: 1, dbPassword: 'opaque1' }, 2],
            [{ dbPassword: 'opaque2', id: 1 }, 2],
            [2, { id: 1, dbPassword: 'opaque1' }],
          ],
        },
      },
    };
    const safe = project(value);
    expect(safe.definitions.sample.enum).toHaveLength(2);
    expect(safe.properties.data.enum).toHaveLength(2);
    const validate = new Ajv().compile(safe);
    expect(
      validate({ word: 'test', number: 7, data: [2, { id: 1, dbPassword: '[REDACTED]' }] }),
    ).toBe(true);
    expect(validate({ word: 7, number: 'test' })).toBe(false);
  });

  it('protects environment constraints through references and allOf', () => {
    const env = { DBPWD: 'opaque', SENTRY_DSN: 'opaque', GITHUB_KEY: 'opaque', PUBLIC_URL: 'ok' };
    const value = {
      definitions: {
        vars: {
          type: 'object',
          properties: {
            DBPWD: { const: 'opaque' },
            SENTRY_DSN: { $ref: '#/definitions/field' },
            GITHUB_KEY: { const: 'opaque' },
            PUBLIC_URL: { const: 'ok' },
          },
        },
        field: constraint,
      },
      type: 'object',
      properties: { env: { allOf: [{ $ref: '#/definitions/vars' }] } },
      examples: [{ env }],
    };
    const safe = project(value);
    expect(safe.examples[0].env.PUBLIC_URL).toBe('ok');
    expect(new Ajv().compile(value)({ env })).toBe(true);
    expect(new Ajv().compile(safe)(safe.examples[0])).toBe(true);
  });

  it.each([
    ['#vars', '#vars#'],
    ['#vars', '#vars#/'],
    ['#vars', '#%76ars'],
    ['#vars', '#%76ars#'],
    ['#%76ars', '#vars'],
    ['#vars#', '#vars'],
    ['#vars#/', '#vars'],
  ])('protects environment members through anchor %s and reference %s', ($id, $ref) => {
    const value = {
      $id: 'https://example.test/root',
      type: 'object',
      definitions: {
        vars: {
          $id,
          type: 'object',
          properties: { DBPWD: { const: 'opaque' }, PUBLIC: { const: 'ok' } },
        },
      },
      properties: { env: { $ref } },
    };
    const safe = project(value);
    expect(safe.definitions.vars.properties.PUBLIC.const).toBe('ok');
    expect(project(safe)).toEqual(safe);
    const validate = new Ajv().compile(safe);
    expect(validate({ env: { DBPWD: '[REDACTED]' } })).toBe(true);
    expect(validate({ env: { DBPWD: 'opaque' } })).toBe(false);
  });

  const itemRef = { $ref: '#/definitions/item' };
  const envItem = {
    type: 'object',
    required: ['DBPWD'],
    properties: { DBPWD: constraint, GITHUB_KEY: { const: 'opaque' }, PUBLIC: { const: 'ok' } },
  };

  it.each([
    { items: envItem },
    { items: itemRef },
    { items: [itemRef] },
    { items: [true], additionalItems: itemRef },
    { contains: itemRef },
    { prefixItems: [itemRef] },
    { unevaluatedItems: itemRef },
  ])('protects environment array constraints, samples and diagnostics (%j)', (rule) => {
    const prefix = 'additionalItems' in rule ? ['first'] : [];
    const example = (DBPWD: string) => ({
      env: [...prefix, { DBPWD, GITHUB_KEY: DBPWD, PUBLIC: 'ok' }],
    });
    const value = {
      ...(rule.items === envItem ? {} : { definitions: { item: envItem } }),
      type: 'object',
      properties: { env: { type: 'array', ...rule } },
      examples: [example('opaque')],
    };
    const ajv = 'prefixItems' in rule || 'unevaluatedItems' in rule ? new Ajv2020() : new Ajv();
    const live = ajv.compile(value);
    expect(live(value.examples[0])).toBe(true);
    expect(live(example('wrong'))).toBe(false);
    expect(sanitizeSchemaValidationMessage(ajv.errorsText(live.errors), value)).not.toContain(
      'opaque',
    );
    const safe = project(value);
    expect(safe.examples[0]).toEqual(example('[REDACTED]'));
    const validate = ajv.compile(safe);
    expect(validate(safe.examples[0])).toBe(true);
    expect(validate(value.examples[0])).toBe(false);
  });

  it('preserves sensitivity along pointers through environment arrays in literal data', () => {
    const value = {
      type: 'object',
      properties: { item: { $ref: '#/default/env/0/DBPWD' } },
      default: { env: [{ DBPWD: { $ref: '#/definitions/field' }, PUBLIC: 'ok' }] },
      definitions: { field: constraint },
    };
    expect(new Ajv().compile(value)({ item: 'opaque' })).toBe(true);
    const safe = project(value);
    expect(safe.default).toEqual(value.default);
    const validate = new Ajv().compile(safe);
    expect(validate({ item: '[REDACTED]' })).toBe(true);
    expect(validate({ item: 'opaque' })).toBe(false);
  });

  it.each(['default', 'examples', 'enum', 'const'])(
    'propagates sensitivity through a reference into an env item under %s',
    (keyword) => {
      const list = keyword === 'examples' || keyword === 'enum';
      const data = { DBPWD: { $ref: '#/definitions/field' }, PUBLIC: 'ok' };
      const value = {
        type: 'object',
        properties: {
          env: { type: 'array', items: itemRef },
          alias: { $ref: `#/definitions/item/${keyword}/${list ? '0/' : ''}DBPWD` },
        },
        definitions: { item: { [keyword]: list ? [data] : data }, field: constraint },
      };
      expect(new Ajv().compile(value)({ alias: 'opaque' })).toBe(true);
      const validate = new Ajv().compile(project(value));
      expect(validate({ alias: '[REDACTED]' })).toBe(true);
      expect(validate({ alias: 'opaque' })).toBe(false);
    },
  );

  it.each(['direct', 'definition'])(
    'protects env members when a pointer designates an entire %s literal or a nested schema',
    (location) => {
      const fields = {
        DBPWD: 'opaque',
        GITHUB_KEY: 'opaque',
        vendorPassword: 'opaque',
        PUBLIC: 'ok',
      };
      const data = [
        { ...fields, type: 'number' },
        { $id: 'item', ...fields, meta: { type: 'string' } },
      ];
      const direct = location === 'direct';
      const path = direct ? '#/default/env/' : '#/definitions/vars/examples/';
      const value = {
        type: 'object',
        ...(direct ? { default: { env: data } } : {}),
        definitions: {
          alias: { $ref: path + '0' },
          ...(direct ? {} : { vars: { examples: data } }),
        },
        properties: {
          alias: { $ref: path + '1/meta' },
          ...(direct ? {} : { env: { type: 'array', items: { $ref: '#/definitions/vars' } } }),
        },
      };
      const safe = project(value);
      const entries = direct ? safe.default!.env : safe.definitions.vars!.examples;
      for (const entry of entries) {
        expect(entry).toMatchObject({
          DBPWD: '[REDACTED]',
          GITHUB_KEY: '[REDACTED]',
          vendorPassword: '[REDACTED]',
          PUBLIC: 'ok',
        });
      }
      for (const schema of [value, safe]) {
        const validate = new Ajv().compile(schema);
        expect(validate({ alias: 'text' })).toBe(true);
        expect(validate({ alias: 1 })).toBe(false);
      }
      expect(data[0].DBPWD).toBe('opaque');
    },
  );

  it('checks host literals, nested credentials and duplicate JSON members before restoring text', () => {
    const formatted = '{ "label": "two words" }';
    const nested = '[{"password":"opaque","password":"[REDACTED]"}]';
    const data = { apiHost: credential, users: [{ userToken: 'opaque', token_count: 7 }] };
    const safe = project({ const: data, examples: [JSON.stringify(data), nested, formatted] });
    expect(safe.const).toEqual({
      apiHost: '[REDACTED]',
      users: [{ userToken: '[REDACTED]', token_count: 7 }],
    });
    expect(JSON.parse(safe.examples[0])).toEqual(safe.const);
    expect(JSON.parse(safe.examples[1])).toEqual([{ password: '[REDACTED]' }]);
    expect(safe.examples[2]).toBe(formatted);
  });

  it.each(['dependencies', 'dependentRequired'])(
    'removes URL credentials from %s diagnostics',
    (keyword) => {
      const value = { type: 'object', [keyword]: { flag: [privateUrl] } };
      const safe = project(value);
      const error = `data must have property ${privateUrl} when property flag is present`;
      for (const schema of [value, safe]) {
        expect(sanitizeSchemaValidationMessage(error, schema)).not.toContain('opaque');
      }
    },
  );

  it.each([credential, privateUrl])(
    'masks credential-shaped patterns in ordinary fields and errors (%s)',
    (pattern) => {
      const value = { type: 'string', pattern };
      const safe = project(value);
      expect(new Ajv().compile(safe)('[REDACTED]')).toBe(true);
      expect(
        sanitizeSchemaValidationMessage(`data must match pattern "${pattern}"`, value),
      ).not.toContain(pattern);
    },
  );
});

describe('sanitizeConfigForOutput', () => {
  const assertionSchema = {
    type: 'object',
    properties: {
      token: { $ref: '#/definitions/token' },
      password: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      nested: {
        type: 'array',
        items: { type: 'object', properties: { apiKey: { type: 'string' } } },
      },
      secret: false,
    },
    definitions: { token: { type: 'string', minLength: 1 } },
    required: ['token', 'password'],
    additionalProperties: false,
  };

  it.each(['is-json', 'not-is-json', 'contains-json', 'not-contains-json'] as const)(
    'preserves %s schema definitions at each config test location',
    (type) => {
      const test = { assert: [{ type, value: assertionSchema }] };
      const config = {
        tests: [test],
        defaultTest: test,
        scenarios: [{ config: [test], tests: [test] }],
      };
      const output = sanitizeConfigForOutput(config);
      expect(output).toEqual(config);
      expect(config.tests[0].assert[0].value).toBe(assertionSchema);
      const projected = (output.tests as typeof config.tests)[0].assert[0].value;
      const validate = new Ajv().compile(projected);
      expect(
        validate({ token: 'public', password: 'example', nested: [{ apiKey: 'sample' }] }),
      ).toBe(true);
      expect(validate({ token: 5, password: 'example' })).toBe(false);
      expect(validate({ token: 'public', password: 'example', secret: 'unexpected' })).toBe(false);
    },
  );

  it('preserves JSON string schemas and schemas in assertion sets', () => {
    const config = {
      tests: [
        {
          assert: [
            {
              type: 'assert-set' as const,
              assert: [{ type: 'is-json' as const, value: JSON.stringify(assertionSchema) }],
            },
          ],
        },
      ],
    };
    expect(sanitizeConfigForOutput(config)).toEqual(config);
  });

  it('preserves schema maps, dependencies, tuples and conditional subschemas', () => {
    const schema = {
      $defs: { token: { type: 'string' } },
      patternProperties: { password: { type: 'string' } },
      dependentSchemas: { token: { properties: { password: { type: 'string' } } } },
      dependencies: { token: ['password'] },
      dependentRequired: { token: ['password'] },
      allOf: [
        {
          if: { properties: { token: { type: 'string' } } },
          // biome-ignore lint/suspicious/noThenProperty: `then` is a JSON Schema keyword, not a promise callback.
          then: { not: false },
        },
      ],
      items: [{ properties: { apiKey: true } }],
      prefixItems: [{ properties: { token: false } }],
      additionalProperties: { properties: { secret: { type: 'string' } } },
    };
    const config = { tests: [{ assert: [{ type: 'is-json' as const, value: schema }] }] };
    expect(sanitizeConfigForOutput(config)).toEqual(config);
  });

  it('keeps operational credentials and literal schema credentials redacted', () => {
    const schema = {
      type: 'object',
      properties: {
        password: { type: 'string', default: 'private-default', enum: ['private-enum'] },
        apiKey: { type: 'string', const: 'private-const', examples: ['private-example'] },
        data: { default: { apiKey: 'private-data-key', label: 'public' } },
      },
      apiKey: 'private-extension',
    };
    const config = {
      env: { API_KEY: 'private-env' },
      providers: [{ id: 'echo', config: { apiKey: 'private-provider' } }],
      tests: [
        {
          vars: { password: 'private-var' },
          assert: [{ type: 'is-json' as const, value: schema }],
        },
      ],
    };
    const output = sanitizeConfigForOutput(config);
    expect(JSON.stringify(output)).not.toContain('private-');
    const projected = (output.tests as typeof config.tests)[0].assert[0].value;
    expect(projected.properties.password).toEqual({
      type: 'string',
      default: '[REDACTED]',
      enum: ['[REDACTED]'],
    });
    expect(projected.properties.data.default.label).toBe('public');
    expect(config.tests[0].assert[0].value).toBe(schema);
    expect(schema.properties.password.default).toBe('private-default');
  });

  it('does not exempt arbitrary assertion data or malformed schema property values', () => {
    const value = { properties: { password: 'private-value' } };
    const config = {
      tests: [
        {
          assert: [
            { type: 'is-json' as const, value },
            { type: 'equals' as const, value },
          ],
        },
      ],
    };
    expect(JSON.stringify(sanitizeConfigForOutput(config))).not.toContain('private-value');
  });

  it('retains ordinary property and definition constraints', () => {
    const schema = {
      type: 'object',
      definitions: { key: { enum: ['id', 'name'] } },
      properties: {
        key: { type: 'number', const: 7 },
        sortField: { $ref: '#/definitions/key' },
        sortDirection: { enum: ['first', 'second'] },
      },
      required: ['key', 'sortField', 'sortDirection'],
    };
    const config = { tests: [{ assert: [{ type: 'is-json' as const, value: schema }] }] };
    const output = sanitizeConfigForOutput(config);
    expect(output).toEqual(config);
    const projected = (output.tests as typeof config.tests)[0].assert[0].value;
    const validate = new Ajv().compile(projected);
    expect(validate({ key: 7, sortField: 'id', sortDirection: 'first' })).toBe(true);
    expect(validate({ key: 8, sortField: 'id', sortDirection: 'first' })).toBe(false);
    expect(validate({ key: 7, sortField: 'other', sortDirection: 'first' })).toBe(false);
  });

  it.each([false, true])(
    'redacts schema credential literals without invalid enums (JSON: %s)',
    (json) => {
      const schema = {
        type: 'object',
        properties: {
          password: {
            type: 'string',
            pattern: '^private-password$',
            enum: ['private-password', 'private-alternative'],
            title: 'private-title',
            description: 'private-description',
          },
          headers: {
            type: 'object',
            default: { 'X-Custom': 'private-header-default' },
            const: { 'X-Custom': 'private-header-const' },
            enum: [{ 'X-Custom': 'private-one' }, { 'X-Custom': 'private-two' }],
            examples: [{ 'X-Custom': 'private-example' }],
          },
          publicField: { type: 'string', pattern: '^ordinary$' },
          dbPassword: { enum: ['private-password'] },
          userToken: {
            type: 'integer',
            minimum: 354621,
            maximum: 354621,
            default: 'private-token',
          },
        },
      };
      const value = json ? JSON.stringify(schema) : schema;
      const config = { tests: [{ assert: [{ type: 'is-json' as const, value }] }] };
      const original = structuredClone(config);
      const output = sanitizeConfigForOutput(config);
      expect(JSON.stringify(output)).not.toContain('private-');
      const projectedValue = (output.tests as typeof config.tests)[0].assert[0].value;
      const projected =
        typeof projectedValue === 'string' ? JSON.parse(projectedValue) : projectedValue;
      expect(projected.properties.userToken).toEqual({ type: 'integer', default: '[REDACTED]' });
      expect(projected.properties.password.enum).toEqual(['[REDACTED]']);
      expect(projected.properties.headers.enum).toEqual(['[REDACTED]']);
      expect(new RegExp(projected.properties.password.pattern).test('R')).toBe(false);
      expect(projected.properties.publicField).toEqual(schema.properties.publicField);
      const validate = new Ajv().compile(projected);
      expect(validate({ publicField: 'ordinary' })).toBe(true);
      expect(validate({ publicField: 'other' })).toBe(false);
      expect(validate({ password: 'private-password' })).toBe(false);
      expect(config).toEqual(original);
    },
  );

  it('redacts referenced credential constraints across cycles without resolving external references', () => {
    const schema = {
      $defs: {
        field: { $ref: '#/$defs/a~1b' },
        'a/b': { default: 'private-default', anyOf: [{ $ref: '#/$defs/field' }] },
        public: { default: 'ordinary' },
        nested: {
          $id: 'child.json',
          $defs: { public: { $id: '#field', const: 'private-nested' } },
          properties: { token: { $ref: '#field' } },
        },
      },
      properties: { apiKey: { $ref: '#/$defs/field' }, token: { $ref: 'public.json' } },
    };
    const config = { tests: [{ assert: [{ type: 'is-json' as const, value: schema }] }] };
    const projected = (sanitizeConfigForOutput(config).tests as typeof config.tests)[0].assert[0]
      .value;
    expect(projected.$defs['a/b'].default).toBe('[REDACTED]');
    expect(projected.$defs.public.default).toBe('ordinary');
    expect(projected.$defs.nested.$defs.public.const).toBe('[REDACTED]');
    expect(projected.properties).toEqual(schema.properties);
  });

  it.each([
    ['valid', 'tail'],
    ['malformed', '\n%zz'],
    ['non-UTF-8', 'token%3Dopaque%FF'],
  ])('keeps a long %s URL alias equivalent to its escaped pointer', (_, tail) => {
    const name = `https://example.test/${'u://'.repeat(2048)}${tail}?token=opaque`;
    const escaped = encodeURIComponent(name.replace(/~/g, '~0').replace(/\//g, '~1'));
    const value = {
      type: 'object',
      $defs: { [name]: { type: 'number' } },
      properties: {
        alias: { $ref: '#/$defs/' + name },
        escaped: { $ref: '#/$defs/' + escaped },
      },
    };
    const safe = projectAssertionSchemas({ type: 'is-json', value }).value;
    expect(JSON.stringify(safe)).not.toContain('opaque');
    expect(safe.properties.alias.$ref).toBe(safe.properties.escaped.$ref);
    expect(projectAssertionSchemas({ type: 'is-json', value: safe }).value).toEqual(safe);
    const validate = new Ajv().compile(safe);
    expect(validate({ alias: 1, escaped: 2 })).toBe(true);
    expect(validate({ alias: 'wrong' })).toBe(false);
  });

  it.each(['#/', '#%2F'])('treats the whole %s fragment as the resource', ($ref) => {
    const value = { '': true, const: 'opaque', properties: { password: { $ref } } };
    const safe = projectAssertionSchemas({ type: 'is-json', value });
    expect(safe.value.const).toBe('[REDACTED]');
    expect(projectAssertionSchemas(safe)).toEqual(safe);
  });

  it.each(['#', '#/'])('preserves a literal URL key ending in %s during lookup', (suffix) => {
    const url = 'https://example.test/line\nbreak';
    const value = {
      type: 'object',
      $defs: { [url]: { const: 'ordinary' }, [url + suffix]: { const: 'opaque' } },
      properties: { password: { $ref: '#/$defs/' + url + suffix } },
    };
    const safe = projectAssertionSchemas({ type: 'is-json', value });
    expect(JSON.stringify(safe)).not.toContain('opaque');
    expect(safe.value.$defs[url]).toEqual(value.$defs[url]);
    expect(projectAssertionSchemas(safe)).toEqual(safe);
    const validate = new Ajv().compile(safe.value);
    expect(validate({ password: '[REDACTED]' })).toBe(true);
    expect(validate({ password: 'ordinary' })).toBe(false);
  });

  it('decodes an escaped percent sign once and preserves valid Unicode keys', () => {
    const name = '%41🧪#';
    const value = {
      type: 'object',
      $defs: { [name]: { type: 'number' }, 'A🧪#': { type: 'string' } },
      properties: { alias: { $ref: '#' + encodeURIComponent('/$defs/' + name) } },
    };
    const safe = projectAssertionSchemas({ type: 'is-json', value }).value;
    expect(safe.$defs).toEqual(value.$defs);
    const validate = new Ajv().compile(safe);
    expect(validate({ alias: 1 })).toBe(true);
    expect(validate({ alias: 'wrong' })).toBe(false);
  });

  it('safely renames a pattern containing an escaped lone surrogate and its pointer', () => {
    const pattern = String.raw`^doc\uD800\?token=opaque$`;
    const value = {
      type: 'object',
      patternProperties: { [pattern]: { type: 'number' } },
      properties: { alias: { $ref: '#/patternProperties/' + encodeURIComponent(pattern) } },
    };
    const safe = projectAssertionSchemas({ type: 'is-json', value }).value;
    expect(JSON.stringify(safe)).not.toContain('opaque');
    const validate = new Ajv().compile(safe);
    expect(validate({ alias: 1 })).toBe(true);
    expect(validate({ alias: 'wrong' })).toBe(false);
  });

  it('updates name lists and local pointers when URL names collide', () => {
    const authored = 'https://example.test/data?token=private-value';
    const existing = 'https://example.test/data?token=%5BREDACTED%5D';
    const schema = {
      definitions: { [authored]: { type: 'string' }, [existing]: { type: 'number' } },
      type: 'object',
      properties: {
        [authored]: { $ref: '#/definitions/https:~1~1example.test~1data?token=private-value' },
        [existing]: { type: 'number' },
        alias: { $ref: `#/definitions/${authored}` },
        escaped: { $ref: '#/definitions/https%3A~1~1example.test~1data%3Ftoken%3Dprivate-value' },
      },
      required: [authored],
      dependencies: { alias: [authored] },
    };
    const config = { tests: [{ assert: [{ type: 'is-json' as const, value: schema }] }] };
    const projected = (sanitizeConfigForOutput(config).tests as typeof config.tests)[0].assert[0]
      .value;
    expect(JSON.stringify(projected)).not.toContain('private-value');
    const [renamed] = projected.required;
    expect(renamed).not.toBe(existing);
    expect(projected.dependencies.alias).toEqual([renamed]);
    const validate = new Ajv().compile(projected);
    expect(validate({ [existing]: 1 })).toBe(false);
    expect(validate({ [renamed]: 'ok', alias: 'ok' })).toBe(true);
    expect(validate({ [renamed]: 1 })).toBe(false);
  });

  it('reserves existing schema map names when URL redaction changes another name', () => {
    const authored = 'https://example.com/?token=private-value';
    const existing = 'https://example.com/?token=%5BREDACTED%5D';
    const schema = {
      type: 'object',
      properties: { [authored]: { type: 'string' }, [existing]: { type: 'integer' } },
      required: [existing],
    };
    const config = { tests: [{ assert: [{ type: 'is-json' as const, value: schema }] }] };
    const output = sanitizeConfigForOutput(config);
    const projected = (output.tests as typeof config.tests)[0].assert[0].value;
    expect(projected.properties).toEqual({
      [existing]: { type: 'integer' },
      [`${existing}#1`]: { type: 'string' },
    });
    expect(JSON.stringify(projected)).not.toContain('private-value');
    const validate = new Ajv().compile(projected);
    expect(validate({ [existing]: 7 })).toBe(true);
    expect(validate({ [existing]: 'wrong' })).toBe(false);
    expect(schema.properties[authored]).toEqual({ type: 'string' });
  });

  it('redacts credentials on saved provider endpoints and preserves public resource URLs', () => {
    const resourceUrl = 'https://gateway.example/resources/2e163f4d-28e2-4f84-b6d2-05e13058d6aa';
    const settings = (address: string, user: string) => ({
      providers: [
        {
          id: 'http',
          config: {
            gatewayUrl: address,
            api_host: address,
            endpoint: address,
            url: 'https://' + user + '@example.com/api',
            originUrl: 'https://:@example.com/api',
            resourceUrl,
          },
        },
      ],
      env: { MONGODB_URI: address, HTTPS_PROXY: address, CALLBACK_URL: resourceUrl },
    });
    const config = settings('gateway.example?token=short', 'user');
    expect(sanitizeConfigForOutput(config)).toEqual(settings('[REDACTED]', '***:***'));
  });

  it('protects subprocess credentials in nested MCP settings and keeps public environment values (#10628)', () => {
    const names = [
      'PFX',
      'GITHUB_TOKEN',
      'STRIPE_SECRET_KEY',
      'PGPASSWORD',
      'MY_SERVICE_SECRET',
      'DB_PASSWD',
      'OPENAI_API_KEY',
      'SIGNING_PASSPHRASE',
      'github_token',
      'Database_Password',
      '_GITHUB_TOKEN',
      'AWS_SECRETKEY',
      'GCP_PRIVATEKEY',
      'APP_ENCRYPTIONKEY',
      'VENDOR_CERTKEY',
      'SVC_SIGNINGKEY',
      'DBPWD',
      'DATABASEDSN',
      'MLFLOW_BASIC_AUTH',
      'NPM_CONFIG__AUTH',
    ];
    const publicEnv = {
      MAX_TOKENS: '4096',
      RETRY_KEYS: '2',
      PORTKEY_API_BASE_URL: 'https://api.portkey.ai/v1',
      MONKEY: 'ordinary',
      WATSONX_AI_AUTH_TYPE: 'iam',
      OAUTH_SCOPE: 'read',
      maxTokens: '42',
      tokenCount: '3',
      keyName: 'info',
      cacheKey: 'lookup',
    };
    const variables = (value: string) => ({
      ...publicEnv,
      ...Object.fromEntries(names.map((name) => [name, value])),
    });
    const settings = (env: Record<string, string>) => ({
      providers: [
        {
          id: 'openai:agents-api',
          config: { github_token: 'ordinary field', mcp: { servers: [{ command: 'tool', env }] } },
        },
      ],
    });
    const config = settings(variables('short'));
    expect(sanitizeConfigForOutput(config)).toEqual(settings(variables('[REDACTED]')));
    expect(config.providers[0].config.mcp.servers[0].env.GITHUB_TOKEN).toBe('short');
  });

  it.each([
    { prompts: 'literal', providers: { id: 'echo', text: 'alias', prompts: ['selector'] } },
    { prompts: ['literal'], providers: [{ id: 'echo', prompts: ['selector'] }] },
    { prompts: { literal: 'public' }, providers: [{ echo: { prompts: ['selector'] } }] },
    {
      prompts: [{ raw: 'literal', label: 'public' }],
      providers: [{ id: () => 'echo', callApi: vi.fn(), prompts: ['selector'] }],
    },
  ])('hides the configured prompt source and its selectors together: $prompts', (sources) => {
    const input = {
      ...(sources as Parameters<typeof sanitizeConfigForOutput>[0]),
      metadata: { prompts: ['public note'] },
      providerPromptMap: { echo: ['mapped selector'] },
    };
    const original = JSON.stringify(input);
    const stripped = sanitizeConfigForOutput(input, { shouldStripPromptText: true });
    expect(stripped).not.toHaveProperty('prompts');
    expect(stripped).not.toHaveProperty('providerPromptMap');
    expect(JSON.stringify(stripped.providers)).not.toContain('selector');
    expect(stripped.metadata).toEqual({ prompts: ['public note'] });
    expect(sanitizeConfigForOutput(input)).toEqual(JSON.parse(original));
    expect(JSON.stringify(input)).toBe(original);
  });

  it.each([true, false])(
    'projects live grading maps before output serialization (strip: %s)',
    (strip) => {
      const callApi = vi.fn();
      const graders = gradingProvidersByRole((role) => ({
        id: () => role,
        callApi,
        prompts: [role + ' selector'],
        config: { prompts: [role + ' payload'] },
      }));
      const target = {
        id: 'echo',
        prompts: ['target selector'],
        config: { prompts: ['target payload'] },
      };
      const test = {
        provider: target,
        options: { provider: graders },
        metadata: { prompts: ['ordinary note'] },
        assert: [
          { type: 'assert-set' as const, assert: [{ type: 'equals' as const, provider: graders }] },
        ],
      };
      const config = {
        tests: [test],
        defaultTest: test,
        scenarios: [{ config: [test], tests: [test] }],
      };
      const before = JSON.stringify(config);
      const expected = gradingProvidersByRole((role) => ({
        config: { prompts: [role + ' payload'] },
        ...(!strip && { prompts: [role + ' selector'] }),
      }));
      const saved = {
        provider: strip ? { id: 'echo', config: { prompts: ['target payload'] } } : target,
        options: { provider: expected },
        metadata: { prompts: ['ordinary note'] },
        assert: [{ type: 'assert-set', assert: [{ type: 'equals', provider: expected }] }],
      };
      expect(sanitizeConfigForOutput(config, { shouldStripPromptText: strip })).toEqual({
        tests: [saved],
        defaultTest: saved,
        scenarios: [{ config: [saved], tests: [saved] }],
      });
      expect(JSON.stringify(config)).toBe(before);
      expect(graders.text.id()).toBe('text');
      expect(callApi).not.toHaveBeenCalled();
    },
  );

  it.each([{ text: { config: {} } }, { text: '' }, { text: undefined }])(
    'strips selectors from serialized provider options with an unusable text role $text',
    (fields) => {
      const provider = {
        ...fields,
        label: 'judge',
        prompts: ['selector'],
        config: { prompts: ['payload'] },
      };
      const output = sanitizeConfigForOutput(
        { defaultTest: { options: { provider } } },
        { shouldStripPromptText: true },
      );
      expect(output.defaultTest).toEqual({
        options: { provider: { ...fields, label: 'judge', config: { prompts: ['payload'] } } },
      });
    },
  );

  it('preserves application prompts on serialized provider options without selectors', () => {
    const provider = { label: 'grader', config: { prompts: ['ordinary application payload'] } };
    // A persisted runtime provider can have no id after its method is serialized away.
    const config = { defaultTest: { options: { provider } } } as Parameters<
      typeof sanitizeConfigForOutput
    >[0];
    const output = sanitizeConfigForOutput(config, { shouldStripPromptText: true });
    expect(output.defaultTest).toEqual({ options: { provider } });
    expect(config.defaultTest).toEqual({ options: { provider } });
  });

  it('preserves the local replay directory even when it resembles an opaque token', () => {
    const basePath = `/home/${'nested/'.repeat(15)}project`;
    expect(sanitizeConfigForOutput({ basePath }).basePath).toBe(basePath);
  });

  it.each([false, true])(
    'preserves imported provider origins in every test location (strip metadata: %s)',
    (stripMetadata) => {
      const root = `/home/${'nested/'.repeat(15)}project/`;
      const imported = (file: string) => ({
        provider: 'python:provider.py',
        metadata: { note: 'private-note', __promptfoo: { providerBasePath: root + file } },
      });
      const config = {
        tests: [imported('tests')],
        defaultTest: imported('default'),
        scenarios: [{ config: [imported('config')], tests: [imported('scenario')] }],
      };
      const output = sanitizeConfigForOutput(config, { shouldStripMetadata: stripMetadata });
      const expected = (file: string) => ({
        provider: 'python:provider.py',
        metadata: {
          ...(!stripMetadata && { note: 'private-note' }),
          __promptfoo: { providerBasePath: root + file },
        },
      });
      expect(output.tests).toEqual([expected('tests')]);
      expect(output.defaultTest).toEqual(expected('default'));
      expect(output.scenarios).toEqual([
        { config: [expected('config')], tests: [expected('scenario')] },
      ]);
      expect(config.tests[0].metadata.note).toBe('private-note');
    },
  );

  it('keeps redaction and remote safety for untrusted origin metadata', () => {
    const secret = `sk-${'a'.repeat(32)}`;
    const remotePath = `/home/${'nested/'.repeat(15)}remote`;
    const config = {
      tests: [
        { metadata: { apiKey: secret, __promptfoo: { providerBasePath: secret } } },
        {
          vars: { input: 'private' },
          providerOutput: 'recorded',
          metadata: {
            note: 'private',
            __promptfoo: { remote: true, providerBasePath: remotePath },
          },
        },
      ],
    };
    const output = sanitizeConfigForOutput(config);
    expect(JSON.stringify(output)).not.toContain(secret);
    expect(JSON.stringify(output)).not.toContain(remotePath);
    const stripped = sanitizeConfigForOutput(config, {
      shouldStripMetadata: true,
      shouldStripResponseOutput: true,
      shouldStripTestVars: true,
    });
    expect(Array.isArray(stripped.tests) && stripped.tests[1]).toEqual({
      metadata: { __promptfoo: { remote: true } },
    });
  });

  it('keeps distinct URL map entries when their redacted keys collide', () => {
    const redacted = 'https://example.com/?token=%5BREDACTED%5D';
    const values = {
      'https://example.com/?token=first-private-value': 'first',
      'https://example.com/?token=second-private-value': 'second',
      [redacted]: 'original',
      [redacted + '#1']: 'original-fragment',
    };
    const output = sanitizeObject(values, { sanitizeUrls: true });
    expect(Object.values(output).sort()).toEqual(Object.values(values).sort());
    expect(output[redacted]).toBe('original');
    expect(output[redacted + '#1']).toBe('original-fragment');
    expect(JSON.stringify(output)).not.toContain('private-value');
  });

  it.each([
    [
      'https://alice:first-private-value@gw.example',
      'https://alice:second-private-value@gw.example',
    ],
    ['http://a b?apiKey=first-private-value', 'http://c d?apiKey=second-private-value'],
  ])('keeps colliding userinfo or malformed URL keys: %s', (a, b) => {
    const output = sanitizeConfigForOutput({
      providers: [{ [a]: { label: 'first' }, [b]: { label: 'second' } }],
    });
    expect(Array.isArray(output.providers) && Object.values(output.providers[0])).toEqual([
      { label: 'first' },
      { label: 'second' },
    ]);
    expect(JSON.stringify(output)).not.toContain('private-value');
  });

  it.each([
    ['shouldStripTestVars', 'vars'],
    ['shouldStripResponseOutput', 'providerOutput'],
  ] as const)(
    'applies %s to every test location while retaining other replay fields',
    (flag, field) => {
      const test = {
        vars: { input: 'test vars' },
        metadata: { note: 'metadata', __promptfoo: { remote: true } },
        providerOutput: 'recorded output',
        assert: [{ type: 'equals' as const, value: 'answer' }],
      };
      const config = {
        tests: [test],
        defaultTest: test,
        scenarios: [{ config: [test], tests: [test] }],
      };
      const before = structuredClone(config);
      const { [field]: _omitted, ...expected } = test;
      expect(sanitizeConfigForOutput(config, { [flag]: true })).toEqual({
        tests: [expected],
        defaultTest: expected,
        scenarios: [{ config: [expected], tests: [expected] }],
      });
      expect(config).toEqual(before);
    },
  );

  it.each(['https', 'http', 'ws', 'wss'])(
    'redacts credentials in %s provider IDs and map keys without changing safe IDs',
    (scheme) => {
      const url = `${scheme}://gateway.example/v1?tenantClientSecret=short-value`;
      const safeUrl = 'HTTPS://Safe.Example/v1?oauth=true&useSession=false&sameSiteCookie=lax';
      const config = { providers: [url, { id: url }, { [url]: {} }, { id: safeUrl }] };
      const output = sanitizeConfigForOutput(config);
      expect(output.providers).toEqual([
        `${scheme}://gateway.example/v1?tenantClientSecret=%5BREDACTED%5D`,
        { id: `${scheme}://gateway.example/v1?tenantClientSecret=%5BREDACTED%5D` },
        { [`${scheme}://gateway.example/v1?tenantClientSecret=%5BREDACTED%5D`]: {} },
        { id: safeUrl },
      ]);
      expect(config.providers[0]).toBe(url);
    },
  );
});

describe('sanitizeTracingConfigForPersistence', () => {
  it('handles cyclic credential environment references without looping', () => {
    const config = {
      env: {
        TEMPO_READER: '{{ env.TEMPO_SOURCE }}',
        TEMPO_SOURCE: '{{ env.TEMPO_READER }}',
      },
      tracing: {
        enabled: true,
        provider: {
          id: 'tempo' as const,
          endpoint: 'https://tempo.example.com',
          auth: { token: '{{ env.TEMPO_READER }}' },
        },
      },
    };

    expect(sanitizeTracingConfigForPersistence(config).env).toEqual(config.env);
  });
});

describe('sanitizeObject', () => {
  it('preserves own __proto__ data while redacting nested credentials', () => {
    const input = JSON.parse(
      '{"__proto__":{"path":"example.invalid/fixture","password":"fixture-private-value"}}',
    );
    const output = sanitizeObject(input);
    expect(Object.hasOwn(output, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    expect(output.path).toBeUndefined();
    expect(JSON.parse(JSON.stringify(output))).toEqual(
      JSON.parse('{"__proto__":{"path":"example.invalid/fixture","password":"[REDACTED]"}}'),
    );
    expect(input.__proto__.password).toBe('fixture-private-value');
  });

  describe('environment variable maps', () => {
    it.each([
      'HTTPS://GW.Example.COM/v1',
      'https://gw.example/v1?design=blue&assignment=a1',
      '127.0.0.1:11434',
      '{{ env.GATEWAY_URL }}',
    ])('preserves non-secret URL field %s without warnings', (value) => {
      const consoleWarnSpy = captureWarnings();
      const input = { apiBaseUrl: value, env: { OLLAMA_BASE_URL: value } };
      expect(sanitizeObject(input)).toEqual(input);
      expect(consoleWarnSpy).not.toHaveBeenCalled();
    });

    it('redacts JSON-shaped URL values', () => {
      const data = { baseUrl: 'https://gw.example/v1', api_key: 'short-secret' };
      const value = JSON.stringify(data);
      const result = sanitizeObject({ url: value, apiBaseUrl: value, env: { GATEWAY_URL: value } });
      for (const sanitized of [result.url, result.apiBaseUrl, result.env.GATEWAY_URL]) {
        expect(JSON.parse(sanitized)).toEqual({ ...data, api_key: '[REDACTED]' });
      }
    });
  });

  describe('primitives and basic types', () => {
    it.each([null, undefined, false, 0, ''])('preserves falsy value %s', (value) => {
      expect(sanitizeObject(value)).toBe(value);
    });

    it('redacts a JSON-encoded secret string', () => {
      const secret = 'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890';
      expect(sanitizeObject(JSON.stringify(secret))).toBe('"[REDACTED]"');
    });

    it('bounds nested JSON-encoded string sanitization', () => {
      const nested = Array.from({ length: 10 }, () => '"').reduce(
        (value) => JSON.stringify(value),
        'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890',
      );
      const sanitized = sanitizeObject(nested, { maxDepth: 3 });
      expect(sanitized).not.toContain('sk-proj-');
      expect(sanitized).toContain('[REDACTED]');
    });

    it('should return invalid JSON strings unchanged', () => {
      const invalidJson = '{invalid json}';
      expect(sanitizeObject(invalidJson)).toBe(invalidJson);
    });
  });

  it('sanitizes frozen cycles, shared objects and nested errors without modifying the input', () => {
    const shared: Record<string, unknown> = { password: 'private', error: new Error('failed') };
    shared.self = shared;
    Object.freeze(shared);
    const sanitized = {
      password: '[REDACTED]',
      error: { name: 'Error', message: 'failed' },
      self: '[Circular]',
    };
    expect(sanitizeObject([shared, shared])).toEqual([sanitized, sanitized]);
    expect(shared.self).toBe(shared);
  });

  it('redacts credentials at the depth limit and truncates deeper objects', () => {
    const leaf = { token: 'outer', child: { name: 'public', token: 'inner' } };
    const input = { a: { b: { c: { d: leaf } } } };
    expect(sanitizeObject(input).a.b.c.d).toEqual({ token: '[REDACTED]', child: '[...]' });
    const full = sanitizeObject(input, { maxDepth: Number.POSITIVE_INFINITY });
    expect(full.a.b.c.d.child).toEqual({ name: 'public', token: '[REDACTED]' });
  });

  it('keeps secrets out of the fallback for a non-serializable value', () => {
    const result = sanitizeObject({ bigNum: BigInt(9007199254740991), password: 'private' });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('fails closed and reports the context when a getter throws', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const input = {
      password: 'private',
      get broken() {
        throw new Error('Getter failed with private credentials');
      },
    };
    expect(sanitizeObject(input, { context: 'provider config' })).toBe('[REDACTED]');
    expect(consoleErrorSpy).toHaveBeenCalledWith('Error sanitizing provider config');
    expect(() => sanitizeObject(input, { throwOnError: true })).toThrow('Getter failed');
  });

  describe('provider endpoint and request fields', () => {
    it.each([
      'gateway.example:8443',
      'gateway.example/path',
      'gateway.example/path/',
      'https://api.azure.com',
      'https://api.azure.com/',
      'http://gateway.example:8080',
    ])('preserves apiHost formatting for %s', (apiHost) => {
      expect(sanitizeObject({ apiHost })).toEqual({ apiHost });
    });

    it.each([
      [
        'fixture-user-secret:@gateway.example/auth-supersecretvalue123',
        '***:***@gateway.example/%5BREDACTED%5D',
      ],
      ['gateway.example/auth/opaquegateway7294', 'gateway.example/auth/%5BREDACTED%5D'],
      ['gateway-user:gateway-password@gateway.example', '***:***@gateway.example'],
    ])('redacts credentials in gateway fields for %s', (host, safeHost) => {
      const fields = (apiHost: string, key: string) => {
        const url = `https://${apiHost}/v1?key=${key}`;
        return {
          apiHost,
          apiBaseUrl: url,
          server_url: url,
          env: { OPENAI_API_HOST: apiHost, OPENAI_API_BASE_URL: url, OPENAI_BASE_URL: url },
        };
      };
      const config = fields(host, 's3cr3t');
      expect(sanitizeObject(config)).toEqual(fields(safeHost, '%5BREDACTED%5D'));
      expect(config.apiHost).toBe(host);
    });

    it.each(['/auth/proxy/v1', '/token/count/v1', '/auth/configuration/v1'])(
      'preserves ordinary route %s',
      (path) => {
        const endpoint = 'https://gateway.example' + path;
        expect(sanitizeObject({ apiBaseUrl: endpoint, apiHost: endpoint })).toEqual({
          apiBaseUrl: endpoint,
          apiHost: endpoint,
        });
      },
    );

    it('redacts credential path values even when adjacent URL escapes are malformed', () => {
      expect(sanitizeUrlForLogging('https://gateway.example/auth/opaque%ZZ')).not.toContain(
        'opaque',
      );
      expect(
        sanitizeUrlForLogging('https://gateway.example/%ZZ/auth-supersecretvalue123'),
      ).not.toContain('supersecretvalue123');
    });

    it('preserves public headers and credential references while scrubbing literal credentials', () => {
      const headers = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-token',
        'X-Opaque': 'short',
        'X-Tenant-Id': 'Bearer tiny',
        'X-Gateway-Auth': 'opaque-gateway-7294',
        'X-Scope-OrgID': 'tenant-a',
        'X-Trace-Reader': '{{ env.TRACE_READER_KEY }}',
      };
      expect(sanitizeObject({ headers }).headers).toEqual({
        'Content-Type': 'application/json',
        Authorization: '[REDACTED]',
        'X-Opaque': '[REDACTED]',
        'X-Tenant-Id': '[REDACTED]',
        'X-Gateway-Auth': '[REDACTED]',
        'X-Scope-OrgID': 'tenant-a',
        'X-Trace-Reader': '{{ env.TRACE_READER_KEY }}',
      });
    });

    it('should not collapse multiline key-value diagnostic text into one form field', () => {
      const text = 'token=short-value\nowner=user@example.com\n';

      expect(sanitizeObject(text)).toBe(text);
    });

    it('should not URL-encode prose strings that happen to contain "="', () => {
      // Regression: previously, any string containing `=` was parsed by
      // URLSearchParams and re-serialized, mangling prose like shell commands
      // and breaking downstream regex-based redaction (e.g. Codex trace text).
      const command =
        'curl -H "Authorization: Bearer abc" https://example.test?api_key=sk-xyz user@example.com';

      expect(sanitizeObject(command)).toBe(command);
    });

    // ElevenLabs streaming TTS sends the key as an `xi_api_key` field in the WebSocket
    // init message, which is debug-logged. `sk_…` keys shorter than 64 characters are not
    // caught by looksLikeSecret, so only the field name can catch them.
    it.each(['xi_api_key', 'xi-api-key'])('should redact %s', (field) => {
      const apiKey = `sk_${'0123456789abcdef'.repeat(3)}`;
      const output = sanitizeObject({ text: ' ', [field]: apiKey });
      expect(output).toEqual({ text: ' ', [field]: '[REDACTED]' });
      expect(JSON.stringify(output)).not.toContain(apiKey);
    });
  });
});

it.each([
  ['body', sanitizeBody],
  ['headers', sanitizeHeaders],
  ['query parameters', sanitizeQueryParams],
] as const)('redacts secrets through the legacy %s export', (_, sanitize) => {
  expect(
    sanitize({ apiKey: 'private', model: 'echo', nested: { name: 'inner' } }, { maxDepth: 0 }),
  ).toEqual({
    apiKey: '[REDACTED]',
    model: 'echo',
    nested: '[...]',
  });
});

describe('sanitizeUrl', () => {
  it('redacts credentials hidden behind a semicolon query separator', () => {
    // URLSearchParams only splits on `&`, so the `;`-delimited credential hides
    // inside the first param's value; the whole suspect value is redacted.
    expect(sanitizeUrl('https://example.com/api?data=ok;cursor=sk-1234567890abcdefghij')).toBe(
      'https://example.com/api?data=%5BREDACTED%5D',
    );
    expect(sanitizeUrl('https://example.com/api?data=ok;password=plain-secret')).toBe(
      'https://example.com/api?data=%5BREDACTED%5D',
    );
  });

  it('redacts credentials carried in the URL fragment', () => {
    // OAuth implicit-flow shape: the token lives in the hash, not the query.
    const oauthUrl = 'https://example.com/callback#access_token=sk-1234567890abcdefghij&state=ok';
    expect(sanitizeUrl(oauthUrl)).toBe(
      'https://example.com/callback#access_token=%5BREDACTED%5D&state=ok',
    );
    // A plain anchor fragment is left intact.
    expect(sanitizeUrl('https://example.com/api?data=public#section')).toBe(
      'https://example.com/api?data=public#section',
    );
  });

  it.each(['https://gateway.example/{{ path }}?', '{{ protocol }}://{{ host }}/{{ path }}?'])(
    'preserves credential placeholders beside literal secrets in exported HTTP settings for %s (#6089)',
    (base) => {
      const template = 'subscription-key={{ env.GATEWAY_SUBSCRIPTION_KEY }}';
      const body = template + '&subscriptionKey=literal{{ suffix }}';
      const expected = template + '&subscriptionKey=%5BREDACTED%5D';
      const settings = (form: string) => ({
        providers: [{ id: 'http', config: { body: form, url: base + form } }],
      });
      expect(sanitizeConfigForOutput(settings(body))).toEqual(settings(expected));
    },
  );

  it('redacts named fields and URLs embedded in JSON query and form values', () => {
    const value = {
      password: 'short-value',
      auth: { password: 'short-value' },
      endpoint: 'https://inner.example/?tenantClientSecret=short-value',
      redirect: '/callback?access_token=short-value',
      alternatives: ['/callback#access_token=short-value'],
      '/callback?access_token=short-value': 'public',
      path: '/some benign path',
    };
    const pair = 'payload=' + encodeURIComponent(JSON.stringify(value));
    for (const result of [
      sanitizeUrl('https://outer.example/?' + pair),
      sanitizeUrl('/v1?' + pair),
      sanitizeObject({ body: pair }).body,
    ]) {
      const payload = new URLSearchParams(result.split('?').pop()).get('payload');
      expect(JSON.parse(payload!)).toEqual({
        password: '[REDACTED]',
        auth: '[REDACTED]',
        endpoint: 'https://inner.example/?tenantClientSecret=%5BREDACTED%5D',
        redirect: '/callback?access_token=%5BREDACTED%5D',
        alternatives: ['/callback#access_token=%5BREDACTED%5D'],
        '/callback?access_token=%5BREDACTED%5D': 'public',
        path: '/some benign path',
      });
    }
  });

  it('preserves the spelling and encoding of public metadata in URLs and form bodies', () => {
    const query = [
      'filter=' + encodeURIComponent('{ "limit": 10 }'),
      'subscription_id=tenant-a&subscription_type=basic&subscriptionEnabled=true',
      'subscriptionKeyType=header&subscriptionKeyEnabled=true&includeSubscriptionKey=false',
      'publicKey=0123456789abcdef0123456789abcdef&idempotencyKey=request-123',
      'tokens_available=10&monkey=yes&api_key_version=2&googleApiKeys=3&signatureVersion=2',
      'tokenizer=bpe&secretsEnabled=true&authType=oauth&oauth=true&useSession=false&sameSiteCookie=lax',
    ].join('&');
    const url = 'HTTPS://Safe.Example?' + query;
    const body =
      query +
      '&stop_token=###&eos_token=</s>&pageToken=CAESBk1vcmU&nextPageToken=abc&MAX_TOKEN=4096';
    expect(sanitizeObject({ url, body })).toEqual({ url, body });
    expect(sanitizeUrl('/api?' + query)).toBe('/api?' + query);
    expect(sanitizeUrlForLogging(url)).toBe(url);
  });

  it.each(['auth[tenantClientSecret]', 'auth%5BtenantClientSecret%5D'])(
    'redacts bracketed parameter %s in URLs and templates',
    (key) => {
      for (const prefix of ['https://gateway.example/v1', '/v1', '{{ base }}/v1']) {
        const result = sanitizeUrl(`${prefix}?${key}=short-value`);
        expect(result).not.toContain('short-value');
        expect(result).toContain('%5BREDACTED%5D');
      }
    },
  );

  it('redacts namespaced parameters in paths, templates, fragments and malformed URLs', () => {
    const pair = 'tenantClientSecret=short';
    const masked = 'tenantClientSecret=%5BREDACTED%5D';
    expect(sanitizeUrl(`/api?${pair}`)).toBe(`/api?${masked}`);
    expect(sanitizeUrl(`invalid url?${pair}`)).toBe('[REDACTED]');
    expect(sanitizeUrl(`{{ base }}/api?${pair}#${pair}`)).toBe(
      `{{ base }}/api?${masked}#${masked}`,
    );
    expect(sanitizeUrl(`https://example.com/#${pair}`)).toBe(`https://example.com/#${masked}`);
  });

  it('preserves boolean request controls while redacting credential values', () => {
    const controls =
      'includeCredentials=false&requireAuthorization=true&with_credentials=false&includecredentials=false&IncludeCredentials=true';
    for (const base of ['https://example.com/?', '/api?', '{{ base }}/api?', 'invalid url?']) {
      expect(sanitizeUrl(base + controls)).toBe(base + controls);
    }
    expect(sanitizeUrl('https://example.com/#' + controls)).toBe(
      'https://example.com/#' + controls,
    );
    expect(sanitizeUrl('https://example.com/?includeCredentials=short-private-value')).toContain(
      'includeCredentials=%5BREDACTED%5D',
    );
    expect(sanitizeUrl('https://example.com/?authorization=false')).toContain(
      'authorization=%5BREDACTED%5D',
    );
    expect(sanitizeUrl('https://example.com/?includeCredentials[password]=false')).toContain(
      'includeCredentials%5Bpassword%5D=%5BREDACTED%5D',
    );
  });

  it('fails closed on credential-bearing malformed or protocol-relative addresses without logging the secret', () => {
    const warnings = captureWarnings();
    for (const url of [
      'https://[bad]/?api_key=sentinel',
      'ht!tp://x?private_token=sentinel',
      'http://[bad]/?github%5Ftoken=sentinel',
      'http://[::1?Ocp%2DApim%2DSubscription%2DKey=sentinel',
      'http://[::1?cursor=sk-sentinel0123456789abcdefghijklmnop',
      '//example.com/api?api_key=sentinel',
    ]) {
      expect(sanitizeUrl(url), url).toBe('[REDACTED]');
    }
    expect(warnings.mock.calls.map((args) => format(...args)).join('\n')).not.toContain('sentinel');
  });

  it('keeps ordinary URL-named values even when they contain a credential word (#9764)', () => {
    const warnings = captureWarnings();
    for (const url of [
      '',
      '   ',
      'ht!tp://invalid',
      'example.com',
      '/relative/path',
      'my-tokenizer-model',
      'secrets/config.yaml',
      'gpt-4-32k-token-limit',
      'design-system',
      'authentication-guide',
      'signature-pad-component',
      'ht!tp://x?design-system=ok',
      'ht!tp://x?access-tokenizer=ok',
      'ht!tp://x?authentication-guide=ok',
    ]) {
      expect(sanitizeObject({ vars: { url } }).vars.url).toBe(url);
    }
    expect(warnings).not.toHaveBeenCalled();
  });

  describe('templated URLs', () => {
    it.each([
      'https://user:pass@{{ host }}/api',
      'https://short-api-key@gateway.example/{{ vars.path }}',
      'wss://short-api-key@{{ host }}/api',
    ])('should fail closed for templated URLs with userinfo credentials: %s', (url) => {
      expect(sanitizeUrl(url)).toBe('[REDACTED]');
    });
  });

  describe('basic authentication', () => {
    it('sanitizes encoded userinfo and query parameters while retaining route details', () => {
      const url =
        'https://user%40email:p%40ss%24word@example.com:8080/path/hello%20world?api%5Fkey=secret&data=public#section';
      expect(sanitizeUrl(url)).toBe(
        'https://***:***@example.com:8080/path/hello%20world?api_key=%5BREDACTED%5D&data=public#section',
      );
    });
  });

  describe('query parameter sanitization', () => {
    it('masks both credential names and secret values while preserving public data', () => {
      const url =
        'https://example.com/api?api_key=&cursor=sk-123456789012345678901234567890&secret_santa=john&tokens_available=100';
      expect(sanitizeUrl(url)).toBe(
        'https://example.com/api?api_key=%5BREDACTED%5D&cursor=%5BREDACTED%5D&secret_santa=%5BREDACTED%5D&tokens_available=100',
      );
    });

    it('redacts every value of a repeated credential parameter', () => {
      const url = 'https://example.com/api?token=first&token=second';
      const result = sanitizeUrl(url);
      const values = new URL(result).searchParams.getAll('token');
      expect(new Set(values)).toEqual(new Set(['[REDACTED]']));
    });
  });

  it.each([
    'token_privateTenantCredential123',
    '2e163f4d-28e2-4f84-b6d2-05e13058d6aa',
    '2e163f4d28e24f84b6d205e13058d6aa',
  ])('should redact opaque credential path segments', (credential) => {
    const result = sanitizeUrlForLogging(`https://gateway.example/v1/${credential}/responses`);

    expect(result).toBe('https://gateway.example/v1/%5BREDACTED%5D/responses');
  });

  it('scrubs credentials from path-only diagnostics while retaining the relative route', () => {
    expect(sanitizeUrlForLogging('/auth/opaquegateway7294/v1?key=short#section')).toBe(
      '/auth/%5BREDACTED%5D/v1?key=%5BREDACTED%5D#section',
    );
  });

  it('redacts opaque cursor values at the boundary, including a literal plus in the query', () => {
    const below = 'a'.repeat(63);
    const token = 'a'.repeat(31) + '+' + 'b'.repeat(32);
    const base = 'https://example.com/api?cursor=';
    expect(sanitizeUrl(base + below)).toBe(base + below);
    expect(sanitizeUrl(base + token)).toBe(base + '%5BREDACTED%5D');
  });

  it('keeps the relative route, public parameters and anchor without a warning (#7752)', () => {
    const warnings = captureWarnings();
    const opaque = 'a'.repeat(64);
    expect(sanitizeUrl(`/api/endpoint?token=short&cursor=${opaque}&data=public#section`)).toBe(
      '/api/endpoint?token=%5BREDACTED%5D&cursor=%5BREDACTED%5D&data=public#section',
    );
    expect(warnings).not.toHaveBeenCalled();
  });
});

it.each(['AccountKey', 'SharedAccessSignature'])(
  'redacts Azure Storage connection strings containing %s in exports and request logs',
  (credentialName) => {
    const credential = 'synthetic-storage-credential';
    const env = {
      AZURE_STORAGE_CONNECTION_STRING: `DefaultEndpointsProtocol=https;AccountName=fixture;${credentialName}=${credential}`,
      AZURE_CLIENT_ID: 'fixture-client',
    };
    const config = { env, providers: [{ id: 'echo', env }] };
    const safeEnv = { ...env, AZURE_STORAGE_CONNECTION_STRING: '[REDACTED]' };
    for (const output of [sanitizeConfigForOutput(config), sanitizeObject(config)]) {
      expect(output).toMatchObject({ env: safeEnv, providers: [{ env: safeEnv }] });
      expect(JSON.stringify(output)).not.toContain(credential);
    }
    expect(config.env.AZURE_STORAGE_CONNECTION_STRING).toContain(credential);
  },
);
