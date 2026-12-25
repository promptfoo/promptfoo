---
sidebar_label: LLM Providers
description: Configure model providers and custom targets in Promptfoo to compare APIs, local models, agents, and application endpoints. Find provider IDs and setup guides.
---

# LLM Providers

Providers connect Promptfoo to language models and AI services. In your config, `providers` and `targets` are interchangeable.

## Quick Start

Here's a basic example of configuring providers in your promptfoo YAML config:

```yaml
providers:
  - anthropic:messages:claude-opus-5
  - openai:gpt-5
  - openai:gpt-5-mini
  - google:gemini-3.6-flash
  - id: vertex:gemini-3.6-flash
    config:
      region: global
```

## Available Providers

| API Providers                                           | Description                                                             | Syntax & Example                                                                                                      |
| ------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [OpenAI](./openai.md)                                   | GPT-6 Luna, Sol, Astra, and other OpenAI models                         | `openai:gpt-6-luna` or `openai:gpt-6-sol`                                                                             |
| [Anthropic](./anthropic.md)                             | Claude models                                                           | `anthropic:messages:claude-opus-5-5`                                                                                  |
| [Claude Agent SDK](./claude-agent-sdk.md)               | Claude Agent SDK                                                        | `anthropic:claude-agent-sdk`                                                                                          |
| [Claude Managed Agents](./claude-managed-agents.md)     | Hosted Claude agents and dynamic workflows                              | `anthropic:managed-agents`                                                                                            |
| [HTTP](./http.md)                                       | Generic HTTP-based providers                                            | `https://api.example.com/v1/chat/completions`                                                                         |
| [A2A](./a2a.md)                                         | Agent2Agent HTTP+JSON agents                                            | `a2a:https://agent.example.com/a2a/v1`                                                                                |
| [Javascript](./custom-api.md)                           | Custom - JavaScript file                                                | `file://path/to/custom_provider.js`                                                                                   |
| [Python](./python.md)                                   | Custom - Python file                                                    | `file://path/to/custom_provider.py`                                                                                   |
| [Ruby](./ruby.md)                                       | Custom - Ruby file                                                      | `file://path/to/custom_provider.rb`                                                                                   |
| [Shell Command](./custom-script.md)                     | Custom - script-based providers                                         | `exec: python chain.py`                                                                                               |
| [OpenAI Agents](./openai-agents.md)                     | OpenAI Agents SDK agents and handoffs                                   | `openai:agents:my-agent`                                                                                              |
| [OpenAI Agents API](./openai-agents-api.md)             | Managed Codex sessions and hosted sandboxes                             | `openai:agents-api:gpt-6-astra`                                                                                       |
| [OpenAI Codex App Server](./openai-codex-app-server.md) | Experimental Codex app-server provider for streamed agent events        | `openai:codex-app-server`                                                                                             |
| [OpenAI Codex SDK](./openai-codex-sdk.md)               | OpenAI Codex SDK for code generation and analysis                       | `openai:codex-sdk`                                                                                                    |
| [OpenAI Codex Security SDK](./openai-codex-security.md) | Security scans, finding validation, coverage, and cost evals            | `openai:codex-security`                                                                                               |
| [OpenAI Decisions API](./openai-decisions.md)           | Structured predicates, classifications, and ordered scores              | `openai:decisions:gpt-6-luna`                                                                                         |
| [OpenAI GPT-Live](./openai-live.md)                     | Full-duplex voice with backend delegation                               | `openai:live:gpt-live-1`                                                                                              |
| [Open Interpreter](./openinterpreter.md)                | Open Interpreter coding agent with sandbox and approval controls        | `openinterpreter:gpt-5.4`                                                                                             |
| [Abliteration](./abliteration.md)                       | OpenAI-compatible chat and multimodal models                            | `abliteration:abliterated-model-large-v2`                                                                             |
| [AI21 Labs](./ai21.md)                                  | Jamba models                                                            | `ai21:jamba-mini`                                                                                                     |
| [AI/ML API](./aimlapi.md)                               | Access models through the AI/ML API                                     | `aimlapi:chat:deepseek-r1`                                                                                            |
| [Alibaba Cloud (Qwen)](./alibaba.md)                    | Alibaba Cloud's Qwen models                                             | `alibaba:qwen-max` or `qwen-plus`                                                                                     |
| [Atlas Cloud](./atlascloud.md)                          | OpenAI-compatible AI model aggregation platform                         | `atlascloud:deepseek-v3`                                                                                              |
| [AWS Bedrock](./aws-bedrock.md)                         | AWS-hosted models from various providers                                | `bedrock:us.anthropic.claude-opus-5`                                                                                  |
| [AWS Bedrock Agents](./bedrock-agents.md)               | Amazon Bedrock Agents for orchestrating AI workflows                    | `bedrock-agent:YOUR_AGENT_ID`                                                                                         |
| [Amazon SageMaker](./sagemaker.md)                      | Models deployed on SageMaker endpoints                                  | `sagemaker:custom:my-endpoint-name`                                                                                   |
| [Azure OpenAI](./azure.md)                              | Azure-hosted OpenAI models                                              | `azure:responses:my-deployment-name`                                                                                  |
| [Cerebras](./cerebras.md)                               | High-performance inference API for Llama models                         | `cerebras:llama-4-scout-17b-16e-instruct`                                                                             |
| [Cloudflare AI](./cloudflare-ai.md)                     | Cloudflare's OpenAI-compatible AI platform                              | `cloudflare-ai:@cf/deepseek-ai/deepseek-r1-distill-qwen-32b`                                                          |
| [Cloudflare AI Gateway](./cloudflare-gateway.md)        | Route requests through Cloudflare AI Gateway                            | `cloudflare-gateway:openai:gpt-5.2`                                                                                   |
| [Cloudera](./cloudera.md)                               | Cloudera AI Inference Service                                           | `cloudera:llama-2-13b-chat`                                                                                           |
| [CometAPI](./cometapi.md)                               | 500+ AI models from multiple providers via unified API                  | `cometapi:chat:gpt-5-mini` or `cometapi:image:dall-e-3`                                                               |
| [Cohere](./cohere.md)                                   | Cohere chat, embeddings, and audio transcription                        | `cohere:command-a-03-2025`, `cohere:transcription`                                                                    |
| [Databricks](./databricks.md)                           | Databricks Foundation Model APIs                                        | `databricks:databricks-meta-llama-3-3-70b-instruct`                                                                   |
| [DeepSeek](./deepseek.md)                               | DeepSeek's language models                                              | `deepseek:deepseek-flash`                                                                                             |
| [Docker Model Runner](./docker.md)                      | Evaluate with local models                                              | `docker:ai/llama3.2:3B-Q4_K_M`                                                                                        |
| [Envoy AI Gateway](./envoy.md)                          | OpenAI-compatible AI Gateway proxy                                      | `envoy:my-model`                                                                                                      |
| [ElevenLabs](./elevenlabs.md)                           | Speech, transcription, agents, and audio utilities                      | `elevenlabs:tts`, `elevenlabs:stt`, `elevenlabs:agents`                                                               |
| [F5](./f5.md)                                           | OpenAI-compatible AI Gateway interface                                  | `f5:path-name`                                                                                                        |
| [fal.ai](./fal.md)                                      | Image Generation Provider                                               | `fal:image:fal-ai/fast-sdxl`                                                                                          |
| [Fireworks AI](./fireworks.md)                          | Various hosted models                                                   | `fireworks:accounts/fireworks/models/gpt-oss-120b`                                                                    |
| [Fish Audio](./fish-audio.md)                           | S3 Pro text-to-speech                                                   | `fish-audio:tts:s3-pro`                                                                                               |
| [FlexAI](./flexai.md)                                   | OpenAI-compatible chat and embedding models                             | `openai:chat:DeepSeek-V4-Flash-0731`                                                                                  |
| [Google AI Studio](./google.md)                         | Gemini, Gemma, Live API, image and video generation                     | `google:gemini-3.8-flash`, `google:gemini-nano-banana-2.1`, `google:interactions:gemini-omni-1.2-flash`               |
| [Gemini Decisions](./google.md#gemini-decisions-api)    | Yes/no probabilities, classifications, and ordered scores               | `google:decisions:gemini-decision-1`                                                                                  |
| [Google Vertex AI](./vertex.md)                         | Google Cloud models, OpenAI Responses, Live API, and Veo video          | `vertex:gemini-3.8-flash`, `vertex:gpt-6-luna`                                                                        |
| [Groq](./groq.md)                                       | High-performance inference API                                          | `groq:openai/gpt-oss-120b`                                                                                            |
| [Helicone AI Gateway](./helicone.md)                    | Self-hosted AI gateway for unified provider access                      | `helicone:openai/gpt-5`, `helicone:anthropic/claude-sonnet-5`                                                         |
| [Hyperbolic](./hyperbolic.md)                           | OpenAI-compatible Llama 3 provider                                      | `hyperbolic:meta-llama/Llama-3.3-70B-Instruct`                                                                        |
| [Hugging Face](./huggingface.md)                        | Access thousands of models                                              | `huggingface:chat:meta-llama/Llama-3.3-70B-Instruct`                                                                  |
| [JFrog ML](./jfrog.md)                                  | JFrog's LLM Model Library                                               | `jfrog:llama_3_8b_instruct`                                                                                           |
| [LiteLLM](./litellm.md)                                 | Unified interface for 400+ LLMs with embedding support                  | `litellm:gpt-5`, `litellm:embedding:text-embedding-3-small`                                                           |
| [Llama API](./llamaApi.md)                              | Retired. Use the Meta Model API or a third-party Llama host             | -                                                                                                                     |
| [Meta Model API](./meta.md)                             | Meta's Muse Spark reasoning models with multimodal input                | `meta:muse-spark-1.3`                                                                                                 |
| [MiniMax](./minimax.md)                                 | OpenAI-compatible MiniMax M3 and M2.7 chat models                       | `minimax:MiniMax-M3`, `minimax:MiniMax-M2.7`                                                                          |
| [Mistral AI](./mistral.md)                              | Mistral's language models                                               | `mistral:magistral-medium-latest`                                                                                     |
| [MLflow Gateway](./mlflow-gateway.md)                   | Unified LLM proxy with secrets management and governance                | `mlflow-gateway:my-chat-endpoint`                                                                                     |
| [ModelsLab](./modelslab.md)                             | Text-to-image generation with Flux, SDXL, and community models          | `modelslab:image:flux`                                                                                                |
| [Moonshot (Kimi)](./moonshot.md)                        | OpenAI-compatible Kimi K3/K2 thinking, chat, and vision models          | `moonshot:kimi-k3`                                                                                                    |
| [Nscale](./nscale.md)                                   | Serverless OpenAI-compatible inference                                  | `nscale:openai/gpt-oss-120b`                                                                                          |
| [Novita](./novita.md)                                   | OpenAI-compatible chat, completion, and embedding models                | `novita:chat:meta-llama/llama-3.3-70b-instruct`                                                                       |
| [NVIDIA NIM](./nvidia.md)                               | NVIDIA's hosted inference API at build.nvidia.com                       | `nvidia:meta/llama-3.3-70b-instruct`                                                                                  |
| [OpenClaw](./openclaw.md)                               | Personal AI assistant framework with agent tools                        | `openclaw`                                                                                                            |
| [OpenCode SDK](./opencode-sdk.md)                       | OpenCode agent using its configured model                               | `opencode:sdk`                                                                                                        |
| [OpenLLM](./openllm.md)                                 | BentoML's model serving framework                                       | Compatible with OpenAI syntax                                                                                         |
| [OpenRouter](./openrouter.md)                           | Unified API for multiple providers                                      | `openrouter:openai/gpt-5.6-sol`                                                                                       |
| [OrcaRouter](./orcarouter.md)                           | Adaptive multi-provider router with workload-aware routing              | `orcarouter:openai/gpt-5.5`, `orcarouter:orcarouter/auto`                                                             |
| [Perplexity AI](./perplexity.md)                        | Search-augmented chat with citations                                    | `perplexity:sonar-pro`                                                                                                |
| [Portkey](../integrations/portkey.md)                   | OpenAI-compatible gateway with Portkey configuration headers            | `portkey:<model>`                                                                                                     |
| [QuiverAI](./quiverai.md)                               | SVG vector graphics: text→SVG generation and image→SVG vectorize        | `quiverai:arrow-1.1`, `quiverai:vectorize:arrow-1.1-max`                                                              |
| [Replicate](./replicate.md)                             | Various hosted models                                                   | `replicate:stability-ai/sdxl`                                                                                         |
| [Slack](./slack.md)                                     | Human feedback via Slack channels/DMs                                   | `slack:C0123ABCDEF` or `slack:channel:C0123ABCDEF`                                                                    |
| [Snowflake Cortex](./snowflake.md)                      | Snowflake's AI platform with Claude, GPT, and Llama models              | `snowflake:mistral-large2`                                                                                            |
| [Together AI](./togetherai.md)                          | Various hosted models                                                   | Compatible with OpenAI syntax                                                                                         |
| [TrueFoundry](./truefoundry.md)                         | Enterprise AI Gateway (LLM, MCP, and Agent Gateway)                     | `truefoundry:openai-main/gpt-5`, `truefoundry:anthropic-main/claude-sonnet-5`                                         |
| [TypeSafe](./typesafe.md)                               | Jev System One model for fast grading and classification                | `typesafe:jev-latest`, `typesafe:jev-1.13.0`                                                                          |
| [Vercel AI Gateway](./vercel.md)                        | Unified AI Gateway with 0% markup and built-in failover                 | `vercel:openai/gpt-4o-mini`, `vercel:anthropic/claude-sonnet-5`                                                       |
| [Voyage AI](./voyage.md)                                | Specialized embedding models                                            | `voyage:voyage-3`                                                                                                     |
| [vLLM](./vllm.md)                                       | Local OpenAI-compatible serving and self-hosted judges                  | `openai:chat:<served-model-name>` with `apiBaseUrl`                                                                   |
| [Ollama](./ollama.md)                                   | Local                                                                   | `ollama:chat:llama3.3`                                                                                                |
| [LocalAI](./localai.md)                                 | Local                                                                   | `localai:gpt4all-j`                                                                                                   |
| [Llamafile](./llamafile.md)                             | OpenAI-compatible llamafile server                                      | Uses OpenAI provider with custom endpoint                                                                             |
| [llama.cpp](./llama.cpp.md)                             | Local                                                                   | `llama:7b`                                                                                                            |
| [Transformers.js](./transformers.md)                    | Local ONNX inference via Transformers.js                                | `transformers:text-generation:Xenova/gpt2`                                                                            |
| [MCP (Model Context Protocol)](./mcp.md)                | Direct MCP server integration for testing agentic systems               | `mcp` with server configuration                                                                                       |
| [n8n](./n8n.md)                                         | Evaluate n8n AI agents and workflows via webhooks                       | `n8n:https://your-n8n.com/webhook/workflow-id`                                                                        |
| [Text Generation WebUI](./text-generation-webui.md)     | Gradio WebUI                                                            | Compatible with OpenAI syntax                                                                                         |
| [WebSocket](./websocket.md)                             | WebSocket-based providers                                               | `ws://example.com/ws`                                                                                                 |
| [Webhook](./webhook.md)                                 | Custom - Webhook integration                                            | `webhook:http://example.com/webhook`                                                                                  |
| [Echo](./echo.md)                                       | Custom - For testing purposes                                           | `echo`                                                                                                                |
| [Manual Input](./manual-input.md)                       | Custom - CLI manual entry                                               | `promptfoo:manual-input`                                                                                              |
| [Go](./go.md)                                           | Custom - Go file                                                        | `file://path/to/your/script.go`                                                                                       |
| [Web Browser](./browser.md)                             | Custom - Automate web browser interactions                              | `browser`                                                                                                             |
| [Sequence](./sequence.md)                               | Custom - Multi-prompt sequencing                                        | `sequence` with config.inputs array                                                                                   |
| [Simulated User](./simulated-user.md)                   | Custom - Conversation simulator                                         | `promptfoo:simulated-user`                                                                                            |
| [WatsonX](./watsonx.md)                                 | IBM's WatsonX                                                           | `watsonx:ibm/granite-4-h-small`                                                                                       |
| [X.AI](./xai.md)                                        | X.AI's models (text, image, video, voice)                               | `xai:grok-4.3`, `xai:image:grok-imagine-image`, `xai:video:grok-imagine-video`, `xai:voice:grok-voice-think-fast-2.0` |
| [XiuAI](./xiuai.md)                                     | Multi-protocol gateway for frontier, open-weight, and uncensored models | `xiuai:deepseek-v4.1-flash-uncensored`, `xiuai:responses:gpt-6-luna`, `xiuai:messages:claude-sonnet-5`                |

## Provider Syntax

Providers are specified using various syntax options:

1. Simple string format:

   ```yaml
   provider_name:model_name
   ```

   Example: `openai:gpt-5` or `anthropic:claude-opus-5`

2. Object format with configuration:

   ```yaml
   - id: provider_name:model_name
     config:
       option1: value1
       option2: value2
   ```

   Example:

   ```yaml
   - id: openai:gpt-5
     config:
       max_output_tokens: 2048
   ```

3. File-based configuration:

   Load a single provider:

   ```yaml title="provider.yaml"
   id: openai:gpt-5
   ```

   Or multiple providers:

   ```yaml title="providers.yaml"
   - id: openai:gpt-5
     config:
       reasoning: { effort: low }
   - id: anthropic:messages:claude-opus-5
     config:
       max_tokens: 1000
   ```

   Reference in your configuration:

   ```yaml title="promptfooconfig.yaml"
   providers:
     - file://provider.yaml # single provider as an object
     - file://providers.yaml # multiple providers as an array
   ```

## Configuring Providers

Most providers use environment variables for authentication:

```sh
export OPENAI_API_KEY=your_api_key_here
export ANTHROPIC_API_KEY=your_api_key_here
```

You can also specify API keys in your configuration file:

```yaml
providers:
  - id: openai:gpt-5
    config:
      apiKey: your_api_key_here
```

For providers that support `env` overrides, values are resolved in this order:
provider `env`, evaluation `env`, `--env-file`, then shell variables. Explicit provider
`config` values take priority. See each provider's documentation for supported settings.

To run a test against a subset of your providers, copy their IDs or labels into that test's `providers` list. [Filtering tests by provider](/docs/configuration/test-cases#filtering-tests-by-provider)

### Overriding Pricing

To override a provider's cost estimate, set `config.inputCost` and `config.outputCost` in USD per token. Use `config.cost` for a single rate. OpenAI audio models also accept `audioInputCost` and `audioOutputCost`, with `audioCost` as the shared fallback.

## Custom Integrations

promptfoo supports several types of custom integrations:

1. File-based providers:

   ```yaml
   providers:
     - file://path/to/provider_config.yaml
   ```

2. JavaScript providers:

   ```yaml
   providers:
     - file://path/to/custom_provider.js
   ```

3. Python providers:

   ```yaml
   providers:
     - id: file://path/to/custom_provider.py
   ```

4. HTTP/HTTPS API:

   ```yaml
   providers:
     - id: https://api.example.com/v1/chat/completions
       config:
         headers:
           Authorization: 'Bearer your_api_key'
   ```

5. WebSocket:

   ```yaml
   providers:
     - id: ws://example.com/ws
       config:
         messageTemplate: '{"prompt": "{{prompt}}"}'
   ```

6. Custom scripts:

   ```yaml
   providers:
     - 'exec: python chain.py'
   ```

## Common Configuration Options

Many providers support these common configuration options:

- `temperature`: Controls randomness (0.0 to 1.0)
- `max_tokens`: Maximum number of tokens to generate
- `max_output_tokens` limits output tokens, including reasoning tokens, for the OpenAI Responses API
- `max_completion_tokens` limits output tokens for OpenAI Chat Completions
- `top_p`: Nucleus sampling parameter
- `frequency_penalty`: Penalizes frequent tokens
- `presence_penalty`: Penalizes new tokens based on presence in text
- `stop`: Sequences where the API will stop generating further tokens

On OpenAI, `openai:gpt-5` uses the [Responses API](./openai.md#responses-api) by default. To evaluate Chat Completions, specify `openai:chat:gpt-5`.

```yaml
providers:
  - id: openai:gpt-5
    config:
      max_output_tokens: 2048
      reasoning: { effort: low }
```

## Model Context Protocol (MCP)

Promptfoo supports the Model Context Protocol (MCP) for enabling advanced tool use and agentic capabilities in LLM providers. MCP allows you to connect providers to external MCP servers to enable tool orchestration, memory, and more.

### Basic MCP Configuration

Enable MCP for a provider by adding the `mcp` block to your provider's configuration:

```yaml
providers:
  - id: openai:chat:gpt-5
    config:
      mcp:
        enabled: true
        server:
          command: npx
          args: ['-y', '@modelcontextprotocol/server-memory']
          name: memory
```

### Multiple MCP Servers

You can connect a single provider to multiple MCP servers:

```yaml
providers:
  - id: openai:chat:gpt-5
    config:
      mcp:
        enabled: true
        servers:
          - command: npx
            args: ['-y', '@modelcontextprotocol/server-memory']
            name: server_a
          - url: http://localhost:8001
            name: server_b
```

For detailed MCP documentation and advanced configurations, see the [MCP Integration Guide](../integrations/mcp.md).

## Advanced Usage

### Linking Custom Providers to Cloud Targets (Promptfoo Cloud)

:::info Promptfoo Cloud Feature
This feature is available in [Promptfoo Cloud](/docs/enterprise) deployments.
:::

Link custom providers ([Python](/docs/providers/python/), [JavaScript](/docs/providers/custom-api/), [HTTP](/docs/providers/http/)) to cloud targets using `linkedTargetId`. This groups findings from multiple eval runs under the same target in the dashboard.

```yaml
providers:
  - id: 'file://my_provider.py'
    config:
      linkedTargetId: 'promptfoo://provider/12345678-1234-1234-1234-123456789abc'
```

See [Linking Local Targets to Cloud](/docs/red-team/troubleshooting/linking-targets/) for setup instructions.

### Using Cloud Targets with Local Config Overrides

:::info Promptfoo Cloud Feature

This feature is available in [Promptfoo Cloud](/docs/enterprise) deployments.

:::

Cloud targets store provider configurations (API keys, base settings) in Promptfoo Cloud. Reference them using the `promptfoo://provider/` protocol and optionally override specific config values locally.

**Basic usage:**

```yaml
providers:
  - promptfoo://provider/12345-abcd-uuid
```

**Override cloud config locally:**

```yaml
providers:
  - id: promptfoo://provider/12345-abcd-uuid
    config:
      temperature: 0.9 # Override cloud temperature
      max_tokens: 2000 # Override cloud max_tokens
    label: 'Custom Label' # Override display name
```

Local config takes precedence, allowing you to:

- Store API keys centrally in the cloud
- Override model parameters per eval (temperature, max_tokens, etc.)
- Test different configurations without modifying the cloud target
- Customize labels and other metadata locally

All fields from the cloud provider are preserved unless explicitly overridden.

## Retired providers

[GitHub Models](./github.md) retired on July 30, 2026. Its inference API is unavailable; choose another provider with its own credentials. GitHub Copilot is a separate service.
