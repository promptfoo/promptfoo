# eval-max-score-selection (Max-Score Selection)

Use `max-score` to select the candidate with the highest score from its other assertions. This example compares two fixed Echo responses with a local JavaScript score; it makes no target API or judge calls.

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example eval-max-score-selection` selects live models and rubric graders rather than the two fixed Echo candidates. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/eval-max-score-selection/promptfooconfig.yaml --no-share --no-cache --no-write
```

The precise closing-time response receives a score of 1. The vague response receives 0.25. With an average-score threshold of 0.8, only the first candidate wins. The losing candidate intentionally fails its `max-score` assertion, so the command can exit nonzero even though the example works as intended.

## How selection works

Candidates are grouped under the same test. `max-score` aggregates their other assertion scores and selects the highest aggregate that meets the threshold. The scoring assertions need not have passed. A tie goes to the first candidate in the comparison input, whose order can vary.

```yaml
- type: max-score
  value:
    method: average
    threshold: 0.8
```

`average` divides the weighted sum by the total weight; `sum` uses the weighted sum directly. Optional `weights` are keyed by assertion type. Selection itself adds no model call, though the component assertions can use paid graders in other configurations. Check component failures before interpreting a winner as valid grading evidence.
