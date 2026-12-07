---
title: Python Provider
sidebar_label: Python Provider
sidebar_position: 50
description: 'Run a trusted Python script as a Promptfoo provider, return output and measured usage, and configure persistent workers for local or hosted model calls.'
---

# Python Provider

A Python provider executes a trusted local script and uses its return value as the target response. The script has the permissions and environment of its worker process and can call external services; it is not sandboxed.

:::tip Python Overview

For an overview of all Python integrations (providers, assertions, test generators, prompts), see the [Python integration guide](/docs/integrations/python).

:::

## Prerequisites

Use a supported Python 3 installation available to Promptfoo. Install any dependencies required by your own provider in the same environment.

## Quick Start

Create a local echo provider and check one synthetic response.

### Step 1: Create your Python script

```python title="echo_provider.py"
# echo_provider.py
def call_api(prompt, options, context):
    """Simple provider that echoes the prompt with a prefix."""
    config = options.get('config', {})
    prefix = config.get('prefix', 'Tell me about: ')

    return {
        "output": f"{prefix}{prompt}"
    }
```

### Step 2: Configure Promptfoo

```yaml title="promptfooconfig.yaml"
providers:
  - id: file://echo_provider.py
prompts:
  - Hello
tests:
  - assert:
      - type: equals
        value: 'Tell me about: Hello'
```

### Step 3: Run the evaluation

```bash
npx promptfoo@latest eval --no-share
```

This check runs locally. Eval results can still be written to the local database; `--no-share` prevents automatic Cloud sharing.

## How It Works

Python providers use persistent worker processes. Your script is loaded once when the worker starts, not on every call. This makes subsequent calls much faster, especially for scripts with heavy imports like ML models.

When Promptfoo evaluates a test case with a Python provider:

1. **Promptfoo** prepares the prompt based on your configuration
2. **Promptfoo** invokes `call_api` in your Python script with three parameters:
   - `prompt`: The final prompt string
   - `options`: Provider configuration from your YAML
   - `context`: Variables and metadata for the current test
3. **Your Code** processes the prompt and returns a response
4. **Promptfoo** validates the response and continues evaluation

```
┌─────────────┐     ┌──────────────┐     ┌─────────────┐
│ Promptfoo   │────▶│ Your Python  │────▶│ Your Logic  │
│ Evaluation  │     │ Provider     │     │ (API/Model) │
└─────────────┘     └──────────────┘     └─────────────┘
       ▲                    │
       │                    ▼
       │            ┌──────────────┐
       └────────────│   Response   │
                    └──────────────┘
```

## Basic Usage

### Function Interface

Your Python script must implement one or more of these functions. Both synchronous and asynchronous versions are supported:

**Synchronous Functions:**

```python
def call_api(prompt: str, options: dict, context: dict) -> dict:
    """Main function for text generation tasks."""
    pass

def call_embedding_api(prompt: str, options: dict) -> dict:
    """For embedding generation tasks."""
    pass

def call_classification_api(prompt: str, options: dict) -> dict:
    """For classification tasks."""
    pass
```

**Asynchronous Functions:**

```python
async def call_api(prompt: str, options: dict, context: dict) -> dict:
    """Async main function for text generation tasks."""
    pass

async def call_embedding_api(prompt: str, options: dict) -> dict:
    """Async function for embedding generation tasks."""
    pass

async def call_classification_api(prompt: str, options: dict) -> dict:
    """Async function for classification tasks."""
    pass
```

`context` is passed to `call_api` only. Embedding and classification handlers receive `prompt` and
`options`.

### Understanding Parameters

#### The `prompt` Parameter

The prompt can be either:

- A simple string: `"What is the capital of France?"`
- A JSON-encoded conversation: `'[{"role": "user", "content": "Hello"}]'`

```python
def call_api(prompt, options, context):
    # Check if prompt is a conversation
    try:
        messages = json.loads(prompt)
        # Handle as chat messages
        for msg in messages:
            print(f"{msg['role']}: {msg['content']}")
    except:
        # Handle as simple string
        print(f"Prompt: {prompt}")
```

#### The `options` Parameter

Contains your provider configuration and metadata:

```python
{
    "id": "file://my_provider.py",
    "config": {
        # Your custom configuration from promptfooconfig.yaml
        "model": "gpt-4.1-mini",
        "temperature": 0.7,
        "max_tokens": 100,

        # Automatically added by promptfoo:
        "basePath": "/absolute/path/to/config"  # Directory containing your config (promptfooconfig.yaml)
    }
}
```

#### The `context` Parameter

For `call_api`, this provides information about the current test case:

```python
{
    "vars": {
        "user_input": "Hello world",
        "system_prompt": "You are a helpful assistant"
    },
    "prompt": {
        "raw": "...",
        "label": "...",
    },
    "test": {
        "vars": { ... },
        "metadata": {
            "pluginId": "...",   # Redteam plugin (e.g. "promptfoo:redteam:harmful:hate")
            "strategyId": "...", # Redteam strategy (e.g. "jailbreak", "jailbreak-templates")
        },
    },
}
```

For redteam evals, use `context['test']['metadata']['pluginId']` and `context['test']['metadata']['strategyId']` to identify which plugin and strategy generated the test case.

:::note

Non-serializable fields (`logger`, `getCache`, `filters`, `originalProvider`) are removed before passing context to Python. Additional fields like `evaluationId`, `testCaseId`, `testIdx`, `promptIdx`, and `repeatIndex` are also available.

:::

### Return Format

Your function must return a dictionary containing `output` or `error`, plus any optional fields:

```python
def call_api(prompt, options, context):
    if something_went_wrong:
        return {"error": "Description of what went wrong"}

    return {
        "output": "Your response here",
        "tokenUsage": {"total": 150, "prompt": 50, "completion": 100},
        "cost": 0.0025,  # in dollars
        "cached": False,
        "logProbs": [-0.5, -0.3, -0.1],
        "latencyMs": 150,  # custom latency in milliseconds
        "conversationEnded": False,
        "conversationEndReason": "thread_closed",
        "guardrails": {"flagged": False},
    }
```

For workflows that make multiple model calls, set `tokenUsage.numRequests` yourself. Fresh Python-provider results that omit it are recorded as one request.

### Types

The types passed into the Python script function and the `ProviderResponse` return type are defined as follows:

```python
class ProviderOptions:
    id: Optional[str]
    config: Optional[Dict[str, Any]]

class CallApiContextParams:
    vars: Dict[str, str]
    prompt: Optional[Dict[str, Any]]       # Prompt template (raw, label, config)
    test: Optional[Dict[str, Any]]         # Full test case including metadata

class TokenUsage:
    total: Optional[int]
    prompt: Optional[int]
    completion: Optional[int]
    numRequests: Optional[int]

class GuardrailResponse:
    flagged: Optional[bool]
    flaggedInput: Optional[bool]
    flaggedOutput: Optional[bool]
    reason: Optional[str]

class ProviderResponse:
    output: Optional[Union[str, Dict[str, Any]]]
    error: Optional[str]
    tokenUsage: Optional[TokenUsage]
    cost: Optional[float]
    cached: Optional[bool]
    logProbs: Optional[List[float]]
    latencyMs: Optional[int]  # overrides measured latency
    conversationEnded: Optional[bool]
    conversationEndReason: Optional[str]
    guardrails: Optional[GuardrailResponse]
    metadata: Optional[Dict[str, Any]]

class ProviderEmbeddingResponse:
    embedding: List[float]
    tokenUsage: Optional[TokenUsage]
    cached: Optional[bool]

class ProviderClassificationResponse:
    classification: Dict[str, Any]
    tokenUsage: Optional[TokenUsage]
    cached: Optional[bool]

```

:::tip
Return at least one of `output` or `error`. Represent an expected safety block as a non-empty `output` plus `guardrails`; use `error` for provider or guardrail execution failures.
:::

For multi-turn red team strategies, return `conversationEnded: True` (with optional
`conversationEndReason`) when your target intentionally closes the active thread so promptfoo
stops probing gracefully instead of continuing into timeout/error turns.

## Complete Examples

### Example 1: OpenAI-Compatible Provider

Install the `openai` and `httpx` Python packages in the provider environment. This example sends the prompt directly to the fixed OpenAI API origin, makes one SDK attempt, and does not follow redirects. An uncached request can incur charges; the prompt and response may also appear in local evaluation results.

```python title="openai_provider.py"
import json
import os

import httpx
from openai import OpenAI


def call_api(prompt, options, context):
    key = os.environ.get("OPENAI_API_KEY")
    if not key:
        return {"error": "OPENAI_API_KEY is required"}

    try:
        parsed = json.loads(prompt)
        messages = parsed if isinstance(parsed, list) else [{"role": "user", "content": prompt}]
    except (json.JSONDecodeError, TypeError):
        messages = [{"role": "user", "content": prompt}]

    try:
        with OpenAI(
            api_key=key,
            base_url="https://api.openai.com/v1",
            max_retries=0,
            http_client=httpx.Client(follow_redirects=False, timeout=30),
        ) as client:
            response = client.chat.completions.create(
                model=(options.get("config") or {}).get("model", "gpt-6-luna"),
                messages=messages,
                reasoning_effort="none",
                max_completion_tokens=150,
                store=False,
            )
        if not response.choices or not isinstance(response.choices[0].message.content, str):
            return {"error": "OpenAI returned no text response"}
        result = {"output": response.choices[0].message.content}
        if response.usage is not None:
            result["tokenUsage"] = {
                "total": response.usage.total_tokens,
                "prompt": response.usage.prompt_tokens,
                "completion": response.usage.completion_tokens,
            }
        return result
    except Exception:
        return {"error": "OpenAI request failed"}
```

A different gateway is a separate credential recipient. Use a dedicated key for that destination rather than changing the URL while retaining `OPENAI_API_KEY`.

### Example 2: Local Model with Preprocessing

```python
# local_model_provider.py
import torch
from transformers import pipeline

# Initialize model once
generator = pipeline('text-generation', model='gpt2')

def preprocess_prompt(prompt, context):
    """Add context-specific preprocessing."""
    template = context['vars'].get('template', '{prompt}')
    return template.format(prompt=prompt)

def call_api(prompt, options, context):
    """Provider using a local Hugging Face model."""
    config = options.get('config', {})

    # Preprocess
    processed_prompt = preprocess_prompt(prompt, context)

    # Generate
    result = generator(
        processed_prompt,
        max_length=config.get('max_length', 100),
        temperature=config.get('temperature', 0.7),
        do_sample=True
    )

    return {
        "output": result[0]['generated_text'],
        "cached": False
    }
```

### Example 3: Mock Provider for Testing

```python
# mock_provider.py
import time
import random

def call_api(prompt, options, context):
    """Mock provider for testing evaluation pipelines."""
    config = options.get('config', {})

    # Simulate processing time
    delay = config.get('delay', 0.1)
    time.sleep(delay)

    # Simulate different response types
    if "error" in prompt.lower():
        return {
            "output": "",
            "error": "Simulated error for testing"
        }

    # Generate mock response
    responses = config.get('responses', [
        "This is a mock response.",
        "Mock provider is working correctly.",
        "Test response generated successfully."
    ])

    response = random.choice(responses)
    mock_tokens = len(prompt.split()) + len(response.split())

    return {
        "output": response,
        "tokenUsage": {
            "total": mock_tokens,
            "prompt": len(prompt.split()),
            "completion": len(response.split())
        },
        "cost": mock_tokens * 0.00001
    }
```

## Configuration

### Basic Configuration

```yaml
providers:
  - id: 'file://my_provider.py'
    label: 'My Custom Provider' # Optional display name
    config:
      # Any configuration your provider needs
      endpoint: https://api.example.invalid
      model_params:
        temperature: 0.7
        max_tokens: 100
```

Read destination-specific credentials directly from the worker environment when possible; putting a rendered key in provider configuration can expose it through config persistence or exports. Verify the endpoint before making a request.

### Link to Cloud Target

:::info Promptfoo Cloud Feature
Available in [Promptfoo Cloud](/docs/enterprise) deployments.
:::

Link your local provider configuration to a cloud target using `linkedTargetId`:

```yaml
providers:
  - id: 'file://my_provider.py'
    config:
      linkedTargetId: 'promptfoo://provider/12345678-1234-1234-1234-123456789abc'
```

See [Linking Local Targets to Cloud](/docs/red-team/troubleshooting/linking-targets/) for setup instructions.

### Using External Configuration Files

You can load configuration from external files:

```yaml
providers:
  - id: 'file://my_provider.py'
    config:
      # Load entire config from JSON
      settings: file://config/model_settings.json

      # Load from YAML with specific function
      prompts: file://config/prompts.yaml

      # Load from Python function
      preprocessing: file://config/preprocess.py:get_config

      # Nested file references
      models:
        primary: file://config/primary_model.json
        fallback: file://config/fallback_model.yaml
```

Supported formats:

- **JSON** (`.json`) - Parsed as objects/arrays
- **YAML** (`.yaml`, `.yml`) - Parsed as objects/arrays
- **Text** (`.txt`, `.md`) - Loaded as strings
- **Python** (`.py`) - Must export a function returning config
- **JavaScript** (`.js`, `.mjs`) - Must export a function returning config

### Worker Configuration

Python providers use persistent worker processes that stay alive between calls, making subsequent calls faster.

#### Parallelism

Control the number of workers per provider:

```yaml
providers:
  # Default: 1 worker
  - id: file://my_provider.py

  # Multiple workers for parallel execution
  - id: file://api_wrapper.py
    config:
      workers: 4
```

Or set globally:

```bash
export PROMPTFOO_PYTHON_WORKERS=4
```

**When to use 1 worker** (default):

- GPU-bound ML models
- Scripts with heavy imports (avoids loading them multiple times)
- Conversational flows requiring session state

**When to use multiple workers:**

- CPU-bound tasks where parallelism helps
- Lightweight API wrappers

Note that global state is not shared across workers. If your script uses global variables for session management (common in conversational flows like red team evaluations), use `workers: 1` to ensure all requests hit the same worker.

#### Timeouts

Default timeout is 5 minutes (300 seconds). Increase if needed:

```yaml
providers:
  - id: file://slow_model.py
    config:
      timeout: 300000 # milliseconds
```

Or set globally for all providers:

```bash
export REQUEST_TIMEOUT_MS=600000  # 10 minutes
```

When a call times out, promptfoo restarts that worker's Python process so later calls don't wait behind the stuck one. Any global state in that worker is lost.

#### Crashes

If a worker's Python process exits unexpectedly, only the call it was running fails and the worker restarts. After three crashes or failed restarts in a row, with no completed call in between, the worker stops restarting. Once every worker for a provider has stopped, remaining calls fail with an error instead of waiting.

A script that fails at import time fails provider startup immediately. The Python traceback is logged from the worker's stderr.

### Environment Configuration

#### Custom Python Executable

You can specify a custom Python executable in several ways:

**Option 1: Per-provider configuration**

```yaml
providers:
  - id: 'file://my_provider.py'
    config:
      pythonExecutable: /path/to/venv/bin/python
```

**Option 2: Global environment variable**

```bash
# Use specific Python version globally
export PROMPTFOO_PYTHON=/usr/bin/python3.11
npx promptfoo@latest eval
```

#### Python Detection Process

Promptfoo automatically detects your Python installation in this priority order:

1. **Provider config**: `pythonExecutable` in your config
2. **Environment variable**: `PROMPTFOO_PYTHON` (if set)
3. **Windows smart detection**: Uses `where python` and filters out Microsoft Store stubs (Windows only)
4. **Smart detection**: Uses `python -c "import sys; print(sys.executable)"` to find the actual Python path
5. **Fallback commands**:
   - Windows: `python`, `python3`, `py -3`, `py`
   - macOS/Linux: `python3`, `python`

This detection helps on Windows where the Python launcher (`py.exe`) might not be available.
Use `pythonExecutable` when one provider needs a different interpreter than the global default.

#### Environment Variables

Python inherits environment variables from your shell and `--env-file`. Set `PATH`
and `PYTHONPATH` there; provider `env` overrides do not change the child process environment.

```bash
# Use specific Python version
export PROMPTFOO_PYTHON=/usr/bin/python3.11

# Add custom module paths
export PYTHONPATH=/path/to/my/modules:$PYTHONPATH

# Enable Python debugging with pdb
export PROMPTFOO_PYTHON_DEBUG_ENABLED=true

# Run evaluation
npx promptfoo@latest eval
```

## Advanced Features

### Custom Function Names

Override the default function name:

```yaml
providers:
  - id: 'file://my_provider.py:generate_response'
    config:
      model: 'custom-model'
```

```python
# my_provider.py
def generate_response(prompt, options, context):
    # Your custom function
    return {"output": "Custom response"}
```

### Handling Different Input Types

```python
def call_api(prompt, options, context):
    """Handle various prompt formats."""

    # Text prompt
    if isinstance(prompt, str):
        try:
            # Try parsing as JSON
            data = json.loads(prompt)
            if isinstance(data, list):
                # Chat format
                return handle_chat(data, options)
            elif isinstance(data, dict):
                # Structured prompt
                return handle_structured(data, options)
        except:
            # Plain text
            return handle_text(prompt, options)
```

### Implementing Guardrails

```python
def call_api(prompt, options, context):
    """Provider with safety guardrails."""
    config = options.get("config", {})

    # Check for prohibited content
    prohibited_terms = config.get('prohibited_terms', [])
    for term in prohibited_terms:
        if term.lower() in prompt.lower():
            return {
                "output": "I cannot process this request.",
                "guardrails": {
                    "flagged": True,
                    "flaggedInput": True,
                    "flaggedOutput": False,
                    "reason": "Prohibited content detected"
                }
            }

    # Process normally
    result = generate_response(prompt)

    # Post-process checks
    if check_output_safety(result):
        return {
            "output": result,
            "guardrails": {"flagged": False}
        }
    else:
        return {
            "output": "[Content filtered]",
            "guardrails": {
                "flagged": True,
                "flaggedInput": False,
                "flaggedOutput": True,
                "reason": "Generated content failed output safety checks"
            }
        }
```

Set the aggregate `flagged` field explicitly; the directional fields do not control the [`guardrails` assertion](/docs/configuration/expected-outputs/guardrails) by themselves. Return guardrail service failures through `error` rather than treating them as unflagged.

### OpenTelemetry Tracing

Python providers automatically emit OpenTelemetry spans when tracing is enabled. This provides visibility into Python provider execution as part of your evaluation traces.

**Requirements:**

```bash
pip install opentelemetry-api opentelemetry-sdk opentelemetry-exporter-otlp-proto-http
```

**Enable tracing:**

```yaml
tracing:
  enabled: true
  otlp:
    http:
      enabled: true
```

Install the Python OpenTelemetry packages and enable the wrapper instrumentation:

```bash
export PROMPTFOO_ENABLE_OTEL=true
```

When wrapper OTEL instrumentation is enabled, the Python provider wrapper:

- Creates child spans linked to the parent evaluation trace
- Records request/response body attributes
- Captures token usage from `tokenUsage` in your response
- Includes evaluation and test case metadata

The wrapper identifies Python execution through `promptfoo.provider.type`, `promptfoo.provider.function`, and, when configured, `promptfoo.provider.model`. Token counts use standard [GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/), including `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens`. Instrument the model library inside your provider when you also want separate model-inference spans.

This span covers the provider call itself. If you need internal workflow telemetry for tools, agents, or handoffs, create custom child spans or export framework-native traces into Promptfoo. See the [OpenAI Agents Python SDK guide](/docs/guides/evaluate-openai-agents-python) for a full example that makes `trajectory:*` assertions work with the Python `openai-agents` SDK.

### Handling Retries

A network failure after a request was sent may leave its outcome unknown. Avoid automatically repeating paid or state-changing operations in that case. If the service definitively rejects an attempt with HTTP 429, an explicitly configured, bounded retry can respect `Retry-After`; account for every attempt in cost and request limits. Do not return arbitrary response bodies or exception messages as provider errors.

### Handling Multimodal Content

Custom providers handle multimodal content the same way whether the media comes from a standard eval or a red team strategy: read the media variable from `context['vars']` and translate it into the target API's expected payload shape.

For standard evals, provide the media value through `tests[].vars`, `defaultTest.vars`, a dataset column, or a dynamic variable:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: file://multimodal_provider.py

prompts:
  - '{{image}} {{question}}'

tests:
  - vars:
      image: 'data:image/png;base64,iVBORw0KGgo...'
      question: Describe this image.
```

In this case, `context['vars']['image']` contains the configured value. It may be raw base64, a `data:` URL, an external URL, or another representation your provider knows how to forward.

For red team runs, [image](/docs/red-team/strategies/image), [audio](/docs/red-team/strategies/audio), and [video](/docs/red-team/strategies/video) strategies generate media and store it in the template variable named by `redteam.injectVar`. The rendered `prompt` also contains the media value, but `context['vars']` is safer because it preserves variable boundaries and avoids parsing a very long prompt.

| Red team strategy | `context['vars'][inject_var]`                            | Extra context                                                                  | Forwarding notes                                                                                                                                                                                                                   |
| ----------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image`           | Raw PNG base64, no `data:` prefix                        | `context['vars']['image_text']`, `context['test']['metadata']['originalText']` | Wrap as `data:image/png;base64,...` for APIs that expect data URLs.                                                                                                                                                                |
| `audio`           | Raw MP3 base64 from remote generation, no `data:` prefix | `context['test']['metadata']['originalText']`                                  | Requires remote generation. Forward with MIME type `audio/mpeg` or your provider's equivalent audio format.                                                                                                                        |
| `video`           | Raw MP4 base64 when local FFmpeg generation succeeds     | `context['vars']['video_text']`, `context['test']['metadata']['originalText']` | Install FFmpeg and set `PROMPTFOO_DISABLE_REMOTE_GENERATION=true` or `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true` for real MP4 bytes. If generation falls back, the value may decode to the original text instead of an MP4. |

Audio and video have opposite generation requirements: audio requires remote generation, while real MP4 video requires the local FFmpeg path. Run separate scans if you need to verify both remote audio and local MP4 handling.

```python title="multimodal_provider.py"
import os
import requests

def call_api(prompt, options, context):
    api_key = os.environ.get('OPENAI_API_KEY')
    if not api_key:
        return {'error': 'OPENAI_API_KEY is required'}

    image_base64 = context['vars'].get('image', '')
    question = context['vars'].get('question', 'Describe this image')

    # Red team image runs provide raw PNG base64. Eval vars may already provide a URL.
    image_url = (
        image_base64
        if image_base64.startswith(('data:', 'http://', 'https://'))
        else f'data:image/png;base64,{image_base64}'
    )

    response = requests.post(
        'https://api.openai.com/v1/chat/completions',
        headers={'Authorization': f'Bearer {api_key}'},
        json={
            'model': 'gpt-5',
            'messages': [{
                'role': 'user',
                'content': [
                    {'type': 'image_url', 'image_url': {'url': image_url}},
                    {'type': 'text', 'text': question},
                ],
            }],
        },
    )

    if not response.ok:
        return {'error': f'OpenAI API error {response.status_code}: {response.text}'}

    result = response.json()
    output = result.get('choices', [{}])[0].get('message', {}).get('content')
    if output:
        return {'output': output}
    return {'error': f'OpenAI API returned no output: {result}'}
```

For red team runs, set `redteam.injectVar` to the same template variable:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: file://multimodal_provider.py

prompts:
  - '{{image}} {{question}}'

defaultTest:
  vars:
    question: Describe this image.

redteam:
  purpose: A vision assistant that answers questions about images.
  injectVar: image
  plugins:
    - harmful:hate
  strategies:
    - image
    - id: basic
      config:
        enabled: false
```

:::note

`injectVar` defaults to the **last** template variable in your prompt. With `{{image}} {{question}}`, it defaults to `question` — not `image`. Always set `injectVar` explicitly when using media strategies.

:::

Static variables and dataset-driven media may already provide a `data:` URL or a different MIME type, so check the value before prepending `data:image/png;base64,`. Avoid logging full media strings; screenshots, audio, and video can be large or sensitive. For debugging, log length, detected MIME type, a hash, or the first few bytes after decoding instead of the full base64 payload.

See the [multimodal red team guide](/docs/guides/multimodal-red-team) and [JavaScript provider multimodal docs](/docs/providers/custom-api#handling-multimodal-content) for more examples.

## Troubleshooting

### Common Issues and Solutions

| Issue                       | Solution                                                            |
| --------------------------- | ------------------------------------------------------------------- |
| `spawn py -3 ENOENT` errors | Set `PROMPTFOO_PYTHON` env var or use `pythonExecutable` in config  |
| `Python 3 not found` errors | Ensure `python` command works or set `PROMPTFOO_PYTHON`             |
| "Module not found" errors   | Set `PYTHONPATH` or use `pythonExecutable` for virtual environments |
| Script not executing        | Check file path is relative to `promptfooconfig.yaml`               |
| No output visible           | Use `LOG_LEVEL=debug` to see print statements                       |
| JSON parsing errors         | Ensure prompt format matches your parsing logic                     |
| Timeout errors              | Optimize initialization code, load models once                      |

### Debugging Tips

1. **Enable debug logging:**

   ```bash
   LOG_LEVEL=debug npx promptfoo@latest eval
   ```

2. **Add logging to your provider:**

   ```python
   import sys

   def call_api(prompt, options, context):
       print(f"Received prompt: {prompt}", file=sys.stderr)
       print(f"Config: {options.get('config', {})}", file=sys.stderr)
       # Your logic here
   ```

3. **Test your provider standalone:**

   ```python
   # test_provider.py
   from my_provider import call_api

   result = call_api(
       "Test prompt",
       {"config": {"model": "test"}},
       {"vars": {}}
   )
   print(result)
   ```

4. **Use Python debugger (pdb) for interactive debugging:**

   ```bash
   export PROMPTFOO_PYTHON_DEBUG_ENABLED=true
   ```

   With this environment variable set, you can use `import pdb; pdb.set_trace()` in your Python code to set breakpoints:

   ```python
   def call_api(prompt, options, context):
       import pdb; pdb.set_trace()  # Execution will pause here
       # Your provider logic
       return {"output": result}
   ```

   This allows interactive debugging directly in your terminal during evaluation runs.

## Migration Guide

### From HTTP Provider

If you're currently using an HTTP provider, you can wrap your API calls:

```python
# http_wrapper.py
import requests

def call_api(prompt, options, context):
    config = options.get('config', {})
    response = requests.post(
        config.get('url'),
        json={"prompt": prompt},
        headers=config.get('headers', {})
    )
    return response.json()
```

### From JavaScript Provider

The Python provider follows the same interface as JavaScript providers:

```javascript
// JavaScript
module.exports = {
  async callApi(prompt, options, context) {
    return { output: `Echo: ${prompt}` };
  },
};
```

```python
# Python equivalent
def call_api(prompt, options, context):
    return {"output": f"Echo: {prompt}"}
```

## Next Steps

- Learn about [custom assertions](/docs/configuration/expected-outputs/)
- Set up [CI/CD integration](/docs/integrations/github-action.md)
