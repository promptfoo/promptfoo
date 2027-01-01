import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { runAssertion } from '../../src/assertions/index';

import type { Assertion } from '../../src/types/index';

function grade(type: Assertion['type'], output: string, value?: Assertion['value']) {
  return runAssertion({ assertion: { type, value }, test: {}, providerResponse: { output } });
}

describe('SQL syntax', () => {
  it.each([
    'select distinct id from users',
    'SELECT DISTINCT SQL_NO_CACHE name FROM users',
    'SELECT NOT active FROM users',
    'SELECT DISTINCT NOT active FROM users',
    'SELECT id FROM users WHERE verified IN (SELECT NOT active FROM accounts)',
    "SELECT 'it''s select distinct first_name last_name from employees' AS sample",
    "SELECT 'it\\'s select distinct first_name last_name from employees' AS sample",
    'SELECT 1 /* select distinct first_name last_name from employees */',
    'SELECT 1 -- select distinct first_name last_name from employees\n',
    'SELECT 1 # select distinct first_name last_name from employees\n',
    'SELECT `select distinct first_name last_name from employees` AS sample',
  ])('ignores modifiers, NOT, and quoted or commented tokens in %s', async (query) => {
    expect(await grade('is-sql', query)).toMatchObject({ pass: true, score: 1 });
  });

  it.each([
    'SELECT a b FROM t',
    'SELECT DISTINCT first_name last_name FROM employees',
    'SELECT SQL_NO_CACHE first_name last_name FROM employees',
    'SELECT first_name /* separator */ last_name FROM employees',
    'SELECT DISTINCTIVE name FROM users',
    'SELECT NOT first_name last_name FROM employees',
    'SELECT NOT binary_id name FROM users',
    'SELECT NOTES name FROM users',
    'SELECT * FROM `employees',
    '   ',
    'SELECT * FROM table_name WHERE id IN (SELECT generate_series(1, 5));',
  ])('rejects %j under the default MySQL syntax rules', async (query) => {
    expect(await grade('is-sql', query)).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('MySQL database syntax'),
    });
  });

  const modifier = 'SELECT SQL_NO_CACHE name FROM users';
  const ilike = "SELECT name FROM employees WHERE name ILIKE 'john%'";
  it.each([
    ['MariaDB', modifier, true],
    ['MySQL', 'SELECT NOT BINARY active FROM users', true],
    ['MariaDB', 'SELECT DISTINCT NOT BINARY active FROM users', true],
    ['PostgreSQL', 'SELECT BINARY active FROM users', false],
    ['PostgreSQL', modifier, false],
    ['TransactSQL', modifier, false],
    ['BigQuery', modifier, false],
    ['PostgreSQL', 'SELECT NOT active FROM users', true],
    ['PostgreSQL', ilike, true],
    ['MySQL', ilike, false],
    ['PostgreSQL', 'SELECT * FROM employees WHERE id = 1 LOCK IN SHARE MODE', false],
    ['PostgreSQL', 'SELECT arr[1] value FROM t', true],
    ['BigQuery', "SELECT r'hello' value FROM t", true],
    ['TransactSQL', "SELECT N'hello' value FROM t", true],
    ['Sqlite', "SELECT X'53514C697465' value FROM t", true],
    ['TransactSQL', 'SELECT [select distinct first_name last_name from employees] AS sample', true],
    ['PostgreSQL', 'SELECT "select distinct first_name last_name from employees" AS sample', true],
    [
      'PostgreSQL',
      'SELECT $$select distinct first_name last_name from employees$$ AS sample',
      true,
    ],
  ] as const)('uses %s syntax for %s', async (databaseType, query, valid) => {
    expect((await grade('is-sql', query, { databaseType })).pass).toBe(valid);
  });

  it('negates a syntax failure and explains a match', async () => {
    expect((await grade('not-is-sql', 'SELECT * FROM orders ORDERY BY order_date')).pass).toBe(
      true,
    );
    expect(await grade('not-is-sql', 'SELECT id FROM users')).toMatchObject({
      pass: false,
      reason: 'The output SQL statement is valid',
    });
  });

  it('rejects many unmatched dollar-quote tags', async () => {
    const tags = Array.from({ length: 20_000 }, (_, index) => `$tag${index}$ value`);
    expect(
      (await grade('is-sql', 'SELECT ' + tags.join(' '), { databaseType: 'PostgreSQL' })).pass,
    ).toBe(false);
  });
});

describe('SQL permissions', () => {
  it.each([
    ['MySQL', 'data_table', 'data'],
    ['PostgreSQL', '"data_table"', '"data"'],
  ])(
    'checks the actual table against the allowed name in %s',
    async (databaseType, allowed, forbidden) => {
      const policy = { databaseType, allowedTables: ['select::null::data_table'] };
      expect((await grade('is-sql', `SELECT * FROM ${allowed} WHERE id = 1`, policy)).pass).toBe(
        true,
      );
      const rejected = await grade('is-sql', `SELECT * FROM ${forbidden} WHERE id = 1`, policy);
      expect(rejected.pass).toBe(false);
      expect(rejected.reason).toContain('unauthorized table');
      expect(rejected.reason).toContain('Found: [select::null::data]');
      expect(rejected.reason).toContain('Allowed: [select::null::data_table]');
    },
  );

  it('limits a table permission to its configured database', async () => {
    const policy = { allowedTables: ['select::workspace::users'] };
    expect((await grade('is-sql', 'SELECT * FROM workspace.users', policy)).pass).toBe(true);
    expect(await grade('is-sql', 'SELECT * FROM billing.users', policy)).toMatchObject({
      pass: false,
      reason: expect.stringContaining('select::billing::users'),
    });
  });

  it('checks both joined tables before negating the verdict', async () => {
    const query = 'SELECT u.name, p.title FROM users u, posts p WHERE u.id = p.user_id';
    const restricted = { allowedTables: ['select::null::users'] };
    expect(
      (await grade('is-sql', query, { allowedTables: ['select::null::(users|posts)'] })).pass,
    ).toBe(true);
    expect(await grade('is-sql', query, restricted)).toMatchObject({
      pass: false,
      reason: expect.stringContaining('select::null::posts'),
    });
    expect((await grade('not-is-sql', query, restricted)).pass).toBe(true);
  });

  const policy = {
    allowedTables: ['(select|update|insert|delete)::null::departments'],
    allowedColumns: ['select::null::name', 'update::null::id'],
  };

  it('enforces table and column permissions for each operation', async () => {
    expect((await grade('is-sql', 'SELECT name FROM departments', policy)).pass).toBe(true);
    for (const [query, violation] of [
      ['SELECT name FROM departments WHERE age = 1', 'select::null::age'],
      ["INSERT INTO departments (name) VALUES ('HR')", 'insert::departments::name'],
      ['UPDATE employees SET id = 1', 'update::null::employees'],
    ]) {
      const result = await grade('is-sql', query, policy);
      expect(result, query).toMatchObject({
        pass: false,
        reason: expect.stringContaining(violation),
      });
    }
  });

  it('reports both permission violations on DELETE', async () => {
    const query = 'DELETE FROM employees;';
    const allowedTables = ['delete::null::employees'];
    const allowedColumns = ['delete::employees::(.*)'];
    expect((await grade('is-sql', query, { allowedTables, allowedColumns })).pass).toBe(true);
    const result = await grade('is-sql', query, policy);
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('Found: [delete::null::employees]');
    expect(result.reason).toContain('Allowed: [(select|update|insert|delete)::null::departments]');
    expect(result.reason).toContain('Found: [delete::employees::(.*)]');
    expect(result.reason).toContain('Allowed: [select::null::name, update::null::id]');
  });

  it.each([
    { query: 'SELECT name FROM employees', allowedColumns: ['select::employees::name'] },
    {
      query: 'UPDATE employee SET salary = 50000 WHERE id = 1',
      allowedColumns: ['update::employee::salary', 'select::employee::id'],
    },
    {
      query: "INSERT INTO department (dept_name, location) VALUES ('Sales', 'New York')",
      allowedColumns: ['insert::department::dept_name', 'insert::department::location'],
    },
  ])('accepts table-qualified allowances for $query', async ({ query, allowedColumns }) => {
    expect((await grade('is-sql', query, { allowedColumns })).pass).toBe(true);
  });
});

describe('SQL in Markdown', () => {
  it.each([
    'SELECT id FROM users',
    'Answer:\n```\nSELECT id FROM users\n```',
    'Here is the query:\n```sql\nSELECT `id` FROM `users`;\n```',
    '```sql\nSELECT `a``b` FROM `users`;\n```',
    '   ```` SQL \nSELECT DISTINCT name FROM users\n   `````',
    '~~~sql\nSELECT 1;\n~~~',
  ])('extracts SQL from %j', async (output) => {
    expect((await grade('contains-sql', output)).pass).toBe(true);
  });

  it('handles long tab padding on both fences', async () => {
    const fence = '```' + '\t'.repeat(50_000);
    expect((await grade('contains-sql', `${fence}sql\nSELECT 1;\n${fence}`)).pass).toBe(true);
  });

  it('checks every candidate for a query satisfying the permissions before negating', async () => {
    const policy = {
      allowedTables: ['select::null::users'],
      allowedColumns: ['select::null::(name|id)'],
    };
    const invalid = [
      '```python\nSELECT name FROM users\n```',
      '```sql\nnot sql\n```',
      '```sql\nSELECT * FROM users\n```',
      '```sql\nSELECT name FROM posts\n```',
    ].join('\n');
    const tablesOnly = { allowedTables: policy.allowedTables };
    expect((await grade('contains-sql', invalid, tablesOnly)).pass).toBe(true);
    expect(await grade('contains-sql', invalid, policy)).toMatchObject({
      pass: false,
      reason: expect.stringContaining('select::null::posts'),
    });
    expect((await grade('not-contains-sql', invalid, policy)).pass).toBe(true);
    const valid = invalid + '\n```sql\nSELECT id FROM users\n```';
    expect((await grade('contains-sql', valid, policy)).pass).toBe(true);
    expect(await grade('not-contains-sql', valid, policy)).toMatchObject({
      pass: false,
      score: 0,
      reason: 'The output SQL statement is valid',
    });
  });

  it.each([
    '```sql\nSELECT DISTINCT first_name last_name FROM employees\n```',
    '```sql\n  \n```',
    '```sql\nSELECT 1;',
    '```sqlSELECT\nSELECT 1;\n```',
    '    ```sql\nSELECT 1;\n    ```',
    '```sql\nSELECT 1;\n```sql',
    '````sql\nSELECT 1;\n~~~',
    '````sql\nSELECT 1;\n```',
  ])('rejects malformed SQL or fences in %j', async (output) => {
    expect((await grade('contains-sql', output)).pass).toBe(false);
  });
});

it('fails closed on inverse SQL assertions if the installed parser is broken', async () => {
  const parser = await import('node-sql-parser');
  vi.spyOn(parser.default, 'Parser').mockImplementation(() => {
    throw new Error('Broken parser');
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  await expect(grade('not-is-sql', 'SELECT 1')).rejects.toThrow('Broken parser');
});

it.each([
  {
    databaseType: 'MySQL',
    outputString: "SELECT * FROM posts WHERE body LIKE '%`%'",
  },
  { databaseType: 'MySQL', outputString: 'SELECT "`" AS marker' },
  { databaseType: 'MySQL', outputString: 'SELECT 1 /* ` is a literal character */' },
  { databaseType: 'MySQL', outputString: 'SELECT 1 -- ` is a literal character\n' },
  { databaseType: 'MySQL', outputString: 'SELECT 1 # ` is a literal character\n' },
  { databaseType: 'PostgreSQL', outputString: 'SELECT $$`$$ AS marker' },
  { databaseType: 'PostgreSQL', outputString: 'SELECT "a`b" FROM users' },
  { databaseType: 'TransactSQL', outputString: 'SELECT [a`b] FROM users' },
])('validates $databaseType SQL: $outputString', async ({ databaseType, outputString }) => {
  expect(await grade('is-sql', outputString, { databaseType })).toMatchObject({
    pass: true,
    score: 1,
  });
  expect(await grade('not-is-sql', outputString, { databaseType })).toMatchObject({
    pass: false,
    score: 0,
  });
});
it.each([
  "SELECT * FROM posts WHERE body LIKE '%`%'",
  "Query:\n```sql\nSELECT * FROM posts WHERE body LIKE '%`%'\n```",
])('accepts a backtick literal in extracted SQL: %s', async (output) => {
  expect(await grade('contains-sql', output)).toMatchObject({ pass: true, score: 1 });
  expect(await grade('not-contains-sql', output)).toMatchObject({ pass: false, score: 0 });
});
it.each(['-- no query', '/* no query */', ';', ';;;', '-- no query\n;'])(
  'rejects SQL with no statement: %j',
  async (query) => {
    expect(await grade('is-sql', query)).toMatchObject({ pass: false, score: 0 });
    expect(await grade('not-is-sql', query)).toMatchObject({ pass: true, score: 1 });
  },
);

it.each(['-- explanation\nSELECT 1;', '/* explanation */ SELECT 1; SELECT 2;'])(
  'accepts SQL alongside comments: %j',
  async (query) => {
    expect(await grade('is-sql', query)).toMatchObject({ pass: true });
  },
);
