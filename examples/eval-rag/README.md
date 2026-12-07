# eval-rag (Rag Eval)

Evaluate answers to two questions about fictional Acme policies: manager
pre-approval for non-travel expenses and the duration of maternity leave.
The published `0.126.0` example predates the reviewed configuration in this checkout. Retrieve the released copy only for separate inspection; do not evaluate it as this version:

## Evaluate the RAG cases

```bash
npx promptfoo@latest init --example eval-rag
```

After the [checkout setup](../README.md#run-the-checked-in-version), set `OPENAI_API_KEY` privately and run from the repository root:

```bash
npm run local -- eval -c examples/eval-rag/promptfooconfig.yaml --no-share
```

OpenAI receives the questions, fictional policy text, target answers, and grading
inputs. The config uses GPT-6 Luna for
the two target requests and text grading, plus an OpenAI embedding provider for
metrics that require embeddings. Grading can make several additional requests;
scores can vary. The 0.9 thresholds are illustrative and may fail even on
supporting context. The local amount check accepts `$500` and “500 dollars”
but does not recognize every equivalent phrasing. Promptfoo may store or export
the resulting text.
