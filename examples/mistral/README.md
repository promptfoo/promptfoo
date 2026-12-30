# mistral (Mistral AI Chat Models)

Compare Mistral chat and reasoning models, then grade their responses with Mistral models and embeddings.

You can run this example with:

```bash
npx promptfoo@latest init --example mistral
cd mistral
```

## Environment Variables

This example requires:

- `MISTRAL_API_KEY` - Your Mistral API key (get it from [console.mistral.ai](https://console.mistral.ai))

## What This Example Shows

- **Mathematical Reasoning**: AIME2024 competition problems
- **Model Comparison**: Compare Mistral's different model capabilities
- **Reasoning Models**: Compare models at high reasoning effort
- **Chat Capabilities**: General conversation and task completion
- **Mistral-powered Evaluation**: Use Mistral models for grading instead of OpenAI
- **Mistral Embeddings**: Use Mistral's embedding model for similarity checks

## Models Demonstrated

### Reasoning Models

> `magistral-small-latest` still resolves to the deprecated `magistral-small-2509` native-reasoning snapshot. These examples use the **Mistral Small 4** alias, `mistral-small-latest`. Enable Small 4's reasoning mode with `reasoning_effort: high`.

### Chat Models

- **Mistral Large 4** (`mistral-large-latest` → `mistral-large-4-0`) supports text and vision. Its reasoning counts toward `max_tokens`.
- **Mistral Small 4** (`mistral-small-latest` → `mistral-small-2603`): Text, vision, and reasoning model

### Evaluation Models

- **Grading**: Uses `mistral-large-latest` for LLM-as-a-judge evaluation
- **Embeddings**: Uses `mistral-embed` for semantic similarity checks

## Running the Example

```bash
# Set your API key
export MISTRAL_API_KEY=your_api_key_here

# Run the evaluation
promptfoo eval

# View results in the web UI
promptfoo view
```

## Available Configurations

This example includes multiple configuration files for different use cases:

### Mathematical Reasoning

- **`promptfooconfig.aime2024.yaml`** - Advanced mathematical competition problems (AIME2024 dataset)
- **`promptfooconfig.reasoning.yaml`** - Step-by-step logical problem solving

### Model Capabilities

- **`promptfooconfig.comparison.yaml`** - Compare the configured Mistral reasoning and chat models
- **`promptfooconfig.code-generation.yaml`** - Code generation with Mistral 5 Flash (`mistral-5-0-flash`)
- **`promptfooconfig.multimodal.yaml`** - Text prompts about images

### Advanced Features

- **`promptfooconfig.tool-use.yaml`** - Function calling and tool integration
- **`promptfooconfig.tool-routing.yaml`** - End-to-end QA for tool-only, mixed content+tool_calls, file-based tools, and plain chat output
- **`promptfooconfig.json-mode.yaml`** - Structured JSON output generation
- **`promptfooconfig.yaml`** - Main example with evaluation using Mistral models

Run any specific configuration:

```bash
npx promptfoo@latest eval -c promptfooconfig.aime2024.yaml  # Mathematical reasoning
npx promptfoo@latest eval -c promptfooconfig.comparison.yaml  # Model comparison
```

## Additional Resources

- **[Mistral Provider Documentation](https://www.promptfoo.dev/docs/providers/mistral/)** - Configuration options
- **[Mistral model catalog](https://docs.mistral.ai/models/overview)** - Availability and pricing
