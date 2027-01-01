# xai/chat (xAI Grok Models Evaluation)

This example evaluates Grok text generation, image creation, and server-side search. On xAI, `xai:grok-4.3` and the other current text models in this config use Responses by default. Use `xai:chat:<model>` to run the same prompts through Chat Completions. See the [xAI provider guide](https://www.promptfoo.dev/docs/providers/xai/#choosing-a-text-api).

You can run this example with:

```bash
npx promptfoo@latest init --example xai/chat
cd xai/chat
```

## Environment Variables

This example requires the following environment variable:

- `XAI_API_KEY` - Your xAI API key. You can obtain this from the [xAI Console](https://console.x.ai/)

## Quick Start

```bash
# Set your API key
export XAI_API_KEY=your_api_key_here

# Run the main evaluation (EU-safe defaults)
promptfoo eval

# View results in the web interface
promptfoo view
```

## What's Tested

This example includes configurations to test different Grok capabilities:

- **Text Generation** (`promptfooconfig.yaml`) - Grok 4.3 and Grok 4.20, with optional Grok 5 Beta, Grok 4.7 Chat and Responses, Grok 4.6, and Grok 4.5
- **Image Generation** (`promptfooconfig.images.yaml`) - Artistic image creation using Grok's image models
- **Search Tools** (`promptfooconfig.search.yaml`) - Real-time web and X search using the Responses API
- **Agent Tools (Responses API)** (`promptfooconfig.responses.yaml`) - Autonomous web and X search using Agent Tools
- **Search Demo** (`promptfooconfig.promptfoo-search.yaml`) - Responses API search with assertions example

For a follow-up turn with a recorded function result, use a message prompt with matching `tool_calls[].id` and `tool_call_id` values. [Runnable weather example](https://www.promptfoo.dev/docs/providers/xai/#function-calling)

## Run Individual Tests

```bash
# Text generation with mathematical reasoning
promptfoo eval -c promptfooconfig.yaml

# Image generation with artistic styles
promptfoo eval -c promptfooconfig.images.yaml

# Search tools with web and X sources
promptfoo eval -c promptfooconfig.search.yaml

# Agent Tools with Responses API (recommended)
promptfoo eval -c promptfooconfig.responses.yaml

# Search demo with assertions
promptfoo eval -c promptfooconfig.promptfoo-search.yaml
```

## Featured Models

### Grok 5 Beta

If your team has [Grok 5 Beta access](https://docs.grok.com/developers/grok-5-beta), uncomment the `xai:grok-5-beta` block in `promptfooconfig.yaml`. It uses the global Responses API with your `XAI_API_KEY`. Set `reasoning.effort` to `low`, `medium` (default), `high`, or `max`.

### Grok 4.7

Grok 4.7 supports text and image input with a 500K context window:

- `xai:grok-4.7` uses Responses. Set `reasoning.effort` to `low`, `medium`, `high` (default), or `xhigh`.
- `xai:chat:grok-4.7` uses Chat Completions. Set `reasoning_effort` to the same values.

Uncomment the Grok 4.7 blocks in `promptfooconfig.yaml` to compare the two endpoints. Both read `effort` from the test case, so they use the same reasoning setting.

### Grok 4.6

xAI's previous flagship model for coding, agentic tasks, and knowledge work (500K context):

- `xai:grok-4.6` - Previous flagship reasoning model
- `reasoning.effort` - Supports `low`, `medium`, `high`, and `xhigh` (defaults to `high`)

xAI publishes no aliases for this model, so use the exact `grok-4.6` id.

### Grok 4.5

An earlier flagship, still available (500K context):

- `xai:grok-4.5` - Flagship reasoning model
- `reasoning.effort` - Supports `low`, `medium`, and `high` (defaults to `high`)

The main example keeps these flagship provider blocks optional. xAI has announced Grok 4.5 availability in the EU API Console; check your account for Grok 4.6 and 4.7 availability in other regions. The main config runs unchanged with Grok 4.3 and Grok 4.20.

### Grok 4.3

A general-purpose alternative for text workflows:

- `xai:grok-4.3` - General-purpose reasoning model
- `reasoning.effort` - Supports `none`, `low`, `medium`, and `high`

### Grok 4.20

- `xai:grok-4.20-reasoning` - Reasoning model
- `xai:grok-4.20-non-reasoning` - Non-reasoning model
- `xai:grok-4.20-multi-agent` - Multi-agent variant

### Legacy Model Note

xAI periodically retires older model slugs and may keep them working through redirects to newer replacements. This example uses Grok 4.5 and Grok 4.3 plus alias-style Grok 4.20 family IDs, matching xAI's guidance for configs that should track the current release within a family.

### Agent Tools (Responses API)

Enable autonomous tool execution via the Responses API:

```yaml
providers:
  - id: xai:responses:grok-4.3
    config:
      tools:
        - type: web_search
        - type: x_search
        - type: code_interpreter
```

### Search Tools

Enable real-time search via the Responses API:

```yaml
providers:
  - id: xai:responses:grok-4.3
    config:
      tools:
        - type: web_search
        - type: x_search
```

## Expected Results

- **Text Generation**: Grok will provide step-by-step mathematical solutions with clear reasoning
- **Image Generation**: Generated images in the requested artistic styles
- **Search Tools**: Current information from web and X with source citations
