# Check a shared answer key

Two variants can cover every assigned case and still rank in the wrong order.
Before showing a reviewer the key or the scores, give them just this requirement
and the inputs. Ask them to record the expected decisions.

> Accept a box with at most 10 items. A has 9, B has 10 and C has 11.

## Replay both controls

Save this as `supplied.yaml`. The `echo` provider replays fixed outputs for
a baseline (`n <= 10`) and candidate (`n < 10`). Both use the same answer key.
The exercise needs no model or API key.

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers: [echo]
prompts:
  - label: baseline
    raw: '{{baseline}}'
  - label: candidate
    raw: '{{candidate}}'
defaultTest:
  assert:
    - type: equals
      value: '{{expected}}'
tests:
  - vars: { id: A, items: 9, baseline: accept, candidate: accept, expected: accept }
  - vars: { id: B, items: 10, baseline: accept, candidate: reject, expected: reject }
  - vars: { id: C, items: 11, baseline: reject, candidate: reject, expected: reject }
```

Save a second copy as `corrected.yaml`. Change only B's `expected` to `accept`.
Run each command separately in a fresh directory. Each deliberately produces one
failed assertion, so expect a nonzero exit at the default pass threshold.

```sh
npx promptfoo eval -c supplied.yaml --no-cache --no-share --no-write -o supplied.json
npx promptfoo eval -c corrected.yaml --no-cache --no-share --no-write -o corrected.json
```

## Inspect the results

In each export, group `results.results` by `prompt.label`. For each variant,
check that `vars.id` contains A, B and C exactly once. Three rows alone could
hide a duplicate and a missing case. If an ID is missing or a provider or
grader errored, resolve the gap before comparing rates. For these two files,
run this check from the directory containing both exports.

```sh
node <<'JS'
const assert = require('node:assert/strict');
for (const key of ['supplied', 'corrected']) {
  const { stats, results } = require('./' + key + '.json').results;
  assert.equal(stats.errors, 0, key);
  assert.equal(results.length, 6, key);
  for (const label of ['baseline', 'candidate']) {
    const rows = results.filter(r => r.prompt.label === label);
    assert.deepEqual(rows.map(r => r.vars.id).sort(), ['A', 'B', 'C'], key + ' ' + label);
    console.log(key, label, rows.filter(r => r.success).length, '/', rows.length);
  }
}
JS
```

| Key       | Baseline | Candidate | Only failed assertion |
| --------- | -------- | --------- | --------------------- |
| Supplied  | 2/3      | 3/3       | Baseline on B         |
| Corrected | 3/3      | 2/3       | Candidate on B        |

Both summaries show five passes and one failure. Inspect the mismatched row.
Exactly ten satisfies the requirement. A reviewer should flag only B in the
supplied key and leave the corrected key alone. Rerunning either variant with
the same labels cannot settle which key is right.

Adapted from [XinchenHuang's paired example in Agent Skills discussion 740](https://github.com/agentskills/agentskills/discussions/740#discussioncomment-20785331).
