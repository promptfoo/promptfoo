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
    request: 'Select at most ten user IDs.',
    candidate: 'SELECT id FROM users LIMIT 10;',
  },
  {
    description: 'SQL without a limit',
    kind: 'sql',
    request: 'Select at most ten user IDs.',
    candidate: 'SELECT id FROM users;',
  },
];

module.exports = function generateTests(config = {}) {
  return (config.cases ?? cases).map((test) => {
    let assertions;
    if (test.kind === 'enum') {
      assertions = [
        {
          type: 'is-json',
          value: {
            type: 'object',
            required: ['status'],
            additionalProperties: false,
            properties: { status: { enum: ['ready', 'pending'] } },
          },
        },
      ];
    } else if (test.kind === 'sql') {
      assertions = [{ type: 'is-sql' }, { type: 'regex', value: '\\bLIMIT\\s+10\\b' }];
    } else {
      throw new Error(`Unknown test kind: ${test.kind}`);
    }
    return {
      description: test.description,
      vars: { kind: test.kind, request: test.request, candidate: test.candidate },
      assert: assertions,
    };
  });
};
