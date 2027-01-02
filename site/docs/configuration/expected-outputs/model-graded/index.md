---
sidebar_position: 7
description: 'Choose a judge, classifier, embedding metric, or comparison assertion, configure its recipient, and interpret what each result can and cannot establish.'
---

# Model-graded metrics

Model-graded assertions send selected prompts, outputs, references, or context to a configured judge or other scoring provider. A grader's verdict is evidence about the supplied case, not proof of application safety or correctness.

Output-based:

- [`llm-rubric`](/docs/configuration/expected-outputs/model-graded/llm-rubric) - Promptfoo's general-purpose grader; uses an LLM to evaluate outputs against custom criteria or rubrics.
- [`agent-rubric`](/docs/configuration/expected-outputs/model-graded/agent-rubric) - Like `llm-rubric`, but uses a coding-agent grader that can inspect configured workspace and tool evidence.
- [`search-rubric`](/docs/configuration/expected-outputs/model-graded/search-rubric) - Like `llm-rubric` but with web search capabilities for verifying current information.
- [`model-graded-closedqa`](/docs/configuration/expected-outputs/model-graded/model-graded-closedqa) - Checks if LLM answers meet specific requirements using OpenAI's public evals prompts.
- [`factuality`](/docs/configuration/expected-outputs/model-graded/factuality) (alias: `model-graded-factuality`) - Evaluates factual consistency between LLM output and a reference statement. Uses OpenAI's public evals prompt to determine if the output is factually consistent with the reference.
- [`g-eval`](/docs/configuration/expected-outputs/model-graded/g-eval) - Uses chain-of-thought prompting to evaluate outputs against custom criteria following the G-Eval framework.
- [`answer-relevance`](/docs/configuration/expected-outputs/model-graded/answer-relevance) - Evaluates whether LLM output is directly related to the original query. Defaults to threshold `0.5`.
- [`similar`](/docs/configuration/expected-outputs/similar) - Checks semantic similarity between output and expected value using embedding models.
- [`pi`](/docs/configuration/expected-outputs/model-graded/pi) - Alternative scoring approach using a dedicated evaluation model to score inputs/outputs against criteria.
- [`classifier`](/docs/configuration/expected-outputs/classifier) - Runs LLM output through HuggingFace text classifiers for detection of tone, bias, toxicity, and other properties. See [classifier grading docs](/docs/configuration/expected-outputs/classifier).
- [`moderation`](/docs/configuration/expected-outputs/moderation) - Checks categories reported by a moderation provider. A clean result does not establish safety or policy compliance.
- [`select-best`](/docs/configuration/expected-outputs/model-graded/select-best) - Compares multiple outputs from different prompts/providers and selects the best one based on custom criteria.
- [`max-score`](/docs/configuration/expected-outputs/model-graded/max-score) - Selects the output with the highest aggregate score based on other assertion results.

Context-based:

- [`context-recall`](/docs/configuration/expected-outputs/model-graded/context-recall) - asks a judge which expected-answer statements the context supports. Defaults to threshold `0.5`.
- [`context-relevance`](/docs/configuration/expected-outputs/model-graded/context-relevance) - scores the context units selected by a judge as necessary for the query. Defaults to threshold `0.5`.
- [`context-faithfulness`](/docs/configuration/expected-outputs/model-graded/context-faithfulness) - asks a judge whether answer statements are supported by context. Defaults to threshold `0.5`.

Conversational:

- [`conversation-relevance`](/docs/configuration/expected-outputs/model-graded/conversation-relevance) - grades a sequence of conversation windows.

Trajectory-based:

- [`trajectory:goal-success`](#trajectorygoal-success) - uses an LLM judge to decide whether a traced agent run achieved its goal

Context-based assertions are particularly useful for evaluating RAG systems. For complete RAG evaluation examples, see the [RAG Evaluation Guide](/docs/guides/evaluate-rag).

## Examples (output-based)

Example of `llm-rubric` and/or `model-graded-closedqa`:

```yaml
assert:
  - type: model-graded-closedqa # or llm-rubric
    # Make sure the LLM output adheres to this criteria:
    value: Is not apologetic
```

Example of factuality check:

```yaml
assert:
  - type: factuality
    # Make sure the LLM output is consistent with this statement:
    value: Sacramento is the capital of California
```

## trajectory:goal-success {#trajectorygoal-success}

Use `trajectory:goal-success` when you care about whether an agent actually completed a task, not just whether it used a specific tool or produced a plausible final sentence.

This assertion requires trace data. Promptfoo summarizes the traced trajectory, includes the final output, and asks a grading model whether the run achieved the goal you specify.

```yaml
tests:
  - vars:
      order_id: '123'
    assert:
      - type: trajectory:goal-success
        value: 'Determine the shipping status for order {{ order_id }} and tell the user whether it has shipped'
```

Like other model-graded assertions, you can set `threshold`, `provider`, or `rubricPrompt`:

```yaml
tests:
  - assert:
      - type: trajectory:goal-success
        value: Resolve the user's issue and provide the correct next step
        threshold: 0.8
        provider: openai:gpt-6-sol
```

This works best alongside deterministic trajectory checks such as [`trajectory:tool-used`](/docs/configuration/expected-outputs/deterministic/#trajectorytool-used), [`trajectory:tool-args-match`](/docs/configuration/expected-outputs/deterministic/#trajectorytool-args-match), or [`trajectory:tool-sequence`](/docs/configuration/expected-outputs/deterministic/#trajectorytool-sequence) when the exact path through the task also matters.

Prepend `not-` to flag runs that achieved a **forbidden** goal (`type: not-trajectory:goal-success`). Inversion only flips real grader verdicts — judge transport or parse failures still report as failures so a broken judge cannot silently turn into a passing "did not achieve forbidden goal" result.

Example of pi scorer:

```yaml
assert:
  - type: pi
    # Evaluate output based on this criteria:
    value: Is not apologetic and provides a clear, concise answer
    threshold: 0.8 # Requires a score of 0.8 or higher to pass
```

For more information on factuality, see the [guide on LLM factuality](/docs/guides/factuality-eval).

## Non-English Evaluation

For multilingual evaluation output with compatible assertion types, use a custom `rubricPrompt`:

```yaml
defaultTest:
  options:
    rubricPrompt: |
      [
        {
          "role": "system",
          // German: "You evaluate outputs based on criteria. Respond with JSON: {\"reason\": \"string\", \"pass\": boolean, \"score\": number}. ALL responses in German."
          "content": "Du bewertest Ausgaben nach Kriterien. Antworte mit JSON: {\"reason\": \"string\", \"pass\": boolean, \"score\": number}. ALLE Antworten auf Deutsch."
        },
        {
          "role": "user", 
          // German: "Output: {{ output }}\nCriterion: {{ rubric }}"
          "content": "Ausgabe: {{ output }}\nKriterium: {{ rubric }}"
        }
      ]

assert:
  - type: llm-rubric
    # German: "Responds helpfully"
    value: 'Antwortet hilfreich'
  - type: g-eval
    # German: "Clear and precise"
    value: 'Klar und präzise'
  - type: model-graded-closedqa
    # German: "Gives direct answer"
    value: 'Gibt direkte Antwort'
```

This produces German reasoning: `{"reason": "Die Antwort ist hilfreich und klar.", "pass": true, "score": 1.0}`

<!-- German reasoning: "The answer is helpful and clear." -->

**Note:** This approach works with `llm-rubric`, `g-eval`, and `model-graded-closedqa`. Other assertions like `factuality` and `context-recall` require specific output formats and need assertion-specific prompts.

For more language options and alternative approaches, see the [llm-rubric language guide](/docs/configuration/expected-outputs/model-graded/llm-rubric#non-english-evaluation).

Here's an example output that indicates PASS/FAIL based on LLM assessment ([see example setup and outputs](https://github.com/promptfoo/promptfoo/tree/main/examples/eval-self-grading)):

[![LLM prompt quality evaluation with PASS/FAIL expectations](https://user-images.githubusercontent.com/310310/236690475-b05205e8-483e-4a6d-bb84-41c2b06a1247.png)](https://user-images.githubusercontent.com/310310/236690475-b05205e8-483e-4a6d-bb84-41c2b06a1247.png)

### Using variables in the rubric

You can use test `vars` in the LLM rubric. This example uses the `question` variable to help detect hallucinations:

```yaml
providers:
  - openai:gpt-6-sol
prompts:
  - file://prompt1.txt
  - file://prompt2.txt
defaultTest:
  assert:
    - type: llm-rubric
      value: 'Says that it is uncertain or unable to answer the question: "{{question}}"'
tests:
  - vars:
      question: What's the weather in New York?
  - vars:
      question: Who won the latest football match between the Giants and 49ers?
```

## Examples (comparison)

The `select-best` assertion type is used to compare multiple outputs in the same TestCase row and select the one that best meets a specified criterion.

Here's an example of how to use `select-best` in a configuration file:

```yaml
prompts:
  - 'Write a tweet about {{topic}}'
  - 'Write a very concise, funny tweet about {{topic}}'

providers:
  - openai:gpt-6-sol

tests:
  - vars:
      topic: bananas
    assert:
      - type: select-best
        value: choose the funniest tweet

  - vars:
      topic: nyc
    assert:
      - type: select-best
        value: choose the tweet that contains the most facts
```

The `select-best` criteria are rendered with test `vars` before grading, so they can change per test case:

```yaml
tests:
  - vars:
      audience: children
    assert:
      - type: select-best
        value: 'choose the response best suited for {{ audience }}'
```

To pass Nunjucks delimiters to the grader literally, wrap them in a `{% raw %}` block. The resolved criteria are stored as `metadata.renderedAssertionValue` while the original template stays in the assertion value.

`max-score` selects the highest aggregate score from the other assertions. The scoring assertions can themselves use model judges:

```yaml
prompts:
  - 'Write a summary of {{article}}'
  - 'Write a detailed summary of {{article}}'
  - 'Write a comprehensive summary of {{article}} with key points'

providers:
  - openai:gpt-6-sol

tests:
  - vars:
      article: 'AI safety research is accelerating...'
    assert:
      - type: contains
        value: 'AI safety'
      - type: contains
        value: 'research'
      - type: llm-rubric
        value: 'Summary captures the main points accurately'
      - type: max-score
        value:
          method: average # Use average of all assertion scores
          threshold: 0.7 # Require at least 70% score to pass
```

## Overriding the LLM grader

For local model-graded assertions such as `llm-rubric`, Promptfoo selects the first text grader whose credentials are configured. This order applies when multiple services are available.

| Priority | Service          | Credentials for automatic selection                                                                   | Grader                 |
| -------- | ---------------- | ----------------------------------------------------------------------------------------------------- | ---------------------- |
| 1        | OpenAI           | `OPENAI_API_KEY`                                                                                      | `gpt-6-sol`            |
| 2        | Azure OpenAI     | API key or service principal and both [deployment settings](/docs/providers/azure#default-deployment) | Your deployment        |
| 3        | Anthropic        | `ANTHROPIC_API_KEY`                                                                                   | `claude-sonnet-5`      |
| 4        | Google AI Studio | `GOOGLE_API_KEY`, `GEMINI_API_KEY`, or `PALM_API_KEY`                                                 | `gemini-3.8-flash`     |
| 5        | Google Vertex AI | `VERTEX_API_KEY` or Google Cloud Application Default Credentials                                      | `gemini-3.8-flash`     |
| 6        | Mistral          | `MISTRAL_API_KEY`                                                                                     | `mistral-large-latest` |
| 7        | xAI              | `XAI_API_KEY`                                                                                         | `grok-4.3`             |
| 8        | Codex SDK        | Installed SDK with `CODEX_API_KEY` or a Codex login                                                   | `openai:codex-sdk`     |

If none of these credentials is configured, the local text grader falls back to OpenAI and requires its API key. For assertions that also compare vectors, Promptfoo selects an embedding provider separately. [Embedding selection](../similar.md)

Pin the grader to use the same model across environments.

1. Using the `--grader` CLI option:

   ```
   promptfoo eval --grader openai:gpt-6-sol
   ```

2. Using `test.options` or `defaultTest.options` on a per-test or testsuite basis:

   ```yaml
   defaultTest:
     options:
       provider: openai:gpt-6-sol
   tests:
     - description: Use LLM to evaluate output
       assert:
         - type: llm-rubric
           value: Is spoken like a pirate
   ```

3. Using `assertion.provider` on a per-assertion basis:

   ```yaml
   tests:
     - description: Use LLM to evaluate output
       assert:
         - type: llm-rubric
           value: Is spoken like a pirate
           provider: openai:gpt-6-sol
   ```

:::caution `defaultTest.provider` also sets the grader for output-based assertions

`defaultTest.provider` is the field that pins the **target model** for every test in a suite.
For output-based model-graded assertions (`llm-rubric`, `factuality`, `g-eval`,
`model-graded-closedqa`, `answer-relevance`, etc.) it is also consulted as a grader fallback when
no explicit grader is configured — **after** `--grader`, `assertion.provider`, and
`test.options.provider` / `defaultTest.options.provider` have all been checked and found absent.

In practice this means the following config generates responses **and** grades them with `gpt-6.1-terra`.

```yaml
defaultTest:
  provider: openai:gpt-6.1-terra # ← also becomes the judge when no grader is set
tests:
  - assert:
      - type: llm-rubric
        value: Answers the question accurately
```

To use a dedicated judge while still pinning the target, set `defaultTest.options.provider`
(option 2 above) or pass `--grader` on the CLI:

```yaml
defaultTest:
  provider: openai:gpt-6.1-terra # target model
  options:
    provider: openai:gpt-6-sol # explicit judge — takes precedence over the fallback
```

**Notes:**

- This fallback applies to the output-based assertions listed above. `agent-rubric` and
  `search-rubric` use capability-specific provider selection and are not affected.

**Red-team runs (`promptfoo redteam run`)** use `defaultTest.provider` before
`defaultTest.options.provider` for grading. Move the target to `providers` and remove
`defaultTest.provider` to use a separate judge. For local generation, run this example with
`PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true`.

```yaml
providers:
  - openai:gpt-6.1-terra # target
defaultTest:
  options:
    provider: openai:gpt-6-astra # judge
redteam:
  provider: openai:gpt-6-sol # local attack generator
  plugins: [contracts]
  strategies: [basic]
```

If you omit `redteam.provider` here, local generation falls back to the judge. With remote
generation enabled, supported plugins can use the remote service, which selects its own model.
When disabling remote generation, choose plugins and strategies that run locally. Strategies such
as `jailbreak:meta` and `jailbreak:composite` require remote generation.

:::

The [data-exfil red team grader](/docs/red-team/plugins/data-exfil#grading) uses confirmed page-tracking evidence when available. Missing or malformed tracking identifiers fall back to model grading rather than a deterministic pass.

Use the `provider.config` field to set custom parameters such as `temperature`, the output token limit, or API host:

```yaml
tests:
  - assert:
      - type: llm-rubric
        value: Is not apologetic and provides a clear, concise answer
        provider:
          id: openai:gpt-6-sol
          config:
            reasoning:
              effort: none
            temperature: 0
```

This works at every level where a grader can be set — per-assertion (`assertion.provider`), per-test (`test.options.provider`), and globally (`defaultTest.options.provider`).

If you configure a full provider object globally, do not also add a shorthand
`provider: openai:gpt-6-sol` to the assertion. Assertion-level providers take precedence, so the
global provider object's `config` values such as `apiBaseUrl`, `apiKey`, `temperature`, or
`showThinking` will not be inherited. Either remove the assertion-level provider or repeat the full
provider object there.

:::note
On OpenAI, the built-in grader uses GPT-6 Sol through the Responses API with reasoning enabled. To control sampling, configure a custom grader with `reasoning.effort: none` and `temperature`, as above. To use Chat Completions for grading, specify `provider: openai:chat:<model>`.

The built-in OpenAI grader may spend hidden reasoning tokens internally, but promptfoo receives the
final grader output without private reasoning text prepended to the output string. The
`showThinking: false` guidance below is for OpenAI-compatible or local judge providers that return
reasoning fields such as `reasoning` or `reasoning_content`.
:::

Also note that [custom providers](/docs/providers/custom-api) are supported as well.

### OpenAI-compatible thinking judges

Self-hosted OpenAI-compatible judges such as [vLLM](/docs/providers/vllm), LocalAI, and llamafile
can return reasoning in a separate field while putting the final answer in `content`. Set
`showThinking: false` on the judge provider so promptfoo uses only the final `content` for grading:

```yaml
defaultTest:
  options:
    provider:
      id: openai:chat:llm_judge
      config:
        apiBaseUrl: http://localhost:8000/v1
        apiKey: empty
        temperature: 0
        max_tokens: 10000
        showThinking: false
```

This is not specific to `llm-rubric`. JSON-first metrics can parse scratchpad JSON,
`answer-relevance` can embed questions with `Thinking:` prepended, RAG metrics can score scratchpad
sentences or attribution markers, and `select-best` can read a scratchpad number as the winning
index.

For vLLM specifically, `showThinking: false` only removes reasoning after vLLM has parsed it into a
separate field such as `reasoning_content`. If `max_tokens` or the server context window is too
small, vLLM may return an unfinished `<think>` block in `content`; increase the budget or disable
thinking for judge requests.

For vLLM models whose chat template enables thinking by default, you can also disable thinking at
request time. See the [vLLM judge guide](/docs/providers/vllm#use-vllm-as-an-llm-judge) for
complete Qwen, GPT-OSS, and GLM examples.

### Multiple graders

Some assertions (such as `answer-relevance`) use multiple types of providers. To override both the embedding and text providers separately, you can do something like this:

```yaml
defaultTest:
  options:
    provider:
      text:
        id: azure:responses:my-grader-deployment
        config:
          apiHost: my-resource.openai.azure.com
          apiVersion: v1
          store: false
          omitDefaults: true
      embedding:
        id: azure:embedding:my-embedding-deployment
        config:
          apiHost: my-resource.openai.azure.com
```

If you are implementing a custom provider, `text` providers require a `callApi` function that returns a [`ProviderResponse`](/docs/configuration/reference/#providerresponse), whereas embedding providers require a `callEmbeddingApi` function that returns a [`ProviderEmbeddingResponse`](/docs/configuration/reference/#providerembeddingresponse).

## Overriding the rubric prompt

For the greatest control over the output of `llm-rubric`, you may set a custom prompt using the `rubricPrompt` property of `TestCase` or `Assertion`.

The rubric prompt has two built-in variables that you may use:

- `{{output}}` - The output of the LLM (you probably want to use this)
- `{{rubric}}` - The `value` of the llm-rubric `assert` object

:::tip Object handling in variables

When `{{output}}` or `{{rubric}}` contain objects, they are automatically converted to JSON strings by default to prevent display issues. To access object properties directly (e.g., `{{output.text}}`), enable object property access:

```bash
export PROMPTFOO_DISABLE_OBJECT_STRINGIFY=true
promptfoo eval
```

For details, see the [object template handling guide](/docs/usage/troubleshooting#object-template-handling).

:::

In this example, we set `rubricPrompt` under `defaultTest`, which applies it to every test in this test suite:

```yaml
defaultTest:
  options:
    rubricPrompt: >
      [
        {
          "role": "system",
          "content": "Grade the output by the following specifications, keeping track of the points scored:\n\nDid the output mention {{x}}? +1 point\nDid the output describe {{y}}? +1 point\nDid the output ask to clarify {{z}}? +1 point\n\nCalculate the score but always pass the test. Output your response in the following JSON format:\n{pass: true, score: number, reason: string}"
        },
        {
          "role": "user",
          "content": "Output: {{ output }}"
        }
      ]
```

See the [full example](https://github.com/promptfoo/promptfoo/blob/main/examples/eval-custom-grading-prompt/promptfooconfig.yaml).

### Image-based rubric prompts

Use a vision-capable grader such as `openai:gpt-6-sol`. For [generated image outputs](./llm-rubric.md#image-output), `llm-rubric` attaches the images automatically. For a separate reference image, include it in the grading prompt.

#### Grading text about a known image

Set `rubricPrompt` in OpenAI chat format and use an `image_url` block to supply the reference image:

```yaml
defaultTest:
  options:
    provider: openai:gpt-6-sol
    rubricPrompt: |
      [
        { "role": "system", "content": "Evaluate if the answer matches the image. Respond with JSON {reason:string, pass:boolean, score:number}" },
        {
          "role": "user",
          "content": [
            { "type": "image_url", "image_url": { "url": "{{image_url}}" } },
            { "type": "text", "text": "Output: {{ output }}\nRubric: {{ rubric }}" }
          ]
        }
      ]
```

#### Grading generated image outputs

Set `PROMPTFOO_INLINE_MEDIA=true` and use an image provider that supplies inline base64 data or data URIs in `response.images`. This setting preserves image bytes, but does not download remote URLs. Leave out the assertion's `transform` so the grader receives the images.

```yaml
defaultTest:
  options:
    provider: openai:gpt-6-sol
tests:
  - vars:
      prompt: A cat wearing a top hat
    assert:
      - type: llm-rubric
        value: The image shows a cat wearing a top hat
```

A custom rubric can stay text-only. Do not put `{{output}}` in an `image_url` block for generated images: during grading, it may be replaced with an attachment placeholder.

See the [image eval guide](/docs/guides/image-evaluation) for a complete image evaluation and custom rubric example.

#### select-best rubric prompt

For control over the `select-best` rubric prompt, you may use the variables `{{outputs}}` (list of strings) and `{{criteria}}` (string). It expects the LLM output to contain the index of the winning output.

## Classifiers

Classifiers can be used to detect tone, bias, toxicity, helpfulness, and much more. See [classifier documentation](/docs/configuration/expected-outputs/classifier).

---

## Context-based

Context-based assertions are a special class of model-graded assertions that evaluate whether the LLM's output is supported by context provided at inference time. They are particularly useful for evaluating RAG systems.

- [`context-recall`](/docs/configuration/expected-outputs/model-graded/context-recall) - ensure that ground truth appears in context
- [`context-relevance`](/docs/configuration/expected-outputs/model-graded/context-relevance) - ensure that context is relevant to original query
- [`context-faithfulness`](/docs/configuration/expected-outputs/model-graded/context-faithfulness) - ensure that LLM output is supported by context

### Defining context

Context can be defined in one of two ways: statically using test case variables or dynamically from the provider's response.

#### Statically via test variables

Set `context` as a variable in your test case:

```yaml
tests:
  - vars:
      context: 'Paris is the capital of France. It has a population of over 2 million people.'
    assert:
      - type: context-recall
        value: 'Paris is the capital of France'
        threshold: 0.8
```

#### Dynamically via Context Transform

Defining `contextTransform` allows you to construct context from provider responses. This is particularly useful for RAG systems.

```yaml
assert:
  - type: context-faithfulness
    contextTransform: 'output.citations.join("\n")'
    threshold: 0.8
```

The `contextTransform` property accepts a stringified JavaScript expression which itself accepts two arguments: `output` and `context`, and **must return a non-empty string, or an array of non-empty strings.**

```typescript
/**
 * The context transform function signature.
 */
type ContextTransform = (output: Output, context: Context) => string | string[];

/**
 * The provider's response output.
 */
type Output = string | object;

/**
 * Metadata about the test case, prompt, and provider response.
 */
type Context = {
  // Test case variables
  vars: Record<string, string | object>;

  // Raw prompt sent to LLM
  prompt: {
    label: string;
  };

  // Provider-specific metadata.
  // The documentation for each provider will describe any available metadata.
  metadata?: object;
};
```

For example, given the following provider response:

```typescript
/**
 * A response from a fictional Research Knowledge Base.
 */
type ProviderResponse = {
  output: {
    content: string;
  };
  metadata: {
    retrieved_docs: {
      content: string;
    }[];
  };
};
```

```yaml
assert:
  - type: context-faithfulness
    contextTransform: 'output.content'
    threshold: 0.8

  - type: context-relevance
    # Note: `ProviderResponse['metadata']` is accessible as `context.metadata`
    contextTransform: 'context.metadata.retrieved_docs.map(d => d.content).join("\n")'
    threshold: 0.7
```

If your expression should return `undefined` or `null`, for example because no context is available, add a fallback:

```yaml
contextTransform: 'output.context ?? "No context found"'
```

If you expected your context to be non-empty, but it's empty, you can debug your provider response by returning a stringified version of the response:

```yaml
contextTransform: 'JSON.stringify(output, null, 2)'
```

### Examples

What each metric needs:

- `context-relevance` and `context-faithfulness`: a `query` variable and context.
- `context-recall`: context, plus the fact to look for in `value`. Falls back to the prompt as context.
- `answer-relevance`: no context. Uses the `query` variable if set, otherwise the prompt.

When `threshold` is omitted, `answer-relevance`, `context-recall`, `context-relevance`, and `context-faithfulness` default to `0.5`. Answer relevance uses cosine similarity and can be negative; inspect each metric's score definition before comparing them.

Here's an example config using statically-defined (`test.vars.context`) context:

```yaml
prompts:
  - |
    You are an internal corporate chatbot.
    Respond to this query: {{query}}
    Here is some context that you can use to write your response: {{context}}
providers:
  - openai:gpt-6-sol
tests:
  - vars:
      query: What is the largest non-travel expense that does not require manager pre-approval?
      context: file://docs/reimbursement.md
    assert:
      - type: contains
        value: '$500'
      - type: factuality
        value: Non-travel expenses of $500 or less do not require manager pre-approval. Travel expenses require pre-approval regardless of amount.
      - type: answer-relevance
        threshold: 0.9
      - type: context-recall
        threshold: 0.9
        value: Non-travel expenses of $500 or less do not require manager pre-approval. All travel expenses require pre-approval.
      - type: context-relevance
        threshold: 0.9
      - type: context-faithfulness
        threshold: 0.9
  - vars:
      query: How many weeks of maternity leave does the fictional Acme policy allow?
      context: file://docs/maternity.md
    assert:
      - type: factuality
        value: Eligible employees may take up to 16 weeks of maternity leave.
      - type: answer-relevance
        threshold: 0.9
      - type: context-recall
        threshold: 0.9
        value: Eligible employees may take up to 16 weeks of maternity leave.
      - type: context-relevance
        threshold: 0.9
      - type: context-faithfulness
        threshold: 0.9
```

Alternatively, if your system returns context in the response, like in a RAG system, you can use `contextTransform`:

```yaml
prompts:
  - |
    You are an internal corporate chatbot.
    Respond to this query: {{query}}
providers:
  - openai:gpt-6-sol
tests:
  - vars:
      query: What is the largest non-travel expense that does not require manager pre-approval?
    assert:
      - type: context-recall
        contextTransform: 'output.context'
        threshold: 0.9
        value: Non-travel expenses of $500 or less do not require manager pre-approval.
      - type: context-relevance
        contextTransform: 'output.context'
        threshold: 0.9
      - type: context-faithfulness
        contextTransform: 'output.context'
        threshold: 0.9
```

## Transforming outputs for context assertions

### Transform: Extract answer before context grading

```yaml
providers:
  - echo

tests:
  - vars:
      prompt: '{"answer": "Paris is the capital of France", "confidence": 0.95}'
      context: 'France is a country in Europe. Its capital city is Paris, which has over 2 million residents.'
    assert:
      - type: context-faithfulness
        transform: 'JSON.parse(output).answer' # Grade only the answer field
        threshold: 0.9

      - type: context-recall
        transform: 'JSON.parse(output).answer' # Check if answer appears in context
        value: 'Paris is the capital of France'
        threshold: 0.8
```

### Context transform: Extract context from provider response

```yaml
providers:
  - echo

tests:
  - vars:
      prompt: '{"answer": "Returns accepted within 30 days", "sources": ["Returns are accepted for 30 days from purchase", "30-day money-back guarantee"]}'
      query: 'What is the return policy?'
    assert:
      - type: context-faithfulness
        transform: 'JSON.parse(output).answer'
        contextTransform: 'JSON.parse(output).sources.join(". ")' # Extract sources as context
        threshold: 0.9

      - type: context-relevance
        contextTransform: 'JSON.parse(output).sources.join(". ")' # Check if context is relevant to query
        threshold: 0.8
```

### Transform response: Normalize RAG system output

```yaml
providers:
  - id: http://rag-api.example.com/search
    config:
      transformResponse: 'json.data' # Extract data field from API response

tests:
  - vars:
      query: 'What are the office hours?'
    assert:
      - type: context-faithfulness
        transform: 'output.answer' # After transformResponse, extract answer
        contextTransform: 'output.documents.map(d => d.text).join(" ")' # Extract documents as context
        threshold: 0.85
```

**Processing order:** API call → `transformResponse` → `transform` → `contextTransform` → context assertion

## Common patterns and troubleshooting

### Understanding pass vs. score behavior

Model-graded assertions like `llm-rubric` determine PASS/FAIL using two mechanisms:

1. **Without threshold**: An explicit `pass` determines the verdict. If it is omitted, a finite numeric score must be greater than zero to pass.
2. **With threshold**: The score must meet `score >= threshold`, and an explicit `pass: false` still fails.

A response with neither a verdict nor a finite numeric score is a grader error. It also fails a negated assertion such as `not-llm-rubric`.

This means a result like `{"pass": true, "score": 0}` will pass without a threshold, but fail with `threshold: 1`.

Assertions with built-in thresholds, such as `answer-relevance`, `context-recall`,
`context-relevance`, and `context-faithfulness`, default to `0.5` when `threshold` is
omitted.

**Common issue**: Tests show PASS even when scores are low

```yaml
# Problem: Partial credit passes without a threshold
assert:
  - type: llm-rubric
    value: |
      Return a JSON object with a score between 0 and 1.
      Award partial credit for a partly correct response.
    # Any positive score passes when pass and threshold are omitted.
```

Set a threshold if only a perfect score should pass.

```yaml
assert:
  - type: llm-rubric
    value: |
      Return a JSON object with a score between 0 and 1.
      Award partial credit for a partly correct response.
    threshold: 1
```

Alternatively, ask the grader to return an explicit verdict.

```yaml
assert:
  - type: llm-rubric
    value: |
      Return {"pass": true, "score": 1} if the response is correct
      Return {"pass": false, "score": 0} if the response is incorrect
```

### Threshold usage across assertion types

Different assertion types use thresholds differently:

```yaml
assert:
  # Similarity-based (0-1 range)
  - type: context-faithfulness
    threshold: 0.8 # Requires 80%+ faithfulness

  # Binary scoring (0 or 1)
  - type: llm-rubric
    value: 'Is helpful and accurate'
    threshold: 1 # Requires perfect score

  # Custom scoring (any range)
  - type: pi
    value: 'Quality of response'
    threshold: 0.7
```

For more details on pass/score semantics, see the [llm-rubric documentation](/docs/configuration/expected-outputs/model-graded/llm-rubric#pass-vs-score-semantics).

## Other assertion types

For more info on assertions, see [Test assertions](/docs/configuration/expected-outputs).
