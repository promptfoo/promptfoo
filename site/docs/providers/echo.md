---
sidebar_label: Echo
description: Use the Echo provider to test prompt rendering or run assertions on previously generated output.
---

# Echo Provider

The Echo Provider returns the input prompt as its output. Echo itself makes no external API call. Other targets, assertions, or graders in the same evaluation can still send data to external services.

## Configuration

To use the Echo Provider, set the provider ID to `echo` in your configuration file:

```yaml
providers:
  - echo
  # or
  - id: echo
    label: pass through provider
```

## Response Format

The Echo Provider returns a complete `ProviderResponse` object with the following fields:

- `output`: The original input string
- `raw`: The original input string
- `cost`: Always 0
- `cached`: Always false
- `tokenUsage`: Set to `{ total: 0, prompt: 0, completion: 0, numRequests: 1 }`
- `isRefusal`: Always false
- `metadata`: Any additional metadata provided in the context

## Usage

The Echo Provider requires no configuration. Promptfoo renders prompt variables before calling it.

Set `delay` on the provider (in milliseconds) to test how your eval handles slow responses:

```yaml
providers:
  - id: echo
    delay: 500
```

### Example

```yaml title="promptfooconfig.yaml"
providers:
  - echo
prompts:
  - 'Summarize this: {{text}}'
tests:
  - vars:
      text: 'The quick brown fox jumps over the lazy dog.'
    assert:
      - type: equals
        value: 'Summarize this: The quick brown fox jumps over the lazy dog.'
```

This one-row evaluation renders the prompt and checks it locally. It does not call a model or grader.

## Use Cases and Working with Pre-generated Outputs

The Echo Provider is useful for:

- **Debugging and Testing Prompts**: Ensure prompts and variable substitutions work correctly before using complex providers.

- **Assertion and Pre-generated Output Evaluation**: Test assertion logic on known inputs and apply local assertions to reviewed synthetic outputs without new API calls. Model-graded assertions may make separate requests.

- **Testing Transformations**: Test how transformations affect the output without the variability of an LLM response.

- **Mocking in Test Environments**: Use as a drop-in replacement for other providers in test environments when you don't want to make actual API calls.

### Evaluating Logged Production Outputs

Use synthetic output and independently reviewed, trusted configurations. Echo returns the authored fixture; it does not validate the fixture or establish how a live model would behave.

The following example uses only an authored synthetic fixture:

```yaml title="promptfooconfig.yaml"
providers:
  - echo
prompts:
  - '{{fixture}}'
tests:
  - vars:
      fixture: 'The synthetic library opens at 10:00.'
    assert:
      - type: contains
        value: '10:00'
```

Run with `--no-share` to prevent automatic Cloud sharing. Echo still returns the fixture in both `output` and `raw`, and ordinary evaluation results can be stored locally or exported. A hosted `llm-rubric` grader or `similar` embedding provider receives the relevant output and reference separately.
