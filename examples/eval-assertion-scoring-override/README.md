# eval-assertion-scoring-override (Assertion Scoring Function Override Example)

This example compares a default JavaScript scoring function with named JavaScript and Python overrides. Those files execute as trusted host code. The checked-in three-row configuration sends translations to an OpenAI target, uses model-graded accuracy/fluency/grammar rubrics, and can send strings to an embedding provider for similarity.

## Test the scoring override

```bash
npx promptfoo@latest init --example eval-assertion-scoring-override
cd eval-assertion-scoring-override
```

Inspect `default.js`, `override.js`, `override.py`, and each grader recipient first. Use synthetic text and a reviewed local installation for an authorized run: `npx --no-install promptfoo eval --no-share --no-cache`. A custom aggregate changes the reported score; it does not make a missing or failed underlying grade valid. Count target and grader errors separately.
