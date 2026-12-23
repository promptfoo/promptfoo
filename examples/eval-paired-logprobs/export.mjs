import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Consume a single Promptfoo JSON evaluation per revision. Deliberately
// exclude prompts, model text, headers, provider settings and account data.
export function captures(data) {
  const rows = data?.results?.results ?? data?.results;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('Expected one nonempty Promptfoo JSON evaluation');
  }
  const seen = new Set();
  return rows.map((row, index) => {
    const id = row.vars?.case ?? row.testCase?.vars?.case;
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) {
      throw new Error('Missing or duplicate vars.case at result ' + (index + 1));
    }
    seen.add(id);
    const response = row.response;
    if (!response || response.error) {
      throw new Error('Provider error at result ' + (index + 1));
    }
    const logs =
      response.logProbs ?? response.raw?.choices?.[0]?.logprobs?.content?.map((t) => t.logprob);
    if (
      !Array.isArray(logs) ||
      !logs.length ||
      !logs.every((v) => Number.isFinite(v) && v <= 0 && v > -9999)
    ) {
      throw new Error('Missing or unusable token log probabilities at result ' + (index + 1));
    }
    return {
      case: id,
      choices: [{ logprobs: { content: logs.map((logprob) => ({ logprob })) } }],
    };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const rows = captures(JSON.parse(readFileSync(process.argv[2], 'utf8')));
    for (const row of rows) console.log(JSON.stringify(row));
  } catch (err) {
    console.error(err instanceof SyntaxError ? 'Invalid evaluation JSON' : err.message);
    process.exitCode = 2;
  }
}
