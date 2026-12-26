---
sidebar_label: YORIAI
title: Measure judge independence with YORIAI
description: Measure how many independent judgements your llm-rubric judges hold, read from promptfoo eval -o results.json by YORIAI, an open-source tool that runs offline.
---

# Measure judge independence with YORIAI

[Multi-judge voting](/docs/guides/llm-as-a-judge#multi-judge-voting) reduces variance only as far as the judges make different mistakes. Judges that fail the same outputs vote like one judge. [YORIAI](https://github.com/ogasurfproject-jpg/yoriai) reads the results file of an eval and reports the panel's effective voters: the number of independent judgements it holds, from 1 when the judges always agree up to the number of judges, which it reaches only when every pair of judges agrees on exactly half of the outputs both graded. Judges that grade independently usually score below that, so YORIAI reads the number against baselines.

YORIAI is open source (Apache-2.0) and runs offline with Python 3.9+ or Node.js 20+. It needs no account or API key, and it does not change any verdict.

## Name each judge

Every model-graded assertion (`llm-rubric`, `g-eval`, `factuality` and the like) counts as one judge. Give each one a `metric`, so the measurement names it:

```yaml
defaultTest:
  assert:
    - type: llm-rubric
      metric: judge_gpt54
      value: The summary is accurate
      provider: openai:responses:gpt-5.4
    - type: llm-rubric
      metric: judge_gpt5
      value: The summary is accurate
      provider: openai:responses:gpt-5
    - type: llm-rubric
      metric: judge_gpt5_mini
      value: The summary is accurate
      provider: openai:responses:gpt-5-mini
```

Judges inside an [`assert-set`](/docs/configuration/expected-outputs/deterministic#assert-set) count once each. The set's `threshold` and the test's overall result are not judges, and other assertions such as `contains` are ignored.

## Measure the panel

```bash
promptfoo eval -o results.json
npx yoriai measure results.json --from promptfoo
```

With Python, `pip install yoriai` and run `python -m yoriai measure results.json --from promptfoo`.

Each test, under each prompt and provider, is one question. The answer is JSON. Its `reading` field states the result next to two baselines: what the same judges would score if they answered without regard to the question, and what the questions alone explain when each question keeps its own mix of answers. For example, eight judges from four providers on 60 grounding questions measured:

```text
1.092 of 8 voters' worth of independent judgement. If each voter kept its own mix of answers but answered
without regard to the question, the number would be about 7.542 (95% range 7.297 to 7.741). If each question
kept its own answers but they were dealt out among the voters at random, it would be about 1.096 (95% range
1.095 to 1.096); the voters fall into groups that agree with each other more than the questions alone explain.
```

## Add the right answers

Agreement is not correctness: judges can agree and all be wrong. Name each question with a test variable and give the right verdicts in a CSV file with the columns `question,label`, where the label is `pass` or `fail`:

```bash
npx yoriai measure results.json --from promptfoo --question-var id --gold gold.csv
```

The answer then adds each judge's accuracy, the majority's accuracy, the number of questions on which every judge was wrong, and the correlation of the judges' errors.

## Try it on answers people judged

The YORIAI repository has a complete example in [`integrations/grounding-60`](https://github.com/ogasurfproject-jpg/yoriai/tree/main/integrations/grounding-60): a `promptfooconfig.yaml` with three OpenAI judges, 60 answers written from short sources (22 supported and 36 not, by the majority of 50 people recruited on Prolific, with 2 even splits), and a script that measures your judges against those people:

```bash
git clone https://github.com/ogasurfproject-jpg/yoriai
cd yoriai/integrations/grounding-60
npx promptfoo@latest eval -o results.json
pip install yoriai
python3 compare.py promptfoo results.json
```

The config uses the `echo` provider to return each written answer, so only the judges call a model: 180 grading calls with one `OPENAI_API_KEY`.

## Fail CI on a dependent panel

The YORIAI GitHub Action reads the same file and fails the job when the panel holds fewer independent judgements than you require:

```yaml
- uses: ogasurfproject-jpg/yoriai@e032452cc3d30a567d2c6d41fe95c41a17b4af7c # v0.16.3
  with:
    votes: results.json
    from: promptfoo
    min-effective-voters: '2'
```

## Limits

- Effective voters measures independence, not quality. Read it with accuracy when you have right answers.
- With few tests the number moves a lot. The baseline that keeps each question's mix of answers shows how much of the agreement the questions alone explain.
- A grader that returned an error has no vote. A judge that grades several criteria in one rubric is one judge; split the criteria into separate assertions to measure them separately.
- Measurement runs locally after installation. Downloading packages, cloning the example and calling hosted judges require network access. The optional `--receipt` and `--publish` flags send the votes to the YORIAI service, which records the measurement in a public log.
