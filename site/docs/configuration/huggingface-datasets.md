---
displayed_sidebar: promptfoo
sidebar_label: HuggingFace Datasets
title: Loading Test Cases from HuggingFace Datasets
description: Import bounded Hugging Face dataset rows as test variables, choose a split and configuration, and review authentication and untrusted-data boundaries.
keywords:
  [
    huggingface datasets,
    test cases,
    dataset integration,
    promptfoo datasets,
    ml evaluation,
    dataset import,
    existing datasets,
  ]
pagination_prev: configuration/datasets
pagination_next: configuration/scenarios
---

# HuggingFace Datasets

Promptfoo can import test cases directly from [HuggingFace datasets](https://huggingface.co/docs/datasets) using the `huggingface://datasets/` prefix.

:::warning Dataset rows are untrusted

The loader disables combinatorial variable expansion, but that does not make row values inert. Later evaluation stages can interpret templates or special values such as `file://` references. Do not run an external dataset with real credentials, sensitive files, or privileged network access unless the content and execution environment have been independently contained and reviewed. A local Echo target does not remove this risk.

:::

## Basic usage

Limit the number of rows and name a split that the dataset actually provides:

```yaml
tests: huggingface://datasets/fka/prompts.chat?split=train&limit=5
```

After reviewing the rows and containing the execution environment, run the eval without Cloud sharing:

```bash
npx promptfoo eval --no-share
```

Each dataset row becomes a test case with all dataset fields available as variables.

## Dataset splits

Load specific portions of datasets using query parameters:

```yaml
# Load from training split
tests: huggingface://datasets/fka/prompts.chat?split=train&limit=5
```

## Use dataset fields in prompts

Dataset fields become prompt variables. This configuration uses a bounded SQuAD validation split and a local Echo target; the dataset is still fetched remotely and must be treated as untrusted:

```yaml title="promptfooconfig.yaml"
prompts:
  - "Question: {{question}}\nAnswer:"
providers:
  - echo
tests: huggingface://datasets/rajpurkar/squad?config=plain_text&split=validation&limit=5
```

## Query parameters

| Parameter | Description                                   | Default     |
| --------- | --------------------------------------------- | ----------- |
| `split`   | Dataset split to load (train/test/validation) | `test`      |
| `config`  | Dataset configuration (also called a subset)  | `default`   |
| `limit`   | Maximum number of test cases to load          | `unlimited` |

The loader uses the Hugging Face [dataset viewer `/rows` API](https://huggingface.co/docs/dataset-viewer/rows). Promptfoo manages `offset` and `length` for pagination; use `limit` to cap the total number of test cases.

`limit` must be a finite, non-negative integer. Invalid values fail before fetching the dataset; `limit=0` returns no test cases without making a request.

To limit the number of test cases:

```yaml
tests: huggingface://datasets/fka/prompts.chat?split=train&limit=50
```

To load a specific subset (common with MMLU datasets), set `config`:

```yaml
tests: huggingface://datasets/cais/mmlu?split=test&config=college_physics&limit=10
```

## Authentication

For private or gated datasets, set a destination-specific token in the shell. The loader sends the first available token to `https://datasets-server.huggingface.co/rows`, including for public datasets when a token is present. Dataset responses can be cached locally.

```bash
# Any of these environment variables will work:
export HF_TOKEN=your_token_here
export HF_API_TOKEN=your_token_here
export HUGGING_FACE_HUB_TOKEN=your_token_here
```

:::info
Authentication is required for private datasets and gated models. For public datasets, authentication is optional but provides higher rate limits.
:::

## Implementation details

- Each dataset row becomes a test case
- All dataset fields are available as prompt variables
- Large datasets are automatically paginated (100 rows per request)
- Combinatorial variable expansion is disabled; later template and file handling still requires trusted or contained inputs.

## Example configurations

### Basic chatbot evaluation

```yaml title="promptfooconfig.yaml"
description: Testing with HuggingFace dataset

prompts:
  - 'Act as {{act}}. {{prompt}}'

providers:
  - echo

tests: huggingface://datasets/fka/prompts.chat?split=train&limit=5
```

### Question answering with limits

```yaml title="promptfooconfig.yaml"
description: Bounded SQuAD validation rows

prompts:
  - 'Question: {{question}}\nContext: {{context}}\nAnswer:'

providers:
  - echo

tests: huggingface://datasets/rajpurkar/squad?config=plain_text&split=validation&limit=5
```

## Example projects

| Example                                                                                                           | Use Case          | Key Features         |
| ----------------------------------------------------------------------------------------------------------------- | ----------------- | -------------------- |
| [Basic Setup](https://github.com/promptfoo/promptfoo/tree/main/examples/huggingface/dataset)                      | Simple evaluation | Default parameters   |
| [MMLU-Pro Comparison](https://github.com/promptfoo/promptfoo/tree/main/examples/compare-gpt-model-tiers-mmlu-pro) | Query parameters  | Split, config, limit |
| [Red Team Safety](https://github.com/promptfoo/promptfoo/tree/main/examples/redteam-beavertails)                  | Safety testing    | BeaverTails dataset  |

## Troubleshooting

### Authentication errors

Ensure your HuggingFace token is set correctly: `export HF_TOKEN=your_token`

### Dataset not found

Verify the dataset path format: `owner/repo` (e.g., `rajpurkar/squad`)

### Empty results

Check that the specified split exists for the dataset. Try `split=train` if `split=test` returns no results.

### Performance issues

Add the `limit` parameter to reduce the number of rows loaded: `&limit=100`

## See Also

- [Test Case Configuration](/docs/configuration/test-cases) - Complete guide to configuring test cases
- [HuggingFace Provider](/docs/providers/huggingface) - Using HuggingFace models for inference
- [CSV Test Cases](/docs/configuration/test-cases#csv-format) - Loading test cases from CSV files
- [Red Team Configuration](/docs/red-team/configuration) - Using datasets in red team evaluations
