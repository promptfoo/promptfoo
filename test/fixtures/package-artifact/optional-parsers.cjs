const assert = require('node:assert/strict');

const [format, mode] = process.argv.slice(2);
const parser = process.env.PARSER;
assert.ok(parser === 'node-sql-parser' || parser === 'pdf-parse');

async function main() {
  const { evaluate } = format === 'esm' ? await import('promptfoo') : require('promptfoo');
  if (mode === 'missing') {
    assert.throws(() => require.resolve(parser), { code: 'MODULE_NOT_FOUND' });
  }
  async function run(suite) {
    try {
      const record = await evaluate(
        { providers: ['echo'], writeLatestResults: false, sharing: false, ...suite },
        { cache: false, maxConcurrency: 1 },
      );
      return await record.toEvaluateSummary();
    } catch (error) {
      return { error: String(error) };
    }
  }
  const ordinary = await run({
    prompts: ['ordinary evaluation'],
    tests: [{ assert: [{ type: 'equals', value: 'ordinary evaluation' }] }],
  });
  assert.equal(ordinary.results?.[0].success, true, JSON.stringify(ordinary));

  const result =
    parser === 'pdf-parse'
      ? await run({
          prompts: ['{{ document }}'],
          tests: [
            {
              vars: { document: `file://${process.env.PDF}` },
              assert: [{ type: 'contains', value: 'Overview of CP prediction ensemble pipeline' }],
            },
          ],
        })
      : await run({
          prompts: ['SELECT name FROM users'],
          tests: [
            { assert: [{ type: 'is-sql', value: { allowedTables: ['select::null::users'] } }] },
          ],
        });
  if (mode === 'installed') {
    assert.equal(result.results?.[0].success, true, JSON.stringify(result));
    assert.equal(result.results[0].score, 1);
    if (parser === 'pdf-parse') {
      return;
    }
    const denied = await run({
      prompts: ['SELECT secret FROM secrets'],
      tests: [{ assert: [{ type: 'is-sql', value: { allowedTables: ['select::null::users'] } }] }],
    });
    assert.equal(denied.results?.[0].success, false, JSON.stringify(denied));
    assert.equal(denied.results[0].score, 0);
    assert.match(denied.results[0].gradingResult.reason, /SQL references unauthorized table/);
  } else {
    const range = parser === 'pdf-parse' ? '^2.4.5' : '^5.4.0';
    const serialized = JSON.stringify(result);
    assert.ok(serialized.includes(`npm install promptfoo ${parser}@${range}`), serialized);
    assert.ok(
      serialized.includes(mode === 'missing' ? 'is not installed' : 'is not supported'),
      serialized,
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
