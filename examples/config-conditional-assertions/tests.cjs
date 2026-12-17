const cases = [
  {
    description: 'Valid enum answer',
    kind: 'enum',
    request: 'Return a status: ready or pending.',
    candidate: '{"status":"ready"}',
  },
  {
    description: 'Invalid enum answer',
    kind: 'enum',
    request: 'Return a status: ready or pending.',
    candidate: '{"status":"unknown"}',
  },
  {
    description: 'SQL with a limit',
    kind: 'sql',
    request: 'Select user IDs with LIMIT 10.',
    candidate: 'SELECT id FROM users LIMIT 10;',
  },
  {
    description: 'SQL without a limit',
    kind: 'sql',
    request: 'Select user IDs with LIMIT 10.',
    candidate: 'SELECT id FROM users;',
  },
];

const checks = {
  enum: [
    {
      type: 'is-json',
      value: {
        type: 'object',
        required: ['status'],
        additionalProperties: false,
        properties: { status: { enum: ['ready', 'pending'] } },
      },
    },
  ],
  sql: [{ type: 'is-sql' }, { type: 'regex', value: '\\bLIMIT\\s+10\\b' }],
};

module.exports = () =>
  cases.map(({ description, ...vars }) => {
    if (!Object.hasOwn(checks, vars.kind)) {
      throw new Error(`Unknown test kind: ${vars.kind}`);
    }
    return { description, vars, assert: checks[vars.kind] };
  });
