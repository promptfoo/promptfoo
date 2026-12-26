# azure/comparison (Azure Model Comparison)

This eval compares a GPT-5.1 deployment using the Responses API with Claude, Llama, and Mistral deployments that expose Chat Completions on Azure AI Foundry.

You can run this example with:

```bash
npx promptfoo@latest init --example azure/comparison
cd azure/comparison
```

## Setup

1. Deploy models from different providers in Azure AI Foundry
2. Set your environment variables:

```bash
export AZURE_API_KEY=your-api-key
# Set apiHost in promptfooconfig.yaml for each provider's deployment
```

## Models Compared

| Provider  | Model                                    | Label         |
| --------- | ---------------------------------------- | ------------- |
| OpenAI    | `gpt-5.1`                                | gpt-5.1       |
| Anthropic | `claude-sonnet-5`                        | claude-sonnet |
| Meta      | `Llama-4-Maverick-17B-128E-Instruct-FP8` | llama-4       |
| Mistral   | `Mistral-Large-2411`                     | mistral-large |

## Running the Example

```bash
npx promptfoo@latest eval
npx promptfoo@latest view
```

## Customization

Modify `promptfooconfig.yaml` to:

- Add or remove models
- Change test questions
- Adjust evaluation criteria
- Compare cost vs performance

## Use Cases

- Benchmark different models on your specific tasks
- Evaluate cost-effectiveness across providers
- Find the best model for your use case
- A/B test model updates

## Documentation

- [Azure Provider Documentation](https://promptfoo.dev/docs/providers/azure/)
- [Azure AI Foundry](https://azure.microsoft.com/en-us/products/ai-services/ai-foundry/)
