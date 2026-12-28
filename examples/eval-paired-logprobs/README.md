# eval-paired-logprobs (Compare token probabilities across revisions)

An invoice extractor still returns the right currency, but the new revision is less confident about one answer. Run two repeatable evaluations without an API key. Both pass exact-match and perplexity assertions. A paired comparison catches the change that a fixed threshold misses.

## Run the example

```bash
npx promptfoo@latest init --example eval-paired-logprobs
cd eval-paired-logprobs
npx promptfoo@latest eval --no-cache -o baseline.json
INVOICE_REVISION=candidate npx promptfoo@latest eval --no-cache -o candidate.json
```

The fixture returns one log probability per answer. It uses the candidate scores only when `INVOICE_REVISION=candidate`. These are synthetic scores, so the example works without sampling a model twice.

| Case       | Output | Baseline perplexity | Candidate perplexity |
| ---------- | ------ | ------------------- | -------------------- |
| invoice-us | USD    | 1.051               | 2.014                |
| invoice-jp | JPY    | 1.051               | 1.051                |

Both runs pass the limit of 3. The reciprocal of perplexity is the geometric mean token probability. For USD it falls from 0.951 to 0.497. A maximum absolute drop of 0.10 flags USD and leaves JPY alone.

## Optional paired check

If you use the [confidence-diff CLI](https://github.com/Mattbusel/Every-Other-Token#prebuilt-cli), convert the two saved evaluations to Chat Completions JSONL and compare them by case ID.

```bash
node export.mjs baseline.json > baseline.jsonl
node export.mjs candidate.json > candidate.jsonl
confidence-diff baseline.jsonl candidate.jsonl 0.10
```

The example deliberately exits 1 for `invoice-us`. Use the baseline twice to see a passing comparison. The exporter retains case IDs and numeric scores only. Run `node --test export.test.mjs` to test it.

For real runs, use the same model and tokenizer, one provider and prompt per export, and a unique `vars.case` string per test. Use a provider that returns token log probabilities. Keep correctness assertions alongside confidence checks. A confident answer can still be wrong.
