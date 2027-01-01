---
sidebar_label: Mistral AI
title: Mistral AI Provider - Complete Guide to Models, Reasoning, and API Integration
description: Configure Mistral AI models with reasoning controls, multimodal capabilities, function calling, and OpenAI-compatible APIs
keywords:
  [
    mistral ai,
    mistral reasoning,
    openai alternative,
    llm evaluation,
    function calling,
    multimodal ai,
    code generation,
    mistral api,
  ]
---

# Mistral AI

Use `mistral:<model-id>` to call the [Mistral chat API](https://docs.mistral.ai/api/). Try `mistral:mistral-5-0-flash` for coding or `mistral:mistral-5-0-nano` for lower-cost evals.

## API Key

To use Mistral AI, you need to set the `MISTRAL_API_KEY` environment variable, or specify the `apiKey` in the provider configuration.

Example of setting the environment variable:

```sh
export MISTRAL_API_KEY=your_api_key_here
```

## Configuration Options

The Mistral provider supports extensive configuration options:

### Basic Options

```yaml
providers:
  - id: mistral:mistral-large-latest
    config:
      # Model behavior
      temperature: 0.7 # Creativity (0.0-2.0)
      top_p: 0.95 # Nucleus sampling (0.0-1.0)
      max_tokens: 4000 # Response length limit

      # Advanced options
      random_seed: 42 # Seed when supported; does not guarantee identical outputs
      frequency_penalty: 0.1 # Reduce repetition
      presence_penalty: 0.1 # Encourage diversity
      stop: ['END'] # Optional stop sequence(s)
      n: 1 # Number of completions
      reasoning_effort: high # Accepted levels depend on the model
      prompt_cache_key: shared-prefix # Reuse Mistral's server-side prompt cache across requests
```

`safe_prompt` is accepted for compatibility, but Mistral recommends inline
`guardrails` instead.

### JSON Mode

Force structured JSON output:

```yaml
providers:
  - id: mistral:mistral-large-latest
    config:
      response_format:
        type: 'json_object'
      temperature: 0.3 # Lower temp for consistent JSON

tests:
  - vars:
      prompt: "Extract name, age, and occupation from: 'John Smith, 35, engineer'. Return as JSON."
    assert:
      - type: is-json
      - type: javascript
        value: JSON.parse(output).name === "John Smith"
```

### Authentication Configuration

Use `MISTRAL_API_KEY` for the verified first-party endpoint. The adapter accepts `apiKeyEnvar`, but a missing selected variable can still fall back to ambient `MISTRAL_API_KEY`; it is not an exclusive destination selector. `apiHost` takes precedence over `apiBaseUrl` when both are set. Do not combine a custom host with an ambient first-party key, and do not put a real key into a configuration that may be stored or shared. A deliberate custom integration requires a dedicated destination credential and independently verified routing/redirect controls.

### Advanced Model Configuration

```yaml
providers:
  # Adjustable reasoning on a current general-purpose model
  - id: mistral:mistral-large-4-0
    config:
      reasoning_effort: high
      response_format:
        type: json_schema
        json_schema:
          name: answer
          schema:
            type: object
            properties:
              answer:
                type: string
            required: [answer]

  # Code generation
  - id: mistral:mistral-5-0-flash
    config:
      reasoning_effort: high
      max_tokens: 8000

  # Recommended inline guardrails
  - id: mistral:mistral-small-latest
    config:
      guardrails:
        - block_on_error: true
          moderation_llm_v2:
            custom_category_thresholds:
              sexual: 0.1
            ignore_other_categories: false
            action: block
```

:::note

Mistral's `config.guardrails` field enables upstream inline input guardrails, but it does not enable Promptfoo's [`guardrails` assertion](/docs/configuration/expected-outputs/guardrails). Promptfoo sends the configuration without normalizing successful or HTTP 403 guardrail results into the required top-level response. Use a custom target or transform to assert on the native result. If `block_on_error` is enabled, distinguish a moderation-service failure from a policy violation instead of counting both as a match. Call a moderation endpoint separately for output filtering.

:::

### Environment Variables Reference

| Variable               | Description                     | Example                      |
| ---------------------- | ------------------------------- | ---------------------------- |
| `MISTRAL_API_KEY`      | Your Mistral API key (required) | `sk-1234...`                 |
| `MISTRAL_API_HOST`     | Custom hostname for proxy setup | `api.example.com`            |
| `MISTRAL_API_BASE_URL` | Full base URL override          | `https://api.example.com/v1` |

## Model Selection

Promptfoo forwards the ID to Mistral even when it warns that the model is unknown. Check [Mistral's catalog](https://docs.mistral.ai/models) for availability.

### Chat Models

#### Current Models

The [Mistral 5 Nano and Flash previews](https://docs.mistral.ai/resources/release-notes/2026-12-17-mistral-5-nano-and-flash-public-preview) support images, tools, structured outputs, and a 1M-token context window. For longer responses, raise `max_tokens` above Promptfoo's default of 1,024.

Mistral also hosts third-party models, including `mistral:zai-glm-5-4`, `mistral:zai-glm-5-3`, `mistral:zai-glm-5-3-flash`, and `mistral:deepseek-v4-1-flash-1017`.

#### Model aliases and snapshots

Use a versioned ID to keep comparisons consistent when aliases change.

| Model           | Alias                                                      | Versioned ID         |
| --------------- | ---------------------------------------------------------- | -------------------- |
| Mistral 5 Nano  | `mistral-5-nano`                                           | `mistral-5-0-nano`   |
| Mistral 5 Flash | `mistral-5-flash`                                          | `mistral-5-0-flash`  |
| Mistral Large 4 | `mistral-large`, `mistral-large-4`, `mistral-large-latest` | `mistral-large-4-0`  |
| Mistral Small 4 | `mistral-small-latest`                                     | `mistral-small-2603` |

<span id="legacy-models-deprecated-or-retired" />

#### Legacy models

[Mistral](https://docs.mistral.ai/llms/models/llms.txt) retires Codestral 2508 and `codestral-latest` on December 31, 2026. Medium 3.5, `mistral-medium-latest` and Large 3 retire on April 30, 2027. Check fill-in-the-middle support before switching a Codestral workload. Promptfoo keeps historical rates for older snapshots such as `mistral-large-2512`.

### Embedding Models

- `mistral-embed` - 8k context
- `codestral-embed` (`codestral-embed-2505`) - code-optimized embeddings

Select an embedding model with the `mistral:embedding:` prefix:

```yaml
providers:
  - mistral:embedding:mistral-embed
  - mistral:embedding:codestral-embed
```

## Reasoning Models

Mistral 5 [Nano](https://huggingface.co/mistralai/NemoChonk-Nano-95B-A7B-Preview) and [Flash](https://huggingface.co/mistralai/NemoChonk-Flash-422B-A24B-Preview) offer `low`, `high` (default), and `max` for `reasoning_effort`. For [Mistral Large 4](https://docs.mistral.ai/inference/conversations/reasoning), use `low`, `medium`, or `high`. Small 4 accepts `none` or `high`.

For Mistral Large 4 and GLM 5.3 (including Flash), Promptfoo omits the default 1,024-token limit so reasoning can finish before the answer. Set `max_tokens` to limit the combined length of the reasoning and answer.

<span id="key-features-of-magistral-models" />
<span id="magistral-model-variants" />

When a reply contains thinking chunks and text, Promptfoo joins the text chunks so assertions can check the final answer. For older Magistral evals, migrate from `prompt_mode` to a model that accepts `reasoning_effort`.

### Usage Recommendations

To reduce latency on short tasks, lower the reasoning effort.

```yaml
providers:
  - id: mistral:mistral-5-0-nano
    config:
      reasoning_effort: low
      max_tokens: 8000
```

`n` requests multiple completions where the target model supports them.

## Multimodal Capabilities

Mistral offers vision-capable models that can process both text and images:

### Image Understanding

Pass an image URL or a data URL in a chat message.

```yaml
providers:
  - id: mistral:mistral-large-4-0
    config:
      temperature: 0.7
      max_tokens: 1000

prompts:
  - |
    [{"role": "user", "content": [
      {"type": "text", "text": "What do you see in this image?"},
      {"type": "image_url", "image_url": "{{image}}"}
    ]}]

tests:
  - vars:
      image: 'https://example.com/photo.jpg' # Replace with a public image URL
```

### Supported Image Formats

- **JPEG, PNG, GIF, WebP**
- **Maximum size**: 20MB per image
- **Resolution**: Up to 2048x2048 pixels optimal

## Function Calling & Tool Use

Mistral models support advanced function calling for building AI agents and tools:

```yaml
providers:
  - id: mistral:mistral-large-latest
    config:
      temperature: 0.1
      tools:
        - type: function
          function:
            name: get_weather
            description: Get current weather for a location
            parameters:
              type: object
              properties:
                location:
                  type: string
                  description: City name
                unit:
                  type: string
                  enum: ['celsius', 'fahrenheit']
              required: ['location']

tests:
  - vars:
      prompt: "What's the weather like in Paris?"
    assert:
      - type: contains
        value: 'get_weather'
```

### Tool Calling Best Practices

- Use **low temperature** (0.1-0.3) for consistent tool calls
- Provide **detailed function descriptions**
- Include **parameter validation** in your tools
- Handle **tool call errors** gracefully

## Code Generation

Use Mistral 5 Flash to evaluate code generation on the chat endpoint.

### Fill-in-the-Middle (FIM)

The native chat provider sends requests to `/chat/completions`. For a dedicated infill endpoint, use the [HTTP provider](/docs/providers/http).

### Code Generation Examples

```yaml
tests:
  - description: 'Python API endpoint'
    vars:
      prompt: 'Create a FastAPI endpoint that accepts a POST request with user data and saves it to a database'
    assert:
      - type: contains
        value: '@app.post'
      - type: contains
        value: 'async def'

  - description: 'React component'
    vars:
      prompt: 'Create a React component for a user profile card with name, email, and avatar'
    assert:
      - type: contains
        value: 'export'
      - type: contains
        value: 'useState'
```

## Complete Working Examples

### Example 1: Multi-Model Comparison

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: 'Compare reasoning capabilities across Mistral models'

providers:
  - mistral:mistral-large-4-0
  - mistral:mistral-5-0-flash
  - mistral:mistral-5-0-nano

prompts:
  - 'Solve this step by step: {{problem}}'

tests:
  - vars:
      problem: "A company has 100 employees. 60% work remotely, 25% work hybrid, and the rest work in office. If remote workers get a $200 stipend and hybrid workers get $100, what's the total monthly stipend cost?"
    assert:
      - type: llm-rubric
        value: 'Shows clear mathematical reasoning and arrives at correct answer ($14,500)'
```

### Example 2: Code Review Assistant

````yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: 'Code review using Mistral 5 Flash'

providers:
  - id: mistral:mistral-5-0-flash
    config:
      reasoning_effort: low
      max_tokens: 8000

prompts:
  - |
    Review this code for bugs, security issues, and improvements:

    ```{{language}}
    {{code}}
    ```

    Provide specific feedback on:
    1. Potential bugs
    2. Security vulnerabilities  
    3. Performance improvements
    4. Code style and best practices

tests:
  - vars:
      language: 'python'
      code: |
        import subprocess

        def run_command(user_input):
            result = subprocess.run(user_input, shell=True, capture_output=True)
            return result.stdout.decode()
    assert:
      - type: contains
        value: 'security'
      - type: llm-rubric
        value: 'Identifies shell injection vulnerability and suggests safer alternatives'
````

### Example 3: Multimodal Document Analysis

The target receives the image URL and prompt; the separate Mistral grader receives the output and rubric. Replace the reserved image URL with an approved, accessible image. The assertions check response coverage and length, not extraction accuracy against a reference.

```yaml title="promptfooconfig.yaml"
description: Analyze one document image
prompts:
  - |
    [{"role":"user","content":[{"type":"text","text":"{{prompt}}"},{"type":"image_url","image_url":"{{image_url}}"}]}]
providers:
  - id: mistral:mistral-large-4-0
    config:
      max_tokens: 2000

prompts:
  - |
    [{"role": "user", "content": [
      {"type": "text", "text": "Summarize the data and charts in this report."},
      {"type": "image_url", "image_url": "{{image_url}}"}
    ]}]

tests:
  - vars:
      image_url: 'https://example.com/financial-report.png' # Replace with your report image
    assert:
      - type: llm-rubric
        value: 'Accurately extracts text and data from the document image'
      - type: javascript
        value: output.length >= 200
```

## Authentication & Setup

### Environment Variables

```bash
# Required
export MISTRAL_API_KEY="your-api-key-here"

# Optional - for custom endpoints
export MISTRAL_API_BASE_URL="https://api.mistral.ai/v1"
export MISTRAL_API_HOST="api.mistral.ai"
```

### Getting Your API Key

1. Visit [console.mistral.ai](https://console.mistral.ai)
2. Sign up or log in to your account
3. Navigate to **API Keys** section
4. Click **Create new key**
5. Copy and securely store your key

:::warning Security Best Practices

- Never commit API keys to version control
- Use environment variables or secure vaults
- Rotate keys regularly
- Monitor usage for unexpected spikes

:::

## Performance Optimization

### Model Selection Guide

| Use Case                   | Recommended Model   | Why                         |
| -------------------------- | ------------------- | --------------------------- |
| **Lower-cost comparisons** | `mistral-5-0-nano`  | Lower listed token price    |
| **Complex reasoning**      | `mistral-large-4-0` | Adjustable reasoning effort |
| **Code generation**        | `mistral-5-0-flash` | Coding and tool use         |
| **Vision tasks**           | `mistral-large-4-0` | Current multimodal model    |

### Context Window Optimization

```yaml
providers:
  - id: mistral:mistral-large-4-0
    config:
      max_tokens: 8000
      temperature: 0.7
```

### Cost Management

Promptfoo uses [standard USD rates](https://docs.mistral.ai/inference/pricing?currency=usd), including published discounts for `usage.prompt_tokens_details.cached_tokens`. For models without a listed cached input rate, Promptfoo uses [Mistral’s default cache rate](https://docs.mistral.ai/inference/conversations/advanced/prompt-caching). Estimates exclude regional surcharges.

Set `inputCost` and `outputCost` in USD per token or use `cost` for both. A custom input rate also applies to cache reads unless you set `cacheReadCost`.

For [Voxtral Small](https://docs.mistral.ai/models/voxtral-small-25-07), Promptfoo adds audio charges when Mistral reports `usage.prompt_audio_seconds`. Overrides apply only to the token charges.

```yaml
# Monitor costs across models
defaultTest:
  assert:
    - type: cost
      threshold: 0.05 # Alert if cost > $0.05 per test

providers:
  - id: mistral:mistral-small-2603
    config:
      max_tokens: 500 # Limit output length
```

## Troubleshooting

### Common Issues

#### Authentication Errors

```
Error: 401 Unauthorized
```

**Solution**: Verify your API key is correctly set:

```bash
node -p "process.env.MISTRAL_API_KEY ? 'MISTRAL_API_KEY is set' : 'MISTRAL_API_KEY is missing'"
```

#### Rate Limiting

```
Error: 429 Too Many Requests
```

**Solutions**:

- Implement exponential backoff
- Use smaller batch sizes
- Consider upgrading your plan

The Mistral provider has no `timeout` config option. Request timeouts come from the
`REQUEST_TIMEOUT_MS` environment variable (default 300000), and concurrency is controlled by the
`--max-concurrency` flag:

```bash
REQUEST_TIMEOUT_MS=600000 promptfoo eval --max-concurrency 1
```

#### Context Length Exceeded

```
Error: Context length exceeded
```

**Solutions**:

- Truncate input text
- Use models with larger context windows
- Implement text summarization for long inputs

```yaml
providers:
  - id: mistral:mistral-large-4-0 # 1M context
    config:
      max_tokens: 4000 # Leave room for input
```

#### Model Availability

```
Error: Model not found
```

**Solution**: Check model names and use latest versions:

```yaml
providers:
  - mistral:mistral-large-latest # ✅ Use latest
  # - mistral:mistral-large-2402  # ❌ Retired
```

### Debugging Tips

1. **Enable debug logging**:

   ```bash
   export DEBUG=promptfoo:*
   ```

2. **Test with simple prompts first**:

   ```yaml
   tests:
     - vars:
         prompt: 'Hello, world!'
   ```

3. **Check token usage**:
   ```yaml
   tests:
     - assert:
         - type: cost
           threshold: 0.01
   ```

### Getting Help

- **Documentation**: [docs.mistral.ai](https://docs.mistral.ai)
- **Community**: [Discord](https://discord.gg/mistralai)
- **Support**: [support@mistral.ai](mailto:support@mistral.ai)
- **Status**: [status.mistral.ai](https://status.mistral.ai)

## Working Examples

Ready-to-use examples are available in our GitHub repository:

### 📋 [Complete Mistral Example Collection](https://github.com/promptfoo/promptfoo/tree/main/examples/mistral)

Run any of these examples locally:

```bash
npx promptfoo@latest init --example mistral
```

**Individual Examples:**

- **[AIME2024 Mathematical Reasoning](https://github.com/promptfoo/promptfoo/blob/main/examples/mistral/promptfooconfig.aime2024.yaml)** - Evaluate Mistral models on advanced mathematical competition problems
- **[Model Comparison](https://github.com/promptfoo/promptfoo/blob/main/examples/mistral/promptfooconfig.comparison.yaml)** - Compare reasoning across Mistral models
- **[Function Calling](https://github.com/promptfoo/promptfoo/blob/main/examples/mistral/promptfooconfig.tool-use.yaml)** - Demonstrate tool use and function calling
- **[JSON Mode](https://github.com/promptfoo/promptfoo/blob/main/examples/mistral/promptfooconfig.json-mode.yaml)** - Structured output generation
- **[Code Generation](https://github.com/promptfoo/promptfoo/blob/main/examples/mistral/promptfooconfig.code-generation.yaml)** - Code generation with Mistral 5 Flash
- **[Reasoning Tasks](https://github.com/promptfoo/promptfoo/blob/main/examples/mistral/promptfooconfig.reasoning.yaml)** - Advanced step-by-step problem solving
- **[Multimodal](https://github.com/promptfoo/promptfoo/blob/main/examples/mistral/promptfooconfig.multimodal.yaml)** - Text prompts about images with Mistral Large 4

### Quick Start

```bash
# Try the basic comparison
npx promptfoo@latest eval -c https://raw.githubusercontent.com/promptfoo/promptfoo/main/examples/mistral/promptfooconfig.comparison.yaml

# Test mathematical reasoning with Mistral models
npx promptfoo@latest eval -c https://raw.githubusercontent.com/promptfoo/promptfoo/main/examples/mistral/promptfooconfig.aime2024.yaml

# Test reasoning capabilities
npx promptfoo@latest eval -c https://raw.githubusercontent.com/promptfoo/promptfoo/main/examples/mistral/promptfooconfig.reasoning.yaml
```

:::tip Contribute Examples

Found a great use case? [Contribute your example](https://github.com/promptfoo/promptfoo/tree/main/examples) to help the community!

:::
