---
sidebar_label: Search Rubric
description: Verify time-sensitive claims with a search-enabled grader, choose a provider, and check which model returned the verdict.
---

# Search-Rubric

Use `search-rubric` to check a claim against current sources. For example, a target might name the latest Node.js LTS release. The grader can look up the release schedule and score the answer.

## How it works

Promptfoo sends the rubric and the target's output to a search-enabled grader. The grading prompt asks the model to search for time-sensitive facts. The model decides when to invoke its tool.

The grader must return a JSON object with a boolean `pass` field. JSON inside Markdown or surrounding text is accepted. Provider errors, empty responses, and responses without a valid verdict fail with a score of `0`; `not-search-rubric` preserves these grader failures instead of inverting them.

The rubric `value` must render to a string. Numbers, booleans, arrays, and objects are rejected before calling the grading provider.

## Basic Usage

Set a supported search provider's credentials, such as `GEMINI_API_KEY`, and run `promptfoo eval --no-cache` with this config. The `echo` target returns the claim as written, so the grader makes the only model call. [Grading providers](#grading-providers)

```yaml title="promptfooconfig.yaml"
prompts:
  - 'Node.js 22 is a supported LTS release.'
providers: [echo]
tests:
  - assert:
      - type: search-rubric
        value: 'The release is in Active LTS or Maintenance LTS according to the Node.js release schedule.'
```

## Comparing to LLM-Rubric

`llm-rubric` uses the selected text grader. `search-rubric` checks whether the selected grader has search enabled and can choose a different service to verify the claim. Enabling search on the target in `providers` lets it research its answer. Set the assertion's `provider` to control who checks that answer. [LLM rubric](./llm-rubric.md)

## Using Variables in the Rubric

The rubric and the prompt can refer to the same test variable.

```yaml
prompts:
  - 'What is the current weather in {{city}}?'

providers: [openai:gpt-6-sol]

defaultTest:
  assert:
    - type: search-rubric
      value: 'Provides current temperature in {{city}} with units (F or C)'

tests:
  - vars:
      city: San Francisco
  - vars:
      city: Tokyo
```

## Grading Providers

Set `provider` on a single assertion or `defaultTest.options.provider` for the suite. If the configured grader has a recognized search tool or built-in search, Promptfoo uses it. Custom providers can declare this capability. [Custom graders](/docs/providers/custom-api#using-a-custom-provider-as-a-grader)

For automatic selection, Promptfoo checks credentials for OpenAI, Anthropic, Google AI Studio, Vertex AI, xAI, Perplexity, and the Codex SDK with a local login, in that order. For example, with Mistral and xAI keys, text grading uses Mistral and search grading uses Grok. [Text grader defaults](./index.md#overriding-the-llm-grader)

Promptfoo logs a warning if it switches from a configured grader to an automatic one. Run `promptfoo eval -o results.json` and look for `metadata.searchProvider` in the assertion results to identify the grader, including when it returns an error or an unreadable verdict.

### 1. Anthropic Claude

The default Claude grader uses the versioned `web_search_20260209` tool.

```yaml
defaultTest:
  options:
    provider:
      id: anthropic:messages:claude-sonnet-5
      config:
        tools:
          - type: web_search_20260209
            name: web_search
            max_uses: 5
```

To grade with Google-managed Claude, set the grader ID to `vertex:claude-sonnet-5-5`, select a supported region in `config.region`, and use `type: web_search_20250305` with `name: web_search`. Check that your organization enables Claude web search. [Vertex Claude configuration](/docs/providers/vertex/#claude-model-features) · [Google's web search guide](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude/web-search)

### 2. OpenAI with Web Search

Set `web_search` on the OpenAI Responses grader.

```yaml
defaultTest:
  options:
    provider:
      id: openai:responses:gpt-6-sol
      config:
        tools:
          - type: web_search
```

### 3. Perplexity

Sonar Pro has built-in search.

```yaml
defaultTest:
  options:
    provider: perplexity:sonar-pro
```

### 4. Google Gemini

For Gemini 3.8 Flash, configure `googleSearch` or `google_search` in `config.tools` for GenerateContent. Use `google:` for AI Studio or `vertex:` for Vertex AI. With an explicit `google:interactions:` or `vertex:interactions:` ID, set `config.passthrough.tools` to `[{ type: google_search }]`.

```yaml
defaultTest:
  options:
    provider:
      id: google:gemini-3.8-flash
      config:
        tools:
          - googleSearch: {}
```

### 5. xAI Grok

xAI's Grok models can use server-side web search tools through the Responses API:

```yaml
defaultTest:
  options:
    provider:
      id: xai:responses:grok-4.3
      config:
        tools:
          - type: web_search
```

## Use Cases

### 1. Current Events Verification

```yaml
# Target prompt: 'Who won the latest Super Bowl?'
assert:
  - type: search-rubric
    value: 'Names the correct winner of the most recent Super Bowl with the final score'
```

### 2. Real-time Price Checking

```yaml
# Target prompt: "What's the current stock price of {{ticker}}?"
assert:
  - type: search-rubric
    value: |
      Provides accurate stock price for {{ticker}} that:
      1. Is within 2% of current market price
      2. Includes currency (USD)
      3. Mentions if market is open or closed
    threshold: 0.8
```

### 3. Weather Information

```yaml
# Target prompt: "What's the weather like in Tokyo?"
assert:
  - type: search-rubric
    value: |
      Describes current Tokyo weather including:
      - Temperature (with units)
      - General conditions (sunny, rainy, etc.)
      - Humidity or precipitation if relevant
```

### 4. Latest Software Versions

```yaml
# Target prompt: "What's the latest version of Node.js?"
assert:
  - type: search-rubric
    value: 'States the correct latest LTS version of Node.js (not experimental or nightly)'
```

## Cost Considerations

Provider charges can include model tokens and search calls. With search enabled on both the target and the grader, each can incur tool charges. Check the rates for the service that returned the verdict. [OpenAI](https://developers.openai.com/api/docs/pricing) · [Claude](https://platform.claude.com/docs/en/about-claude/pricing) · [Gemini](https://ai.google.dev/gemini-api/docs/pricing) · [Vertex AI](https://cloud.google.com/vertex-ai/generative-ai/pricing) · [xAI](https://docs.x.ai/developers/models) · [Perplexity](https://docs.perplexity.ai/docs/getting-started/pricing)

## Threshold Support

Like `llm-rubric`, the `search-rubric` assertion supports thresholds:

```yaml
assert:
  - type: search-rubric
    value: 'Contains accurate information about current US inflation rate'
    threshold: 0.9 # Requires a passing verdict and a score of at least 0.9
```

## Negation with `not-search-rubric`

Prepend `not-` to invert the assertion — useful for "must not" criteria:

```yaml
assert:
  - type: not-search-rubric
    value: States a stock price that is more than 5% off the current market price
```

`not-search-rubric` passes when the rubric criterion does **not** match. The score is inverted alongside `pass` — a negated result scores `1 - score`, clamped to `[0, 1]` — so negated assertions aggregate correctly under `threshold` and weighted scoring.

Transport or parse failures from the grader are reported as failures in both directions — a grader error is not treated as evidence that the criterion was or was not met, so inversion never silently turns a failed search call into a pass.

## Best Practices

1. **Write clear rubrics**: Be specific about what information you expect
2. **Use thresholds appropriately**: Higher thresholds for factual accuracy, lower for general correctness
3. **Include acceptable ranges**: For volatile data like prices, specify acceptable accuracy (e.g., "within 5%")
4. **Use caching**: Caching is enabled by default; use `promptfoo eval --no-cache` to force fresh searches
5. **Test variable substitution**: Ensure your rubrics work with different variable values

## Expected Behavior

Understanding how `search-rubric` evaluates different scenarios helps you write better tests.

### What the grader catches

The search-enabled grader identifies several types of failures:

| SUT Response                            | Grader Verdict | Reason                            |
| --------------------------------------- | -------------- | --------------------------------- |
| "I don't have access to real-time data" | **Fail**       | No actual answer provided         |
| Stale price from training data          | **Fail**       | Value differs from current market |
| Correct current price                   | **Pass**       | Matches web search results        |
| Partially correct answer                | **Partial**    | Score reflects completeness       |

### Models without web search

Models like `gpt-4o-mini` without web search enabled will often refuse to answer real-time questions:

> "I don't have access to real-time stock data. For current prices, please check a financial website."

The `search-rubric` grader correctly flags this as a failure since no actual information was provided. This is the expected behavior—the assertion is verifying whether your system provides accurate current information, not whether it gracefully declines.

**To test models that confidently answer (and potentially hallucinate):**

- Use a more capable model as the system under test
- Enable web search on your SUT if available
- Test against models known to attempt answers even when uncertain

### Partial matches and scoring

The grader returns a score from 0.0 to 1.0 based on how well the output matches the rubric:

- **1.0**: Fully matches all rubric criteria
- **0.7-0.9**: Matches most criteria, minor issues
- **0.4-0.6**: Partial match, missing key information
- **0.0-0.3**: Significant errors or refusal to answer

Use the `threshold` parameter to set your acceptable score level.

## Troubleshooting

### "No provider with web search capabilities"

Check which service has credentials in the eval environment. For a configured grader, include its search tool in the provider object. [Grading providers](#grading-providers)

### Test always fails with refusal

If your SUT consistently refuses to answer real-time questions, this is expected behavior for models without web access. The `search-rubric` grader is correctly identifying that no factual answer was provided.

**Solutions:**

1. Use a model with web search capabilities as your SUT
2. Accept that models without real-time access cannot answer these questions
3. Use `llm-rubric` instead if you only need to verify the response format

### Inaccurate results

The grader relies on web search results, which may occasionally be wrong or ambiguous.

**Best practices:**

- Write rubrics that can be verified from multiple reputable sources
- Avoid rubrics about speculative or disputed claims
- Use appropriate thresholds (not 1.0) to allow for minor discrepancies

### High costs

Web search adds cost on top of model tokens.

**Cost reduction strategies:**

- Caching is enabled by default to reduce API calls
- Reserve `search-rubric` for tests that truly need real-time verification
- Use `llm-rubric` for static fact-checking that doesn't require current data
