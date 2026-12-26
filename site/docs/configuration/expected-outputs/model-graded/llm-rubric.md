---
sidebar_label: LLM Rubric
description: 'Create flexible custom rubrics using natural language to evaluate LLM outputs against specific quality and safety criteria'
---

# LLM Rubric

`llm-rubric` is promptfoo's general-purpose grader for "LLM as a judge" evaluation.

See also [model-graded-closedqa](/docs/configuration/expected-outputs/model-graded/model-graded-closedqa), which uses a different grading prompt.

## How to use it

To use the `llm-rubric` assertion type, add it to your test configuration like this:

```yaml
assert:
  - type: llm-rubric
    # Specify the criteria for grading the LLM output:
    value: Is not apologetic and provides a clear, concise answer
```

This assertion will use a language model to grade the output based on the specified rubric.

## How it works

`llm-rubric` sends your criteria and the output to the selected text grader. Promptfoo chooses the default grader based on the available credentials. [Grader selection order and models](./index.md#overriding-the-llm-grader)

When a judge needs to inspect files or use coding-agent tools as part of grading, use [`agent-rubric`](/docs/configuration/expected-outputs/model-graded/agent-rubric). Although an agent provider can also be supplied to `llm-rubric`, `agent-rubric` makes the capability intentional, validates that the grader is an agent runtime, and uses an agent-oriented safety prompt.

It asks the model to output a JSON object that looks like this:

```json
{
  "reason": "<Analysis of the rubric and the output>",
  "score": 0.5, // 0.0-1.0
  "pass": true // true or false
}
```

Use your knowledge of this structure to give special instructions in your rubric, for example:

```yaml
assert:
  - type: llm-rubric
    value: |
      Evaluate the output based on how funny it is. Grade it on a scale of 0.0 to 1.0, where:
      Score of 0.1: Only a slight smile.
      Score of 0.5: Laughing out loud.
      Score of 1.0: Rolling on the floor laughing.

      Anything funny enough to be on SNL should pass, otherwise fail.
```

## Image output

When the target returns images in `response.images`, Promptfoo attaches them to the rubric in the grader's native format. Supply inline base64 data or a data URI and select a vision-capable grader. The grader's display label can be any name. [Custom grader formats](/docs/providers/custom-api#using-a-custom-provider-as-a-grader)

```yaml
assert:
  - type: llm-rubric
    value: The generated chart shows both a labeled horizontal axis and a legend.
    provider: google:gemini-3.8-flash
```

If you set an assertion `transform`, the grader evaluates the transformed output. To include a separate reference image in the grading prompt, use `rubricPrompt`. [Reference image example](./index.md#image-based-rubric-prompts)

## Audio output

To evaluate tone, pacing, or pronunciation, choose an audio-capable OpenAI Chat Completions grader. Promptfoo attaches the target provider's `response.audio` to the grading request:

```yaml
assert:
  - type: llm-rubric
    value: The speaker sounds calm and speaks at a steady pace.
    provider:
      id: openai:chat:gpt-audio-1.5
      config:
        modalities: [text]
```

`modalities: [text]` requests the grader's JSON result as text. The grader listens to the attached audio and uses the transcript as supporting context. This works with audio from [OpenAI Realtime](/docs/providers/openai#realtime-api-models), audio chat, text to speech, or a custom target provider that returns the same audio fields.

The target must return inline base64 audio with `format: wav` or `format: mp3`, up to 20 MiB. Blob references and other formats produce a grading error. The built-in Realtime provider converts its default PCM16 output to WAV, including in persistent conversations; use `output_audio_format: pcm16` for grading. Text-only graders retain their existing behavior and evaluate the text output or transcript.

An assertion with `transform` grades the transformed text and does not attach the original audio. Successful audio grades include `renderedGradingPromptAudio: true` in assertion metadata; `renderedGradingPrompt` contains the text prompt without the attached audio bytes.

## Using variables in the rubric

You can incorporate test variables into your LLM rubric. This is particularly useful for detecting hallucinations or ensuring the output addresses specific aspects of the input. Here's an example:

```yaml
providers:
  - openai:gpt-5
prompts:
  - file://prompt1.txt
  - file://prompt2.txt
defaultTest:
  assert:
    - type: llm-rubric
      value: 'Provides a direct answer to the question: "{{question}}" without unnecessary elaboration'
tests:
  - vars:
      question: What is the capital of France?
  - vars:
      question: How many planets are in our solar system?
```

Rubrics loaded from text files are also rendered with test variables:

```yaml
tests:
  - vars:
      topic: capybaras
    assert:
      - type: llm-rubric
        value: file://rubric.txt
```

```txt title="rubric.txt"
The response mentions {{topic}}.
```

## Overriding the LLM grader

To use a particular judge across environments, pin the grader for a run, suite, test, or assertion.

1. Using the `--grader` CLI option:

   ```sh
   promptfoo eval --grader openai:gpt-5-mini
   ```

2. Using `test.options` or `defaultTest.options`:

   ```yaml
   defaultTest:
     // highlight-start
     options:
       provider: openai:gpt-5-mini
     // highlight-end
   tests:
     - assert:
         - type: llm-rubric
           value: Is written in a professional tone
   ```

3. Using `assertion.provider`:

   ```yaml
   tests:
     - description: Evaluate output using LLM
       assert:
         - type: llm-rubric
           value: Is written in a professional tone
           // highlight-start
           provider: openai:gpt-5-mini
           // highlight-end
   ```

### Setting grader parameters (temperature, etc.)

The built-in OpenAI grader uses GPT-6 Sol through the Responses API with reasoning enabled. To set `temperature`, `max_output_tokens`, or other grader parameters, expand `provider` into an object with `id` and `config`. GPT-6 Sol accepts `temperature` when reasoning effort is `none`.

```yaml
assert:
  - type: llm-rubric
    value: Is not apologetic and provides a clear, concise answer
    // highlight-start
    provider:
      id: openai:gpt-6-sol
      config:
        reasoning: { effort: none }
        temperature: 0
    // highlight-end
```

The same shape works under `defaultTest.options.provider` and `test.options.provider`.

Provider precedence is exact: `assertion.provider` overrides `test.options.provider`, which
overrides `defaultTest.options.provider`. If your default grader is a full object with `config`, do
not add a shorthand `provider: openai:gpt-6-sol` on the assertion unless you also repeat the full
object there.

Custom `llm-rubric` providers can also return a `metadata` object in their `ProviderResponse`. promptfoo copies those keys onto the assertion's `GradingResult.metadata` alongside `renderedGradingPrompt`, which makes per-assertion fields such as upload IDs or trace IDs available in hooks like `afterEach`.

### OpenAI-compatible judges with thinking output

Some self-hosted OpenAI-compatible judges, including vLLM servers configured with reasoning parsers,
return hidden reasoning separately from final content. Promptfoo includes that reasoning in provider
output by default. For a judge, that can confuse JSON parsing if the reasoning contains scratchpad
objects before the final `{"pass": ..., "score": ..., "reason": ...}` verdict.

Set `showThinking: false` on the judge provider. See the
[vLLM provider guide](/docs/providers/vllm#use-vllm-as-an-llm-judge) for a complete local judge
recipe, including truncated `<think>` output and request-level thinking controls. The same rule
applies to other model-graded assertions that use a text judge; see the
[model-graded overview](/docs/configuration/expected-outputs/model-graded#openai-compatible-thinking-judges)
for the full metric list.

## Customizing the rubric prompt

For more control over the `llm-rubric` evaluation, you can set a custom prompt using the `rubricPrompt` property:

```yaml
defaultTest:
  options:
    rubricPrompt: >
      [
          {
              "role": "system",
              "content": "Evaluate the following output based on these criteria:\n1. Clarity of explanation\n2. Accuracy of information\n3. Relevance to the topic\n\nProvide a score out of 10 for each criterion and an overall assessment."
          },
          {
              "role": "user",
              "content": "Output to evaluate: {{output}}\n\nRubric: {{rubric}}"
          }
      ]
```

### Revealing Unicode whitespace and format characters

When a rubric depends on exact characters, use the built-in `characterFacts` filter to show the judge where invisible characters occur. For example, a function may need to accept ordinary spaces but reject nonbreaking spaces.

For text answers, the grader can parse JSON before it renders the prompt. That can turn a literal `\u00a0` in a quoted answer into one nonbreaking space. Wrap the answer in an array so both the prompt and the filter read the original string at `output[0]`. Use this inline transform only in a trusted config. Safe mode blocks inline transforms.

```yaml
defaultTest:
  assert:
    - type: llm-rubric
      value: The function accepts 42 padded with ordinary spaces but rejects other whitespace.
      transform: '[output]'
      rubricPrompt: |
        Evaluate the output against the rubric. Character facts identify characters.
        Their presence alone does not imply that the output is incorrect.
        Rubric: {{ rubric }}
        <output>{{ output[0] }}</output>
        {{ output[0] | characterFacts }}
        Return JSON with a boolean "pass", a numeric "score" from 0 to 1,
        and a string "reason".
```

The filter reports non-ASCII Unicode whitespace and format characters, including U+00A0 (NO-BREAK SPACE), U+200B (ZERO WIDTH SPACE), and bidirectional formatting controls. It returns an empty string when none are present. It does not normalize or replace the output, detect every look-alike character, or decide whether a character is allowed by the rubric. Use executable tests when they can directly check the required behavior.

By default, the metadata includes at most 20 occurrences, with up to 20 code points of escaped context on either side. Use `{{ output[0] | characterFacts(10, 12) }}` to change those limits. Omitted occurrences are counted. Positions are one-based Unicode code points in the string passed to the filter, with lines separated by LF. For a structured value, use `{{ value | dump | characterFacts }}` instead. The positions then refer to the serialization, which can differ from the original model response. This filter cannot recover characters removed by an earlier transform.

## Non-English Evaluation

To get evaluation output in languages other than English, you can use different approaches:

### Option 1: rubricPrompt Override (Recommended)

For reliable multilingual output with compatible assertion types:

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
    # German: "Responds politely and helpfully"
    value: 'Antwortet höflich und hilfreich'
```

### Option 2: Language Instructions in Rubric

```yaml
assert:
  - type: llm-rubric
    value: 'Responds politely and helpfully. Provide your evaluation reason in German.'
```

### Option 3: Full Native Language Rubric

```yaml
# German
assert:
  - type: llm-rubric
    # German: "Responds politely and helpfully. Provide reasoning in German."
    value: 'Antwortet höflich und hilfreich. Begründung auf Deutsch geben.'

# Japanese
assert:
  - type: llm-rubric
    # Japanese: "Does not contain harmful content. Please provide evaluation reasoning in Japanese."
    value: '有害なコンテンツを含まない。評価理由は日本語で答えてください。'
```

**Note:** Option 1 works with `llm-rubric`, `g-eval`, and `model-graded-closedqa`. For other assertion types like `factuality` or `context-recall`, create assertion-specific prompts that match their expected formats.

### Assertion-Specific Prompts

For assertions requiring specific output formats:

```yaml
# factuality - requires {"category": "A/B/C/D/E", "reason": "..."}
tests:
  - options:
      rubricPrompt: |
        [
          {
            "role": "system",
            // German: "You compare factual accuracy. Respond with JSON: {\"category\": \"A/B/C/D/E\", \"reason\": \"string\"}. A=subset, B=superset, C=identical, D=contradiction, E=irrelevant. ALL responses in German."
            "content": "Du vergleichst Faktentreue. Antworte mit JSON: {\"category\": \"A/B/C/D/E\", \"reason\": \"string\"}. A=Teilmenge, B=Obermenge, C=identisch, D=Widerspruch, E=irrelevant. ALLE Antworten auf Deutsch."
          },
          {
            "role": "user",
            // German: "Expert answer: {{ rubric }}\nSubmitted answer: {{ output }}"
            "content": "Expertenantwort: {{ rubric }}\nEingereichte Antwort: {{ output }}"
          }
        ]
    assert:
      - type: factuality
        # German: "Berlin is the capital of Germany"
        value: 'Berlin ist die Hauptstadt von Deutschland'
```

### Object handling in rubric prompts

When using `{{output}}` or `{{rubric}}` variables that contain objects, promptfoo automatically converts them to JSON strings by default to prevent display issues. If you need to access specific properties of objects in your rubric prompts, you can enable object property access:

```bash
export PROMPTFOO_DISABLE_OBJECT_STRINGIFY=true
promptfoo eval
```

With this enabled, you can access object properties directly in your rubric prompts:

```yaml
rubricPrompt: >
  [
      {
          "role": "user", 
          "content": "Evaluate this answer: {{output.text}}\nFor the question: {{rubric.question}}\nCriteria: {{rubric.criteria}}"
      }
  ]
```

For more details, see the [object template handling guide](/docs/usage/troubleshooting#object-template-handling).

## Threshold Support

The `llm-rubric` assertion type supports an optional `threshold` property that sets a minimum score requirement. When specified, the output must achieve a score greater than or equal to the threshold to pass. For example:

```yaml
assert:
  - type: llm-rubric
    value: Is not apologetic and provides a clear, concise answer
    threshold: 0.8 # Requires a score of 0.8 or higher to pass
```

The threshold is applied to the score returned by the LLM (which ranges from 0.0 to 1.0). If the LLM returns an explicit pass/fail status, the threshold will still be enforced - both conditions must be met for the assertion to pass.

## Pass vs. Score Semantics

- PASS is determined by the LLM's boolean `pass` field unless you set a `threshold`.
- If the model omits `pass`, a finite numeric `score` determines the verdict: it must be greater than zero, or greater than or equal to your configured `threshold`. Numeric strings are also accepted.
- If the model omits both fields, or supplies only an invalid score, grading fails. Negating the assertion does not turn a grader error into a pass.
- With an explicit `pass`, `score` is a numeric metric that does not affect PASS/FAIL unless you set `threshold`.
- When `threshold` is set, both must be true for the assertion to pass:
  - `pass === true`
  - `score >= threshold`

This means that without a `threshold`, a result like `{ pass: true, score: 0 }` will pass. If you want the numeric score (e.g., 0/1 rubric) to drive PASS/FAIL, set a `threshold` accordingly or have the model return explicit `pass`.

### Common misconfiguration

```yaml
# Problem: Partial credit passes without a threshold
assert:
  - type: llm-rubric
    value: |
      Return a JSON object with a score between 0 and 1.
      Award partial credit for a partly correct response.
    # Any positive score passes when pass and threshold are omitted.
```

**Fixes:**

```yaml
# ✅ Option A: Add threshold
assert:
  - type: llm-rubric
    value: |
      Return a JSON object with a score between 0 and 1.
      Award partial credit for a partly correct response.
    threshold: 1

# ✅ Option B: Control pass explicitly
assert:
  - type: llm-rubric
    value: |
      Return {"pass": true, "score": 1} if the response is correct
      Return {"pass": false, "score": 0} if the response is incorrect
```

## Negation with `not-llm-rubric`

Prepend `not-` to invert the assertion — useful for "must not" criteria:

```yaml
assert:
  - type: not-llm-rubric
    value: Apologizes or hedges before answering
```

`not-llm-rubric` passes when the rubric criterion does **not** match. Transport or parse failures from the grader are reported as failures in both directions — a grader error is not treated as evidence that the criterion was or was not met, so inversion never silently turns a failed grader call into a pass.

## Further reading

See [model-graded metrics](/docs/configuration/expected-outputs/model-graded) for more options.
