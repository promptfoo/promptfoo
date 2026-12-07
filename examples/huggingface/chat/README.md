# huggingface/chat (HuggingFace Chat Completions)

Send one authored arithmetic question through Hugging Face's chat-completions router and check whether the response contains `4`. The router and selected Inference Provider can receive the prompt and model response. A substring match does not establish broader arithmetic accuracy.

## Setup

Use a scoped Hugging Face token and verify that the selected model has a compatible deployment, any required model access, and terms that cover your use:

```bash
export HF_TOKEN=your-scoped-token
```

A model's presence on the Hub does not guarantee that an Inference Provider serves it.

## Usage

```bash
npx promptfoo@latest init --example huggingface/chat
cd huggingface/chat
npx promptfoo@latest eval --no-share
```

The request may incur provider charges. Local results and cache are separate from Cloud sharing.

## Provider format

```yaml title="Provider fragment"
providers:
  - id: huggingface:chat:meta-llama/Llama-3.3-70B-Instruct
    config:
      temperature: 0.1
      max_new_tokens: 100
```

## Supported models

Select a currently deployed model from the [Inference Providers chat-completion catalog](https://huggingface.co/docs/inference-providers/tasks/chat-completion). Check access, routing, context limits, and price for the actual deployment rather than relying on a historical model list.

## Inference Provider routing

A `:provider` suffix or `config.inferenceProvider` selects a route when it is available. Confirm the downstream provider and its data policy before sending private input.

## Configuration options

`max_new_tokens` is mapped to the chat API's `max_tokens` when that field is not already set. `apiBaseUrl` changes the endpoint and credential recipient; never send a real Hub token to an unverified custom URL. See the [Hugging Face provider documentation](https://www.promptfoo.dev/docs/providers/huggingface/).
