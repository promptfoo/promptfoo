---
title: OpenAI
sidebar_position: 1
description: 'Run OpenAI evals with Promptfoo. Choose an API, configure models, test structured output and tools, and use images, audio, caching, and compatible endpoints.'
---

import Link from '@docusaurus/Link';

# OpenAI

Use Promptfoo to compare OpenAI models, test prompts, and check your application's outputs. Start with the Responses API for new text and image-input evals, following [OpenAI's recommendation](https://developers.openai.com/api/docs/guides/migrate-to-responses). Use Chat Completions when that is the API your application calls.

For OpenAI models hosted on Google Cloud, use the [Vertex provider](./vertex.md#openai-models-private-preview) with Google Application Default Credentials (ADC).

## Quickstart

1. Set `OPENAI_API_KEY` in your shell or secret manager. You can create a key in the [OpenAI dashboard](https://platform.openai.com/api-keys).

   ```sh
   export OPENAI_API_KEY=your_api_key_here
   ```

2. Save this configuration as `promptfooconfig.yaml`:

   ```yaml title="promptfooconfig.yaml"
   prompts:
     - |-
       Classify this support ticket as billing or technical.
       Reply with only the label.
       Ticket: {{ticket}}

   providers:
     - id: openai:gpt-6-luna
       config:
         reasoning:
           effort: low
         max_output_tokens: 2048

   tests:
     - vars:
         ticket: I was charged twice for my subscription.
       assert:
         - type: equals
           value: billing
     - vars:
         ticket: The app crashes when I try to sign in.
       assert:
         - type: equals
           value: technical
   ```

3. Run the eval from the directory containing the configuration:

   ```sh
   npx promptfoo@latest eval --no-share --no-cache -o results.json
   ```

The expected outputs are `billing` and `technical`. Check the pass/fail results and any provider errors in `results.json`; the export can contain prompts and model outputs. `--no-share` prevents automatic Cloud sharing, while `--no-cache` forces fresh, potentially billable requests. Neither disables local result storage or the explicit export. To compare models, add another entry under `providers`.

The CLI loads `.env` from its working directory. Use `--env-file` for a different trusted file, and keep credential files out of version control.

For TypeScript or API authoring, `promptfoo/contracts` exports portable config schemas and types for explicit Chat Completions, Responses, Completions, and embedding routes:

```typescript
import {
  OpenAiProviderOptionsInputSchema,
  type OpenAiProviderOptionsInput,
} from 'promptfoo/contracts';

const provider = {
  id: 'openai:responses:my-model',
  config: { max_output_tokens: 2048 },
} satisfies OpenAiProviderOptionsInput;

const validation = OpenAiProviderOptionsInputSchema.safeParse(provider);
```

Each config schema also exports a matching `*InputJsonSchema` for JSON Schema consumers. These contracts check serializable authoring input without loading files, resolving credentials, applying runtime defaults, or executing callbacks. Use string callback code or `file://` references in authoring input. Existing runtime validation remains compatible with in-process functions; these contracts do not automatically change YAML editor validation or select an API for bare `openai:<model>` IDs.

## Models

On OpenAI's API, `openai:<model>` defaults to Responses for text generation. To choose the API explicitly, use `openai:responses:<model>` or `openai:chat:<model>`. See [migrating older configurations](#migrating-older-configurations) for Chat-specific settings and output formats.

`openai:chat:chat-latest` and `openai:responses:chat-latest` use [OpenAI's current ChatGPT Instant alias](https://developers.openai.com/api/docs/models/chat-latest). Its underlying snapshot can change; use a dated model for stable eval baselines.

[Published Standard pricing](https://developers.openai.com/api/docs/pricing) is $5 input, $0.50 cached input, and $30 output per million tokens, including image-input tokens. Other service tiers remain unpriced unless you configure explicit costs.

| Task                                   | Provider ID                                | Guide                                                                    |
| -------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------ |
| Text prompts, vision, and tool calling | `openai:<model>`                           | [Responses API](#responses-api)                                          |
| Chat Completions                       | `openai:chat:<model>`                      | [Parameters](#configuring-parameters)                                    |
| Classification and scoring             | `openai:decisions:<model>`                 | [Decisions API](./openai-decisions.md)                                   |
| Embeddings                             | `openai:embedding:<model>`                 | [Embedding dimensions](#reducing-embedding-dimensions)                   |
| Moderation                             | `openai:moderation:omni-moderation-latest` | [Moderation assertions](/docs/configuration/expected-outputs/moderation) |
| Image generation and editing           | `openai:image:<model>`                     | [Images](#images)                                                        |
| Audio input and output                 | `openai:chat:gpt-audio-1.5`                | [Audio](#audio-capabilities)                                             |
| Text to speech                         | `openai:tts:gpt-realtime-2.1-mini`         | [Text to speech](#text-to-speech)                                        |
| Conversational Realtime                | `openai:realtime:gpt-realtime-2.1`         | [Realtime](#realtime-api-models)                                         |
| Full-duplex voice                      | `openai:live:gpt-live-1.2`                 | [GPT-Live](./openai-live.md)                                             |

For file transcription, see [audio transcription](#audio-transcription). For Agents SDK and Codex workflows, see [agent providers](#agentic-providers).

OpenAI has deprecated the Daybreak Blue and Red model aliases. Select a model your project can access and set the [Daybreak access program](#daybreak-access-programs) on a Responses request. The Daybreak shorthand IDs continue to select Responses on native OpenAI endpoints. See the [Blue](https://developers.openai.com/api/docs/models/gpt-daybreak-blue-latest) and [Red](https://developers.openai.com/api/docs/models/gpt-daybreak-red-latest) model cards.

Projects with trusted access can use `openai:gpt-rosalind-research`, `openai:gpt-5.6-cyber`, `openai:gpt-6-cyber`, or `openai:gpt-6.2-cyber` on the native Responses endpoint.

Promptfoo requires an explicit endpoint for Rosalind Discovery on native OpenAI hosts. Select `openai:responses:gpt-rosalind-discovery` or `openai:chat:gpt-rosalind-discovery` for an endpoint your project supports.

<Link id="gpt-51" />
<Link id="available-models" />
<Link id="key-features" />
<Link id="usage-examples-1" />
<Link id="reasoning-modes" />
<Link id="migration-from-gpt-5" />
<Link id="key-capabilities" />
<Link id="usage-examples-2" />
<Link id="reasoning-effort-levels" />
<Link id="best-practices" />
<Link id="gpt-52" />
<Link id="available-models-1" />
<Link id="key-specifications" />
<Link id="usage-examples-3" />
<Link id="key-improvements-over-gpt-51" />
<Link id="reasoning-effort-levels-1" />
<Link id="gpt-53-instant" />
<Link id="available-models-2" />
<Link id="key-specifications-1" />
<Link id="usage-examples-4" />
<Link id="gpt-56-limited-preview" />
<Link id="gpt-55" />
<Link id="available-models-3" />
<Link id="key-specifications-2" />
<Link id="usage-examples-5" />
<Link id="gpt-54" />
<Link id="available-models-4" />
<Link id="key-specifications-3" />
<Link id="usage-examples-6" />

Choose a model you can access, then test it with representative inputs. [OpenAI's model catalog](https://developers.openai.com/api/docs/models) lists current availability, capabilities, and limits. The main text-model choices are:

| Model           | Starting point for                                  |
| --------------- | --------------------------------------------------- |
| `gpt-6-luna`    | Simple tasks and high-volume evals                  |
| `gpt-6-sol`     | Complex tasks with balanced cost                    |
| `gpt-6.1-terra` | Visual reasoning, computer use, and writing         |
| `gpt-6.1-sol`   | Complex coding, computer use, and professional work |
| `gpt-6-astra`   | Complex reasoning and coding                        |
| `gpt-6.2-sol`   | Everyday coding and agent workflows                 |
| `gpt-6.2-astra` | Complex reasoning and coding with Pro or Ultrafast  |
| `gpt-6.3-astra` | Coding, visual design, research, and audio analysis |

Eligible projects can use [Healthcare configurations](https://developers.openai.com/api/docs/pricing#healthcare-model-configurations) through Responses. Append `-healthcare` to the model ID for Astra (6, 6.2, or 6.3), Sol (6.1 or 6.2), Terra (6.1), or Luna (6). For example, use `openai:gpt-6.2-sol-healthcare`. When a response reports cache writes with no published rate, Promptfoo omits the cost estimate unless you set `inputCost` or `cost`.

Check [OpenAI pricing](https://developers.openai.com/api/docs/pricing) before a large run. Model access and API billing belong to your OpenAI account.

<details>
<summary>Aliases, snapshots, and default models</summary>

The Responses default on native OpenAI hosts, including regional endpoints, covers aliases, dated snapshots, and unrecognized text model IDs. Audio chat models and `gpt-5-search-api` use Chat Completions. For a compatible gateway, [select an API it supports](#connection-settings).

With the model omitted, `openai:responses` and `openai:chat` each select `gpt-6-sol` on their respective endpoints. The built-in OpenAI grading, suggestions, and web search providers use `gpt-6-sol` via Responses on native hosts. Specify a model ID to override these defaults. When a model has dated snapshots, use one to hold the model version constant across runs. A fixed snapshot does not guarantee identical outputs.

`openai:embedding` and `openai:embeddings` default to `text-embedding-3-large`; both prefixes accept an explicit model. The three embedding model IDs and both `omni-moderation` IDs also work without an endpoint prefix. `openai:speech:` is an alias for `openai:tts:`.

</details>

### GPT-5.6

The `gpt-5.6` model alias selects Sol. Sol, Terra, and Luna support Chat Completions and Responses. In Responses, use `reasoning.effort` to set the reasoning budget and `reasoning.mode: pro` for Pro mode:

```yaml
providers:
  - id: openai:gpt-5.6-sol
    config:
      reasoning:
        effort: high
        mode: pro
      max_output_tokens: 8192
```

Accepted reasoning efforts vary by model. See the [model catalog](https://developers.openai.com/api/docs/models) before changing them. Codex's `ultra` setting is not a Responses API reasoning effort.

### GPT-6 Astra

Use `openai:gpt-6-astra` for Astra evals with tools. `openai:chat:gpt-6-astra` supports text generation, but Astra tool calling requires Responses.

Astra accepts `low`, `medium`, `high`, `xhigh`, and `max` reasoning effort. It does not accept `none` or `minimal`. Promptfoo removes unsupported sampling and log-probability parameters for Astra. See the [Astra model guide](https://developers.openai.com/api/docs/models/gpt-6-astra).

### GPT-6 Sol and Luna

Use `openai:gpt-6-sol` for complex tasks or `openai:gpt-6-luna` for lower-cost evals. Both support text and image inputs, structured output, and `none`, `low`, `medium` (the API default), `high`, `xhigh`, and `max` reasoning effort. Chat Completions function calling requires `reasoning_effort: none`; use Responses for tools with reasoning enabled.

Sampling and log-probability options are supported only with reasoning effort `none`. With other efforts, Promptfoo removes them. See the [Sol](https://developers.openai.com/api/docs/models/gpt-6-sol) and [Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) model guides.

When reasoning effort is known to be `none`, Promptfoo defaults `temperature` to `0` unless `omitDefaults: true`.

For advanced Responses conversations, a [`configuration_update`](https://developers.openai.com/api/docs/guides/reasoning#change-reasoning-mid-conversation) input can change the effort mid-conversation. Promptfoo accounts for these updates in standard, single-agent requests; Pro and multi-agent modes use the request-level effort. If stored conversation history makes the effort unknown, Promptfoo forwards explicit sampling options for the API to validate.

### GPT-6.1 Sol

Use `openai:gpt-6.1-sol` for Responses, or `openai:chat:gpt-6.1-sol` for Chat Completions without tools. Tool calling requires Responses.

```yaml
providers:
  - id: openai:gpt-6.1-sol
    config:
      reasoning:
        effort: high
      max_output_tokens: 8192
```

GPT-6.1 Sol accepts `low`, `medium` (the API default), `high`, `xhigh`, and `max`; it does not accept `none` or `minimal`. Promptfoo removes unsupported sampling and log-probability parameters. Fast and Ultrafast modes support US and EU data residency. See the [GPT-6.1 Sol model guide](https://developers.openai.com/api/docs/models/gpt-6.1-sol).

GPT-6.1 Terra supports `none`, `low`, `medium` (the default), `high`, `xhigh`, and `max`. Use `openai:gpt-6.1-terra` for tool calls and `openai:chat:gpt-6.1-terra` for Chat Completions without tools. See the [GPT-6.1 Terra model card](https://developers.openai.com/api/docs/models/gpt-6.1-terra).

### GPT-6.2 Astra and Sol

Use `openai:gpt-6.2-astra` or `openai:gpt-6.2-sol` for the Responses API, including tool calls. For Chat Completions without tools, use `openai:chat:gpt-6.2-astra` or `openai:chat:gpt-6.2-sol`. Both models accept `low`, `medium`, `high`, `xhigh`, and `max` reasoning effort. Promptfoo omits sampling and log-probability parameters on both endpoints. See the [GPT-6.2 migration guide](https://developers.openai.com/api/docs/guides/latest-model#migration-quickstart).

To run a multi-agent Responses eval, set `config.passthrough.multi_agent` to `{ enabled: true, max_concurrent_subagents: 3 }`. Promptfoo enables the beta on OpenAI endpoints and grades the root agent's final answer. For a proxy that forwards to OpenAI, add `OpenAI-Beta: responses_multi_agent=v1` to `config.headers`. When a turn ends with function calls, Promptfoo returns the callback results or serialized calls. Inspect `raw.output` for commentary, subagent messages, and tool calls. [OpenAI multi-agent guide](https://developers.openai.com/api/docs/guides/responses-multi-agent)

For an Azure OpenAI deployment, set `config.apiBaseUrl` to `https://YOUR-RESOURCE.openai.azure.com/openai/v1?api-version=preview` and enable `multi_agent` as above. Promptfoo grades the root agent's final answer using Azure's preview API. [Azure multi-agent guide](https://learn.microsoft.com/azure/foundry/openai/how-to/responses-multi-agent)

For hosted deployments, configure the deployment or model ID from [Azure Foundry](./azure.md#azure-responses-api) or [Amazon Bedrock](./aws-bedrock.md). For a gateway, use the model ID and credentials described in the [OpenRouter](./openrouter.md), [Vercel AI Gateway](./vercel.md), or [LiteLLM](./litellm.md) guide.

Both models can also power an [Agents SDK evaluation](./openai-agents.md), a [hosted Agents API session](./openai-agents-api.md), a [Codex SDK thread](./openai-codex-sdk.md), or a [Codex App Server turn](./openai-codex-app-server.md).

### GPT-6.3 Astra

Use `openai:gpt-6.3-astra` for Responses, including tools, or `openai:chat:gpt-6.3-astra` for Chat Completions without tools. Both accept `low`, `medium`, `high`, `xhigh`, and `max` reasoning effort.

When [migrating from GPT-6.2 Astra](https://developers.openai.com/api/docs/guides/latest-model/gpt-6.3-astra), remove `reasoning.mode: pro` and replace `service_tier: ultrafast` with `fast` or omit it for the default tier.

```yaml
providers:
  - id: openai:gpt-6.3-astra
    config:
      reasoning:
        effort: high
      max_output_tokens: 8192
```

For [persistent reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning), omit fixed effort, set `reasoning.experimental.persistent.deadline` to `24h`, and include `{ type: clock }` in `config.tools`. For [video analysis](https://developers.openai.com/api/docs/guides/tools-video-understanding), pair the hosted `{ type: video_read, execution: server }` tool with an `input_video_reference` content block that specifies `execution: server` and the uploaded video's `file_id`.

### Fine-tuned models {#fine-tuned-and-legacy-completion-models}

Use the full fine-tuned model ID with an endpoint supported by the base model.

```yaml
providers:
  - openai:responses:ft:gpt-4.1-mini-2025-04-14:company-name:ticket-classifier:MODEL_ID
```

Replace the example ID with your model's ID. The example base model retires January 14, 2027. OpenAI ended self-serve training on December 15, 2026. Existing fine-tunes follow the base model’s inference lifecycle. See [OpenAI's fine-tuning lifecycle](https://developers.openai.com/api/docs/deprecations#update-to-openais-self-serve-fine-tuning).

## Chat messages {#formatting-chat-messages}

A plain text prompt becomes a user message. For system instructions, conversation history, or multimodal inputs, use a JSON message array in a prompt file. See [chat threads](/docs/configuration/chat).

By default, Chat Completions sends JSON such as `42`, `null`, `{"qty": 2}`, or `[1, 2]` verbatim as a single user message. It treats a JSON array as a conversation when every entry has a string `role`. Setting `PROMPTFOO_REQUIRE_JSON_PROMPTS=true` preserves the parsed JSON value for provider validation.

Chat Completions and Responses use different multimodal content blocks. Use the formats in [image inputs](#sending-images-in-prompts) and [audio inputs](#using-audio-inputs) for your endpoint.

## Parameters {#configuring-parameters}

<Link id="reasoning-models-o1-o3-o3-pro-o3-mini-o4-mini" />
<Link id="how-reasoning-models-work" />
<Link id="reasoning-models" />
<Link id="o3-and-o4-mini-models" />
<Link id="o3-and-o4-mini" />

Put model options under the provider's `config`. Match the options to the endpoint and model:

| Setting                           | Chat Completions                          | Responses                                   |
| --------------------------------- | ----------------------------------------- | ------------------------------------------- |
| Output limit for reasoning models | `max_completion_tokens`                   | `max_output_tokens`                         |
| Reasoning effort                  | `reasoning_effort: low`                   | `reasoning: { effort: low }`                |
| Verbosity on supported models     | `verbosity: low`                          | `verbosity: low` (sent as `text.verbosity`) |
| Structured output                 | `response_format`                         | `response_format` (sent as `text.format`)   |
| System instructions               | System or developer message in the prompt | `instructions` or messages in the prompt    |

```yaml
providers:
  - id: openai:chat:gpt-6-luna
    config:
      reasoning_effort: low
      max_completion_tokens: 2048
  - id: openai:responses:gpt-6-luna
    config:
      reasoning:
        effort: low
      max_output_tokens: 2048
```

Reasoning tokens count toward the output limit and billing, even though they are not the visible answer. Leave enough room for both reasoning and the final output.

<Link id="gpt-41" />
<Link id="usage-examples" />

Promptfoo omits `temperature` for models it recognizes as reasoning models, including GPT-5, GPT-6, and o-series models. GPT-6 Sol, GPT-6 Luna, and GPT-6.1 Terra allow sampling when reasoning effort is `none`. For a non-reasoning model such as `gpt-4.1-mini`, you can set `temperature: 0` and, on Chat Completions, `max_tokens`. Check the selected model's API documentation before using other sampling options.

<details>
<summary>Defaults and additional request options</summary>

For non-reasoning requests, Promptfoo defaults to `temperature: 0` and an output limit of 1,024 tokens. For reasoning requests, Promptfoo leaves the output limit unset unless you configure it or set an applicable environment variable. Set the limit explicitly when comparing models.

`omitDefaults: true` omits Promptfoo's default temperature and output limit. Explicit configuration and environment values still apply.

| Option                                     | Use                                                                                                                                                                   |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools`, `tool_choice`                     | Declare tools and control tool selection. See [tool calling](#tool-calling).                                                                                          |
| `functionToolCallbacks`                    | Map function names to local callbacks. See [callbacks](#automatically-handling-function-tool-calls).                                                                  |
| `passthrough`                              | Add fields directly to the request body, or override generated fields. Model-specific validation still applies. Supported by Chat, Responses, embeddings, and speech. |
| `prompt_cache_key`, `prompt_cache_options` | Configure [OpenAI prompt caching](#prompt-caching-and-included-tool-results).                                                                                         |
| `service_tier`                             | Request a supported service tier, including [Ultrafast](#ultrafast-mode). On OpenAI endpoints, `fast` is sent as `priority`; either value selects Fast mode.          |
| `maxRetries`                               | Retry count for HTTP requests; defaults to 4. Set to 0 to disable retries. Hard quota failures are not retried.                                                       |

For endpoint-specific fields, see the [Chat Completions reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) and [Responses reference](https://developers.openai.com/api/reference/resources/responses/methods/create). Promptfoo's [configuration types](https://github.com/promptfoo/promptfoo/blob/main/src/providers/openai/types.ts) describe the named provider options. An API field without a named option may need `passthrough`.

</details>

### Safety identifiers

Set `config.safety_identifier` to send a stable end-user ID with Chat Completions or Responses requests. For Realtime, Promptfoo sends it as the `OpenAI-Safety-Identifier` connection header. Hash email addresses or internal user IDs before setting this value; Promptfoo sends it unchanged. See [OpenAI's safety checks guide](https://developers.openai.com/api/docs/guides/safety-checks).

```yaml
providers:
  - id: openai:responses:gpt-6-luna
    config:
      safety_identifier: hashed-user-id
```

### Ultrafast mode

Set `service_tier: ultrafast` to opt in on a supported model:

```yaml
providers:
  - id: openai:gpt-6-astra
    config:
      service_tier: ultrafast
      reasoning:
        effort: low
      max_output_tokens: 2048
```

GPT-6.2 Astra and Sol support US data residency on Ultrafast. GPT-6.1 Sol Ultrafast supports US and EU data residency and global processing. GPT-6 Astra Ultrafast supports US data residency and global processing. Access and rate limits depend on the project. See the [Ultrafast guide](https://developers.openai.com/api/docs/guides/ultrafast-mode).

### Connection settings

<Link id="using-with-azure" />

For Promptfoo Enterprise On-Prem, see [tracking OpenAI spend by team](/docs/enterprise/teams/#track-openai-spend-by-team-on-prem) for team credentials, generation and grading overrides, and project alerts.

The default base URL is `https://api.openai.com/v1`. On a third-party gateway, shorthand IDs such as `openai:gpt-4.1-mini` and unknown model names select Chat Completions. GPT-5.6 and newer GPT models default to Responses there. Use `openai:responses:<model>` or `openai:chat:<model>` to match your gateway's endpoint. Set `apiBaseUrl` for the gateway and `apiKeyEnvar` to select its credential.

```yaml
providers:
  - id: openai:chat:your-model
    config:
      apiBaseUrl: https://gateway.example.com/v1
      apiKeyEnvar: GATEWAY_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
```

Use only approved API endpoints and credentials dedicated to the selected destination. Review the request recipient, headers, logging, billing, and data retention before a live run.

Use these values with the Chat Completions configuration above. Choose a key for the service receiving the prompt.

| Model                                                                    | Provider ID                   | `apiBaseUrl`                   | `apiKeyEnvar`  |
| ------------------------------------------------------------------------ | ----------------------------- | ------------------------------ | -------------- |
| [Z.AI GLM](https://docs.z.ai/api-reference/llm/chat-completion)          | `openai:chat:glm-5.4`         | `https://api.z.ai/api/paas/v4` | `ZAI_API_KEY`  |
| [StepFun Step](https://platform.stepfun.ai/docs/en/guides/models/step-5) | `openai:chat:step-5`          | `https://api.stepfun.ai/v1`    | `STEP_API_KEY` |
| [SubQ Savant](https://docs.subq.ai/endpoints/chat-completions-api/)      | `openai:chat:subq-savant-1.4` | `https://api.subq.ai/v1`       | `SUBQ_API_KEY` |

For [Recursive Flint](https://huggingface.co/RecursiveSI/flint-v1.1#getting-started) served locally by SGLang as `flint`, use `openai:chat:flint` with `apiBaseUrl: http://127.0.0.1:30000/v1`. If the server requires no key, replace `apiKeyEnvar` with `apiKeyRequired: false` and `useDefaultApiKey: false` to keep your OpenAI key off the request.

For a gateway's `/completions` endpoint, use `openai:completion:<model>` with the same `apiBaseUrl`. Set `config.passthrough.logprobs: 0` to return sampled-token log probabilities for the [`perplexity` and `perplexity-score` assertions](/docs/configuration/expected-outputs/deterministic/#perplexity).

The gateway settings under `providers` do not configure the grader for model-graded assertions such as `llm-rubric`. [Set the grader](/docs/configuration/expected-outputs/model-graded/#overriding-the-llm-grader) in `defaultTest.options.provider` to use a model your gateway supports:

```yaml
defaultTest:
  options:
    provider:
      id: openai:chat:your-model
      config:
        apiBaseUrl: https://gateway.example.com/v1
        apiKeyEnvar: GATEWAY_API_KEY
        headers:
          OpenAI-Organization: ''
```

| Option             | Use                                                                                                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiKeyEnvar`      | Read a key from the named environment variable. A missing variable does not fall back to `OPENAI_API_KEY`.                                                                          |
| `apiKey`           | Set a key directly; takes precedence over environment variables. Prefer a secret-backed value.                                                                                      |
| `apiKeyRequired`   | Set to `false` only for endpoints that do not require an API key.                                                                                                                   |
| `useDefaultApiKey` | Set to `false` to disable fallback to `OPENAI_API_KEY`. Explicit `apiKey` and `apiKeyEnvar` still work. Pair with `apiKeyRequired: false` for an unauthenticated compatible server. |
| `headers`          | Add request headers, such as `OpenAI-Project`.                                                                                                                                      |
| `organization`     | Set the OpenAI organization ID.                                                                                                                                                     |

The FedRAMP host (`gov.api.openai.com`) and OpenAI regional hosts (`us`, `eu`, `au`, `ca`, `jp`, `in`, `sg`, `kr`, `gb`, and `ae` under `*.api.openai.com`) receive the same lifecycle, endpoint compatibility, and service-tier handling as `api.openai.com`.

Provider `env` overrides take precedence over the corresponding process environment variables. For [Azure OpenAI](/docs/providers/azure/), use the Azure provider and its deployment-specific configuration.

For a runnable starting point, see the [`openai-compatible-gateway`](https://github.com/promptfoo/promptfoo/tree/main/examples/openai-compatible-gateway) example. [vLLM](/docs/providers/vllm/), [Llamafile](/docs/providers/llamafile/), and [LiteLLM](/docs/providers/litellm/) document setups for those servers.

For [Tinker Serving](https://tinker-docs.thinkingmachines.ai/tinker/serving/quickstart/), set `apiBaseUrl: https://serving.thinkingmachines.dev/prod/oai/api/v1` and `apiKeyEnvar: TINKER_API_KEY`. Copy the entire [serving ID](https://tinker-docs.thinkingmachines.ai/tinker/models/models_and_pricing/#serving-beta) after `openai:chat:`, including any colons. For example, Inkling 2 Small uses `openai:chat:thinkingmachines/Inkling-2-Small:peft:262144:serving`.

<details>
<summary>Base URL precedence and attribution headers</summary>

Promptfoo checks `config.apiHost`, then `config.apiBaseUrl`, then the endpoint environment variables listed [below](#supported-environment-variables). `apiHost` constructs `https://<host>/v1`; use `apiBaseUrl` when you need a protocol, port, or custom path.

Built-in OpenAI API requests include `X-OpenAI-Originator: promptfoo`. Override that value with `config.headers` if your integration needs a different originator. Custom headers also override the configured organization header.

</details>

### OpenAI-compatible endpoints

For OpenAI-compatible services, keep the `openai:chat` provider and set `apiBaseUrl` and `apiKeyEnvar`. For example, [Modelsell](https://modelsell.com/) can be configured without a dedicated provider:

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: "openai:chat:{{ env.MODELSELL_MODEL | default('missing-modelsell-model', true) }}"
    config:
      apiBaseUrl: https://modelsell.com/v1
      apiKeyEnvar: MODELSELL_API_KEY
      headers:
        OpenAI-Organization: ''
```

Create a [Modelsell API key](https://modelsell.com/console/token), then set `MODELSELL_MODEL` to an exact model ID returned by the authenticated [`GET /v1/models`](https://modelsell.com/docs/api-reference/%E8%B4%A6%E6%88%B7%E7%AE%A1%E7%90%86/listModels) endpoint. The available catalog can vary by account, so avoid hard-coding a model ID in shared configs.

:::warning

If `MODELSELL_API_KEY` is missing or empty, the provider stops with a missing-key error. The empty `OpenAI-Organization` header suppresses any inherited organization identifier.

:::

### Cost estimates

Promptfoo estimates costs from reported usage, model, service tier, and region. Missing usage or pricing can leave an estimate incomplete. Check [OpenAI pricing](https://developers.openai.com/api/docs/pricing) for current rates and [your usage dashboard](https://platform.openai.com/usage) for billed usage.

For Chat Completions and Responses, set `inputCost` and `outputCost` in dollars per token to override the estimate. For audio, use `audioInputCost` and `audioOutputCost`. The older `cost` and `audioCost` options are shared input and output fallbacks.

### Generating multiple responses

To request multiple choices in one call, replace `MODEL_ID` with a Chat Completions model that supports `n`.

```yaml
providers:
  - id: openai:chat:MODEL_ID
    config:
      passthrough:
        n: 3
```

Promptfoo's primary `output` contains the first choice. The provider response's `metadata.choices` contains all choices. The Responses API does not use `n`.

### Reducing embedding dimensions

Set `dimensions` through `passthrough` for a `text-embedding-3` model:

```yaml
providers:
  - id: openai:embedding:text-embedding-3-large
    config:
      passthrough:
        dimensions: 1024
```

You can also set `encoding_format: base64` under `passthrough`. Promptfoo decodes base64 responses into numeric vectors for similarity assertions; numeric responses remain supported.

When grading generated text with embeddings, configure the embedding provider on the [similarity assertion](/docs/configuration/expected-outputs/similar/). See the [Embeddings API reference](https://developers.openai.com/api/reference/resources/embeddings/methods/create) for model limits.

## Responses API

{/* Preserve existing links to consolidated sections. */}
<Link id="supported-responses-models" />
<Link id="using-the-responses-api" />
<Link id="advanced-configuration" />
<Link id="best-practices-2" />
<Link id="complete-example-1" />

Responses supports text, image and file inputs, built-in tools, and response state.

```yaml
providers:
  - id: openai:gpt-6-luna
    config:
      instructions: Answer support questions using the supplied policy.
      reasoning:
        effort: low
      max_output_tokens: 2048
      store: false
```

`store: false` controls storage at OpenAI. It does not disable Promptfoo's local response cache. Use `--no-cache` when you need fresh API requests. OpenAI's [data controls](https://developers.openai.com/api/docs/guides/your-data) describe retention and account-level restrictions.

### Daybreak access programs

Use credentials from a project with access to the selected model and program. Daybreak Red includes [GPT-6 Cyber](https://developers.openai.com/api/docs/models/gpt-6-cyber). [GPT-6.2 Cyber](https://developers.openai.com/api/docs/models/gpt-6.2-cyber) requires separate approval. Both use Responses and default to `daybreak_red` if you omit `config.access_programs.cyber`.

```yaml
providers:
  - id: openai:gpt-6.2-cyber
    config:
      access_programs:
        cyber: daybreak_red
  - id: openai:gpt-6.3-astra
    config:
      access_programs:
        cyber: daybreak_blue
```

For reduced refusals on general-purpose models, explicitly request `daybreak_blue`. OpenAI lists Red approval as a requirement for `gpt-6.3-astra` and `gpt-6.1-sol`. Either Blue or Red approval is sufficient for `gpt-6-sol`. Use `standard` to request standard safeguards on general-purpose models. See [OpenAI's Daybreak guide](https://developers.openai.com/api/docs/guides/daybreak) for eligibility and project setup. For AWS deployments, see [Daybreak Red on Bedrock](./aws-bedrock.md#daybreak-red-on-commercial-aws).

The selected program is available in the provider response's `raw.access_programs.cyber` when OpenAI returns it. Existing `config.passthrough.access_programs` settings continue to work and override the named option.

### Response state and streaming {#responses-specific-configuration-options}

<details>
<summary>State, tools, storage, and streaming</summary>

| Option                 | Behavior                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------- |
| `instructions`         | Set system instructions for this request.                                                                     |
| `previous_response_id` | Continue a stored response by ID. Accepts a literal ID or a test variable.                                    |
| `store`                | Control storage for later retrieval. See [storage defaults](#migrating-older-configurations).                 |
| `include`              | Request extra fields in the raw response, such as `web_search_call.results` or `reasoning.encrypted_content`. |
| `max_tool_calls`       | Limit built-in tool calls in one response.                                                                    |
| `parallel_tool_calls`  | Allow parallel tool calls where supported.                                                                    |
| `metadata`             | Attach string key/value metadata.                                                                             |
| `truncation`           | Use `disabled` to fail on excess context, or `auto` to let OpenAI truncate it.                                |
| `background`           | Create a background response. Promptfoo polls its ID until it finishes or times out.                          |
| `stream`               | Request streaming; Promptfoo collects the stream into the eval result.                                        |

The provider response's `raw` field contains the Responses object, including `id` and `output` items. Its `metadata` includes extracted annotations and HTTP metadata. Use these fields when you need to inspect tool results or continue a conversation.

For incomplete Responses output, `metadata.responseStatus` and `metadata.incompleteReason` expose the API status and reason. `max_output_tokens` maps to `finishReason: 'length'`, which you can check with a `finish-reason` assertion. Partial text remains available in `output`; Promptfoo does not automatically retry or continue it.

A failed foreground generation returned with HTTP 200 retains reported token usage and any available cost estimate. Without reported usage, both remain unknown.

</details>

<a id="discounted-background-completion-windows"></a>

Set `background_options.completion_window` to use [OpenAI background mode](https://developers.openai.com/api/docs/guides/background#use-discounted-completion-windows).

In a two-test eval with one prompt and one provider, set `previous_response_id: '{{prior}}'` in the provider config to carry conversation history forward. On the first test, set `options.transform: context.metadata.responseId` and `options.storeOutputAs: prior`. This makes the response ID the first test's output and the second test's `prior` variable. [Storing outputs between tests](/docs/configuration/chat#using-storeoutputas)

### Prompt caching {#prompt-caching-and-included-tool-results}

OpenAI prompt caching reuses a shared input prefix while still generating a new response. Promptfoo's local cache reuses the response itself. `--no-cache` bypasses Promptfoo's cache; it does not disable OpenAI prompt caching.

For GPT-5.6 and GPT-6, configure `prompt_cache_options`:

```yaml
providers:
  - id: openai:gpt-6-luna
    config:
      prompt_cache_key: support-policy
      prompt_cache_options:
        mode: implicit
        ttl: 30m
```

Responses also supports `ttl: 12h` for the request or an individual breakpoint. Chat Completions supports `30m`.

`implicit` lets OpenAI place cache breakpoints. With `explicit`, add `prompt_cache_breakpoint: { mode: explicit }` to eligible structured content blocks; without a breakpoint, explicit mode performs no cache reads or writes. See [OpenAI's prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching) for eligible inputs and billing.

<details>
<summary>Earlier models and background requests</summary>

Earlier models use `prompt_cache_retention` where supported. GPT-5.5 Responses requires extended retention; `in_memory` is invalid for that model. GPT-5.6 and later deprecate this field in favor of `prompt_cache_options.ttl`.

Authenticated background jobs are persisted for resumption only when a non-secret project or tenant header, such as `OpenAI-Project` or `X-Tenant-Id`, isolates the request. `OpenAI-Organization` alone does not isolate projects. A persisted job may be shared by eval processes, so stopping one subscriber does not cancel it for the others. Use `--no-cache` for a run whose upstream background job should be cancelled when the eval stops.

</details>

## Structured output {#using-response_format}

{/* Preserve existing links to consolidated sections. */}
<Link id="prompt-config-example" />
<Link id="provider-config-example" />
<Link id="per-test-structured-output" />

<Link id="response-format" />

Use a JSON schema when assertions need specific fields. Promptfoo accepts `response_format` in both Chat Completions and Responses configurations and translates it to the selected API's format.

```yaml title="promptfooconfig.yaml"
prompts:
  - 'Classify this support ticket: {{ticket}}'

providers:
  - id: openai:gpt-6-luna
    config:
      reasoning:
        effort: low
      max_output_tokens: 2048
      response_format:
        type: json_schema
        json_schema:
          name: ticket_category
          strict: true
          schema:
            type: object
            properties:
              category:
                type: string
                enum: [billing, technical]
            required: [category]
            additionalProperties: false

tests:
  - vars:
      ticket: I was charged twice for my subscription.
    assert:
      - type: javascript
        value: output.category === 'billing'
```

Both Chat Completions and Responses parse valid JSON schema output into an object, so the assertion can read `output.category` directly. Refusals, incomplete responses, or invalid JSON may still produce a different output; check errors and failed assertions. For JSON mode without a schema, use `type: json_object` and explicitly ask for JSON in the prompt.

### External file references

For either endpoint, `response_format` can reference a JSON or YAML file containing the entire format configuration:

```yaml
config:
  response_format: file://./response-format.json
```

Use the nested `json_schema` shape above for Chat Completions or a shared configuration. For [shorthand IDs moving from Chat](#migrating-older-configurations), nested schemas use the supplied `strict` setting, which defaults to `false`. Responses also accepts the flattened shape below and sends it with `strict: true`.

```json title="response-format.json"
{
  "type": "json_schema",
  "name": "ticket_category",
  "schema": {
    "type": "object",
    "properties": {
      "category": { "type": "string", "enum": ["billing", "technical"] }
    },
    "required": ["category"],
    "additionalProperties": false
  }
}
```

The schema itself can be a nested `file://` reference. File paths support Nunjucks variables, such as `file://./schemas/{{ schema_name }}.json`. Files and templates are resolved for each request after prompt settings override provider settings, using that test's variables. The loaded format also controls how the response is parsed.

<details>
<summary>Prompt-level and per-test formats</summary>

A prompt's `config.response_format` overrides the provider setting. For a different schema per test, set `tests[].options.response_format`. See the [per-test schema example](https://github.com/promptfoo/promptfoo/blob/main/examples/openai-structured-output/per-test-schema.yaml).

For complete configurations, see the [structured output example](https://github.com/promptfoo/promptfoo/tree/main/examples/openai-structured-output) and [Responses external format example](https://github.com/promptfoo/promptfoo/tree/main/examples/openai-responses).

</details>

## Tool calling

<Link id="function-calling" />

Use tools to test which function the model selects and which arguments it produces. A tool definition alone does not execute your application code.

### Using tools

Chat Completions nests each function definition under `function`. This eval forces an order lookup and validates both the schema and the requested order ID:

```yaml title="promptfooconfig.yaml"
prompts:
  - 'Look up order {{order_id}}.'

providers:
  - id: openai:chat:gpt-6-luna
    # highlight-start
    config:
      reasoning_effort: none
      tools:
        - type: function
          function:
            name: get_order_status
            description: Get the status of an order by ID.
            strict: true
            parameters:
              type: object
              properties:
                order_id:
                  type: string
              required: [order_id]
              additionalProperties: false
      tool_choice:
        type: function
        function:
          name: get_order_status
    # highlight-end

tests:
  - vars:
      order_id: ORD-123
    assert:
      - type: is-valid-openai-tools-call
      - type: javascript
        value: |-
          const calls = Array.isArray(output) ? output : output.tool_calls;
          return calls.length === 1 &&
            calls[0].function.name === 'get_order_status' &&
            JSON.parse(calls[0].function.arguments).order_id === context.vars.order_id;
```

The [`is-valid-openai-tools-call` assertion](/docs/configuration/expected-outputs/deterministic/#is-valid-openai-tools-call) checks Chat-style tool calls against the configured schema. The JavaScript assertion checks the intended behavior.

<details>
<summary>Responses tool definitions and results</summary>

Responses uses top-level function fields:

```yaml
config:
  tools:
    - type: function
      name: get_order_status
      description: Get the status of an order by ID.
      strict: true
      parameters:
        type: object
        properties:
          order_id:
            type: string
        required: [order_id]
        additionalProperties: false
  tool_choice:
    type: function
    name: get_order_status
```

Promptfoo also converts nested Chat-style definitions to the Responses shape. Responses function-call results are available in `raw.output` as items with `type: function_call`, `name`, `arguments`, and `call_id`. Inspect those items when asserting on native Responses tool calls; they are not Chat-style `output[0].function` objects.

</details>

### Loading tools from a file {#loading-toolsfunctions-from-a-file}

Set `config.tools` to a file reference. Static files contain an array of tool definitions:

```yaml
config:
  tools: file://./tools.yaml
```

For dynamic definitions, export a function that returns the array and include its name: `file://./tools.ts:getTools`, `file://./tools.js:getTools`, or `file://./tools.py:get_tools`. Both synchronous and asynchronous functions are supported.

Inline tool definitions and file-reference paths can use test variables. Promptfoo does not render placeholders inside the loaded file or returned tool definitions; supply those values in the file or function itself.

### Run tool callbacks {#automatically-handling-function-tool-calls}

For Chat Completions and Responses, `functionToolCallbacks` maps tool names to local functions. A callback receives the arguments as a JSON string and should return a string or `Promise<string>`.

Chat Completions skips function callbacks and MCP tools when `finish_reason` is `length`, preserving partial output, token usage, and any estimated cost.

Responses tool calls are returned as data without callbacks when the call, or its enclosing message or response when the call has no status, is `in_progress` or `incomplete`. Completed calls and legacy calls without any status keep their normal callback behavior. Partial text and completion metadata remain available for inspection.

These providers return callback results as eval output; they do not run a general model-to-tool loop that sends every result back to the model. To evaluate a complete agent loop, use the [Agents SDK provider](/docs/providers/openai-agents) or a [custom provider](/docs/providers/custom-api/).

<details>
<summary>Use a local callback in a YAML configuration</summary>

Add a callback to a provider that defines `get_order_status`:

```yaml
config:
  functionToolCallbacks:
    get_order_status: file://./callbacks.mjs:getOrderStatus
```

For a deterministic test, this callback returns a fixed fixture:

```js title="callbacks.mjs"
export function getOrderStatus(args) {
  const { order_id } = JSON.parse(args);
  return JSON.stringify({ order_id, status: 'shipped' });
}
```

Keep callback files inside the configuration's base directory. Promptfoo rejects callback paths that escape it. Only run configurations and callbacks you trust. Cached model responses, retries, or reruns can invoke a callback again; the callback is not sandboxed or made idempotent by Promptfoo. Validate arguments and enforce authorization before side effects.

</details>

## Web search {#web-search-support}

{/* Preserve existing links to consolidated sections. */}
<Link id="enabling-web-search" />
<Link id="using-web-search-assertions" />
<Link id="cost-considerations" />
<Link id="best-practices-1" />

Add OpenAI's `web_search` tool to a Responses provider:

```yaml
providers:
  - id: openai:gpt-6-luna
    config:
      tools:
        - type: web_search
          search_context_size: low
          filters:
            allowed_domains: [developers.openai.com]
      include:
        - web_search_call.results
```

This example limits searches to OpenAI's developer documentation. Tool options are forwarded to OpenAI, including `search_context_size`, `filters`, `user_location`, `external_web_access`, and `return_token_budget`. See the [web search guide](https://developers.openai.com/api/docs/guides/tools-web-search) for supported values and model restrictions.

<details>
<summary>Location, live access, and search budgets</summary>

For location-sensitive searches, add an approximate location to the tool:

```yaml
tools:
  - type: web_search
    search_context_size: medium
    user_location:
      type: approximate
      country: US
      city: San Francisco
      region: California
      timezone: America/Los_Angeles
    external_web_access: true
```

`search_context_size` accepts `low`, `medium`, or `high`. Set `external_web_access: false` to use cached or indexed results without fetching live pages. For longer research with GPT-5+ reasoning models, `return_token_budget: unlimited` removes the standard search-result token cap; `default` keeps it. Removing the cap can increase latency and cost. The budget option applies to `web_search`, not `web_search_preview`.

</details>

Inspect citations in the provider response's `metadata.annotations` and search items in `raw.output`. Use `--no-cache` for fresh searches. Web search can incur tool charges in addition to token usage; see [OpenAI pricing](https://developers.openai.com/api/docs/pricing).

The [`search-rubric` assertion](/docs/configuration/expected-outputs/model-graded/search-rubric) uses a search-enabled grading model to verify an output against current information. Configuring the target's search tools and configuring a search-based grader are separate choices.

### MCP tools {#mcp-model-context-protocol-support}

Choose the integration based on what you want to test:

| Task                                                                   | Configuration                                                              |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Let OpenAI call a remote MCP server                                    | Responses with `config.tools` containing `type: mcp`, as below             |
| Connect Promptfoo to a local or remote MCP server for model tool calls | Explicit `openai:chat:<model>` with [`config.mcp`](/docs/integrations/mcp) |
| Evaluate an MCP server's tools directly                                | The [MCP provider](/docs/providers/mcp), without an OpenAI model           |

With `config.mcp`, Promptfoo connects to the server and executes the model's tool calls. This works with servers on your machine or private network. With a Responses `type: mcp` tool, OpenAI connects to the server, so it must be reachable from OpenAI.

<details>
<summary>Connect Promptfoo to an MCP server</summary>

Use an explicit Chat provider, even for models whose bare IDs default to Responses:

```yaml
providers:
  - id: openai:chat:gpt-6-luna
    config:
      reasoning_effort: none
      mcp:
        enabled: true
        server:
          url: http://localhost:8000/mcp
```

Start your MCP server at the configured URL before running the eval. To launch a local server process instead, use `server.command` and `server.args`. See the [MCP integration guide](/docs/integrations/mcp) for authentication and multiple servers.

The Chat provider returns executed tool results as eval output. For a full agent loop that sends results back to the model, use the [Agents SDK provider](/docs/providers/openai-agents) or a [custom provider](/docs/providers/custom-api/).

</details>

<Link id="basic-mcp-configuration" />
<Link id="mcp-tool-configuration-options" />
<Link id="authentication-with-mcp-servers" />
<Link id="filtering-mcp-tools" />
<Link id="approval-settings" />
<Link id="complete-mcp-example" />

For a remote MCP server, add a tool with `type: mcp`. OpenAI connects to that server. This example limits access to one public documentation tool and skips approval only for that tool:

```yaml
providers:
  - id: openai:gpt-6-luna
    config:
      tools:
        - type: mcp
          server_label: deepwiki
          server_url: https://mcp.deepwiki.com/mcp
          allowed_tools: [ask_wiki_question]
          require_approval:
            never:
              tool_names: [ask_wiki_question]
```

If you add authentication, OpenAI receives the configured tool credentials and connects to the MCP server. An environment template in `authorization` or `headers` may be resolved into the stored eval configuration; do not assume it stays secret merely because the source YAML uses a template. Authenticated runs should avoid local result writes, Cloud sharing, caches, and exports (`--no-write --no-share --no-cache`, without `-o`). Successful `raw.output` can intentionally retain tool arguments, results, and approval requests. OpenAI, the MCP server, and local storage each have separate retention policies. Approval requests appear in the output; this provider does not interactively approve them. Configure approvals deliberately for automated evals. See [OpenAI's MCP guide](https://developers.openai.com/api/docs/guides/tools-connectors-mcp#approvals) and the [Promptfoo MCP example](https://github.com/promptfoo/promptfoo/tree/main/examples/openai-mcp).

## Images

### Sending images in prompts

<Link id="sending-images-in-prompts-1" />

For Responses, use `input_text` and `input_image` blocks. Save this as `image-prompt.json`, reference it with `prompts: [file://image-prompt.json]`, and supply `question` and `image_url` test variables:

```json title="image-prompt.json"
[
  {
    "role": "user",
    "content": [
      { "type": "input_text", "text": "{{question}}" },
      { "type": "input_image", "image_url": "{{image_url}}" }
    ]
  }
]
```

Use a publicly accessible image URL or a base64 data URL. For file inputs, Responses accepts `input_file` blocks with a file ID or supported file data; see the [OpenAI file input guide](https://developers.openai.com/api/docs/guides/file-inputs).

<details>
<summary>Chat Completions image format</summary>

Chat Completions uses `text` and `image_url`, with the URL nested inside an object:

```json title="chat-image-prompt.json"
[
  {
    "role": "user",
    "content": [
      { "type": "text", "text": "{{question}}" },
      { "type": "image_url", "image_url": { "url": "{{image_url}}" } }
    ]
  }
]
```

See the [OpenAI vision example](https://github.com/promptfoo/promptfoo/tree/main/examples/openai-vision).

</details>

### Generating images

<Link id="gpt-image-2" />
<Link id="gpt-image-15" />
<Link id="gpt-image-1" />
<Link id="gpt-image-1-mini" />
<Link id="example" />

Use `openai:image` to generate an image with Promptfoo's default OpenAI image model. To select a model explicitly, use `openai:image:<model>`.

```yaml title="promptfooconfig.yaml"
prompts:
  - 'A product photo of a blue ceramic mug on a white background.'
providers:
  - id: openai:image
    config:
      quality: low
```

Set `size` to control the dimensions and `output_format` to choose the file type. For a transparent background, choose a model that supports transparency and use `background: transparent` with PNG or WebP. Supported sizes, formats, quality levels, and pricing depend on the model. [OpenAI image guide](https://developers.openai.com/api/docs/guides/image-generation) · [OpenAI pricing](https://developers.openai.com/api/docs/pricing)

**GIF and SVG generation.** Select `openai:image:gpt-image-2.6-flare` or `openai:image:gpt-image-2.6-sunburst`. Both accept `complexity` (`low`, `medium`, or `high`) to control planning separately from rendering `quality`.

- For a looping animation, describe the motion in the prompt and set `output_format: gif`. Use `frame_count` for the number of frames and `frame_duration_ms` for the time per frame.
- For an editable vector image, set `output_format: svg` and generate one image (`n: 1`). SVG supports `background: transparent`. Promptfoo leaves its cost unset because the response omits the separate SVG authoring charge.

**Editing an image.** With either of those models, use `operation: edit` and supply the source in `images`. Each reference accepts a `file_id` or an `image_url` (HTTPS or a base64 data URL). For a markup-guided edit, add a transparent PNG overlay with the same dimensions as the first image. Replace the file IDs below with your uploaded source and overlay.

```yaml
prompts:
  - 'Recolor the circled vase blue and remove the circle.'
providers:
  - id: openai:image:gpt-image-2.6-sunburst
    config:
      operation: edit
      images:
        - file_id: file-source
      markup:
        file_id: file-overlay
```

For a masked edit, use `mask` in place of `markup`. Edits return PNG, JPEG, or WebP. To compare generation prompts side by side, run the [OpenAI images example](https://github.com/promptfoo/promptfoo/tree/main/examples/openai-images).

## Audio {#audio-capabilities}

{/* Preserve existing links to consolidated sections. */}
<Link id="audio-configuration-options" />

Choose the route for your task: `openai:chat:gpt-audio-1.5` for audio input or output in a chat request, [text to speech](#text-to-speech) for reading supplied text aloud, or [Realtime](#realtime-api-models) for conversational sessions. The Responses provider does not support this audio-chat format.

### Using audio inputs

With `openai:gpt-6.3-astra`, add `{ "type": "input_audio", "file_id": "file-abc123" }` to the user message’s `content` array. The Responses API also accepts an `audio_url` containing a base64 data URL. See [OpenAI’s audio guide](https://developers.openai.com/api/docs/guides/audio-understanding).

Chat audio inputs use base64-encoded WAV or MP3 data:

```json title="audio-input.json"
[
  {
    "role": "user",
    "content": [
      { "type": "text", "text": "Summarize the customer's request." },
      {
        "type": "input_audio",
        "input_audio": { "data": "{{audio_file}}", "format": "mp3" }
      }
    ]
  }
]
```

Supply your own audio fixture; a `file://` test variable loads its base64 content:

```yaml
prompts:
  - file://audio-input.json

providers:
  - id: openai:chat:gpt-audio-1.5
    config:
      modalities: [text]

tests:
  - vars:
      audio_file: file://assets/customer-request.mp3
```

For spoken responses, use `modalities: [text, audio]` and configure `audio.voice` and `audio.format`:

```yaml
config:
  modalities: [text, audio]
  audio:
    voice: alloy
    format: wav
```

The web viewer displays audio outputs with a player and transcript. See the [audio example](https://github.com/promptfoo/promptfoo/tree/main/examples/openai-audio) and [OpenAI audio guide](https://developers.openai.com/api/docs/guides/audio) for supported voices and output formats.

### Text-to-speech

On OpenAI, `openai:tts` and `openai:speech` default to `gpt-realtime-2.1-mini`. Each prompt starts a separate WebSocket session that asks the model to read the text aloud. The model can depart from the script. Check the generated transcript in `output` and listen to the WAV recording in `audio`.

```yaml title="promptfooconfig.yaml"
prompts:
  - Your order has shipped and will arrive tomorrow.

providers:
  - id: openai:tts:gpt-realtime-2.1-mini
    config:
      voice: coral
      instructions: Speak warmly and clearly.
      response_format: wav
      speed: 1.0
```

Realtime speech accepts `wav` or `pcm` and wraps PCM in WAV for playback. Use `speed` between 0.25 and 1.5, and a [Realtime voice](https://developers.openai.com/api/docs/guides/realtime-conversations#voice-options) such as `coral`, `marin` or `cedar`. Use `instructions` for delivery and language. The speech provider accepts up to 4,096 characters. Realtime cost uses the reported token usage. For longer scripts, increase `websocketTimeout` in milliseconds (default 30000).

OpenAI [retires its Speech models on January 6, 2027](https://developers.openai.com/api/docs/guides/text-to-speech). Until then, request `openai:tts:gpt-4o-mini-tts` explicitly for the HTTP workflow. Compatible gateways retain this default and send requests to `/audio/speech`. Use `openai:realtime:<model>` for a gateway that supports WebSockets.

<details>
<summary>Speech formats, custom voices, and caching</summary>

`format` is an alias for `response_format`; the explicit `response_format` wins if both are set. The HTTP workflow accepts binary audio (`stream_format: audio`), additional formats (`mp3`, `opus`, `aac`, `flac`), speeds up to 4.0 and additional `passthrough` fields.

Custom voices use `voice: { id: voice_123 }` and require access to that voice in your OpenAI project. To cache a custom-voice response, set a non-secret project or tenant header such as `OpenAI-Project`. `OpenAI-Organization` alone does not isolate projects.

On `api.openai.com`, secret authentication headers are excluded from the cache key; non-secret project or tenant headers keep cached results separate. Rotating an authentication secret alone does not invalidate that cache. Authenticated custom endpoints bypass persistent caching, even with a tenant header. Caching also skips requests with detected secrets in the body, URL path, or non-authentication header values.

The binary GPT-4o mini TTS response does not provide token usage, so Promptfoo leaves its cost unset.

</details>

### Audio transcription

<Link id="transcription-configuration-options" />
<Link id="diarization-example" />

On OpenAI, `openai:transcription` defaults to `gpt-transcribe` for recorded audio. Compatible gateways retain the `gpt-4o-transcribe-diarize` default. The prompt is the path to an audio file. Rows loaded from remote test data, such as Hugging Face datasets or Google Sheets, cannot name an audio path. Supply expected languages and literal terms as arrays:

```yaml
providers:
  - id: openai:transcription:gpt-transcribe
    config:
      languages: [en, fr]
      keywords: [AC-42, premium plan]
      prompt: A customer support call.
```

`gpt-transcribe` uses `languages` instead of `language`; Promptfoo maps a lone legacy `language` value to a one-element `languages` array. Keywords must be non-empty, single-line strings without `<` or `>`. Detected languages appear in `metadata.languages`; cost uses the API's duration when available. See the [complete transcription example](https://github.com/promptfoo/promptfoo/tree/main/examples/openai-audio-transcription).

GPT Transcribe does not provide speaker labels or word timestamps. OpenAI is retiring `whisper-1` and the GPT-4o transcription family by February 26, 2027. Until then, choose `gpt-4o-transcribe-diarize` explicitly for speaker labels. With `whisper-1`, request `verbose_json` and `timestamp_granularities` to read timings from `metadata.words` or `metadata.segmentTimestamps`. `gpt-live-transcribe` uses a dedicated Realtime transcription session, which this file-upload provider does not implement. See the [OpenAI transcription guide](https://developers.openai.com/api/docs/guides/transcription) and [deprecation schedule](https://developers.openai.com/api/docs/deprecations#2026-08-26-transcription-models) for migration details.

## Realtime {#realtime-api-models}

{/* Preserve existing links to consolidated sections. */}
<Link id="supported-realtime-models" />
<Link id="using-realtime-api" />
<Link id="function-calling-with-realtime-api" />
<Link id="complete-example" />
<Link id="input-and-message-format" />
<Link id="multi-turn-conversations" />

Use `openai:realtime:gpt-realtime-2.1` for a conversational WebSocket session. Set `speed` from 0.25 to 1.5 to adjust audio playback. Choose a text-only output mode when your eval does not need generated audio:

```yaml title="promptfooconfig.yaml"
prompts:
  - Explain how to reset a password in one sentence.

providers:
  - id: openai:realtime:gpt-realtime-2.1
    config:
      modalities: [text]
      websocketTimeout: 60000
```

For audio output, set `modalities: [text, audio]` and a top-level `voice`, such as `marin`. Promptfoo sends the current Realtime API schema; if the requested modalities include audio, it selects audio output with a transcript.

The legacy `gpt-4o-mini-realtime-preview-2024-12-17` selector still routes to Realtime. Check [OpenAI's lifecycle notices](https://developers.openai.com/api/docs/deprecations) and its [model card](https://developers.openai.com/api/docs/models/gpt-4o-mini-realtime-preview) before using this preview model.

Standalone `gpt-live-transcribe`, `gpt-realtime-whisper`, and `gpt-realtime-translate` sessions use different endpoints and event flows that this conversational provider does not implement. `gpt-realtime-whisper` remains supported as input transcription within a conversational session.

The result includes audio for playback and a transcript for text assertions. To grade tone, pacing, or pronunciation, select an audio-capable Chat Completions grader:

```yaml
defaultTest:
  assert:
    - type: llm-rubric
      value: The speaker sounds calm and speaks at a steady pace.
      provider:
        id: openai:chat:gpt-audio-1.5
        config:
          modalities: [text]
```

Promptfoo sends the generated audio to this grader and requests a text grade. Text-only graders continue to evaluate the transcript. Audio must be inline base64 WAV or MP3, up to 20 MiB. Keep the Realtime provider's default `output_audio_format: pcm16`; Promptfoo converts it to WAV for both single requests and persistent conversations. G.711 output requires conversion before audio grading. See [audio grading](/docs/configuration/expected-outputs/model-graded/llm-rubric#audio-output) for limits and transformed outputs.

### Session settings {#realtime-specific-configuration-options}

<details>
<summary>Session, audio, and tool settings</summary>

| Option                                      | Behavior                                                                                       |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `instructions`                              | System instructions for the session                                                            |
| `voice`                                     | Audio output voice; defaults to `alloy`                                                        |
| `input_audio_format`, `output_audio_format` | `pcm16`, `g711_ulaw`, or `g711_alaw`                                                           |
| `input_audio_transcription`                 | Input transcription settings for a model supported by the Realtime API                         |
| `turn_detection`                            | `server_vad`, `semantic_vad`, or `null`                                                        |
| `reasoning`                                 | Model-specific reasoning settings                                                              |
| `max_response_output_tokens`                | Integer from 1 to 4,096, or `'inf'` for the model maximum; invalid values fall back to `'inf'` |
| `websocketTimeout`                          | Timeout in milliseconds; defaults to 30,000                                                    |
| `tools`, `tool_choice`                      | Native Realtime function tool definitions and selection                                        |
| `functionCallHandler`                       | JavaScript handler receiving a tool name and JSON argument string; returns a `Promise<string>` |
| `toolCallTimeout`                           | Per-tool timeout; falls back to `websocketTimeout`, then 30,000 milliseconds                   |
| `maxToolIterations`                         | Maximum tool follow-up rounds in one turn; defaults to 8, allowed range 1 to 64                |

Realtime function definitions have top-level `name`, `description`, and `parameters`. Promptfoo also accepts nested Chat-style definitions and converts them. A `functionCallHandler` can return results to the model; validate the tool name and arguments before any side effects. `maxToolIterations` limits follow-up rounds, not the number of parallel tool calls within a round.

Structured user messages use `input_text`, `input_audio`, or `input_image` blocks. Set `test.metadata.conversationId` to reuse a connection across turns in the same eval and prompt column. Different conversations can run in parallel. Changing the endpoint or connection headers starts a fresh session. Omit the ID or set `maintainContext: false` for independent requests. See the [Realtime example](https://github.com/promptfoo/promptfoo/tree/main/examples/openai-realtime).

After a tool call, assertions see the model's final answer. The provider response includes tool results in `metadata.functionCallResults` and token usage across all rounds. If a round omits usage, the provider reports only known tokens and leaves the cost unset.

Failed, incomplete, and cancelled Realtime responses return the server status or reason as an error. Promptfoo executes tool calls only on a completed turn.

Realtime accepts project custom voice IDs in `voice: { id: voice_123 }` and transcription hints under `input_audio_transcription` for models that support them.

This provider creates conversational sessions. Dedicated Realtime transcription and translation sessions require their own integrations.

</details>

### Custom endpoints and proxies (Realtime)

For a deliberate proxy, configure a destination-specific `apiKeyEnvar` and override any ambient organization header; never send an ambient OpenAI key to an unrelated host. Use secure `wss://` transport and independently verify the destination. Promptfoo converts `https://` to `wss://` and `http://` to `ws://`, then appends `/realtime`. For example, `https://gateway.example.com/v1` becomes `wss://gateway.example.com/v1/realtime`.

## Environment variables {#supported-environment-variables}

Prefer provider configuration when comparing different settings in the same eval.

<details>
<summary>Credentials, endpoints, and request defaults</summary>

| Variable                       | Behavior                                                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `OPENAI_API_KEY`               | Default API key                                                                                                                 |
| `OPENAI_ORGANIZATION`          | Organization ID                                                                                                                 |
| `OPENAI_API_HOST`              | Constructs `https://<host>/v1`; checked before base URL environment variables                                                   |
| `OPENAI_API_BASE_URL`          | Full base URL; preferred over `OPENAI_BASE_URL` at the same environment level                                                   |
| `OPENAI_BASE_URL`              | Alternate full base URL                                                                                                         |
| `OPENAI_TEMPERATURE`           | Temperature for supported non-reasoning requests; defaults to 0                                                                 |
| `OPENAI_MAX_TOKENS`            | Output limit for non-reasoning requests. Also a fallback for reasoning Responses requests except those migrated from Chat.      |
| `OPENAI_MAX_COMPLETION_TOKENS` | Output limit for reasoning Chat requests; preferred environment fallback for reasoning Responses requests. No built-in default. |
| `PROMPTFOO_EVAL_TIMEOUT_MS`    | Overall eval-call timeout, including Responses background polling                                                               |
| `REQUEST_TIMEOUT_MS`           | Standard request timeout, except requests with a longer model-specific timeout                                                  |
| `PROMPTFOO_REQUEST_BACKOFF_MS` | Retry backoff base in milliseconds; defaults to 5,000                                                                           |
| `PROMPTFOO_RETRY_5XX`          | Set to `true` to retry server errors                                                                                            |
| `PROMPTFOO_DELAY_MS`           | Delay between calls in milliseconds; defaults to 0                                                                              |

Reasoning Chat requests to OpenAI ignore `OPENAI_MAX_TOKENS`, because their limit also counts reasoning tokens; set `OPENAI_MAX_COMPLETION_TOKENS` for them. GPT-6 Chat requests still fall back to `OPENAI_MAX_TOKENS` when `reasoning_effort` is `none`, when they go through OpenRouter, and on Azure.

Within endpoint environment settings, `OPENAI_API_HOST` is checked first. Provider `env` base URL overrides are checked before process base URL values. Explicit provider connection settings take precedence over these environment variables.

</details>

## Troubleshooting

| Symptom                    | Check                                                                                                                                    |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication failure     | Confirm the selected key variable, project, and endpoint. With `apiKeyEnvar`, a missing named key does not fall back to the default key. |
| Model not found            | Confirm the model ID and your account's access; check the [model lifecycle](https://developers.openai.com/api/docs/deprecations).        |
| Unsupported parameter      | Match the option to the model and API. For reasoning models, check the output limit and reasoning setting first.                         |
| Empty or incomplete answer | Check the raw response and token usage. Reasoning may exhaust the output limit before producing a visible answer.                        |
| Unexpectedly reused output | Run with `--no-cache` to bypass Promptfoo's local response cache.                                                                        |

### Rate limits {#openai-rate-limits}

Promptfoo retries transient rate limits and adapts concurrency. For manual control, use `--max-concurrency 1`, add a delay such as `--delay 3000`, or adjust `PROMPTFOO_REQUEST_BACKOFF_MS`. Hard quota errors require resolving the account's quota or billing issue. See [rate limits](/docs/configuration/rate-limits).

### Server errors {#openai-flakiness}

Set `PROMPTFOO_RETRY_5XX=true` to retry HTTP server errors. Check the error and endpoint before increasing timeouts or retries.

### Timeouts {#timeout-configuration}

<Link id="gpt-5-pro-timeout-configuration" />

Background responses, deep research models, and GPT-5 Pro variants default to a 10-minute timeout. A specified completion window extends that timeout by the window's duration. Set `PROMPTFOO_EVAL_TIMEOUT_MS` to override the timeout and include submission time.

For regular requests, `REQUEST_TIMEOUT_MS` sets the timeout, which defaults to 5 minutes. See [background caching and cancellation](#prompt-caching-and-included-tool-results) before relying on an interrupted run to cancel upstream work.

## Migrating older configurations

{/* Preserve existing links to consolidated sections. */}
<Link id="video-generation-sora" />
<Link id="basic-usage" />
<Link id="configuration-options" />
<Link id="example-configuration" />
<Link id="image-to-video-generation" />
<Link id="video-remixing-legacy" />
<Link id="viewing-generated-videos" />
<Link id="pricing" />
<Link id="using-functions" />
<Link id="evaluating-assistants" />

<Link id="deep-research-models-responses-api-only" />
<Link id="gpt-51-codex-max" />

Use `openai:gpt-6-luna` for Responses or `openai:chat:gpt-6-luna` to select Chat Completions explicitly.

The default OpenAI grader uses Responses even if you pin the target to Chat Completions. If your key only permits Chat Completions, [set the grader separately](/docs/configuration/expected-outputs/model-graded/#overriding-the-llm-grader) with `--grader openai:chat:gpt-6-sol` or set `defaultTest.options.provider` to a Chat model your key supports.

For shorthand IDs moving from Chat to Responses, Promptfoo accepts plain text and JSON or YAML message arrays, including assistant `tool_calls` and `role: tool` replies. It translates `max_tokens` or `max_completion_tokens` to `max_output_tokens` and `reasoning_effort` to `reasoning.effort` on reasoning models. Use the [Responses parameters](#configuring-parameters) in new configurations.

On these IDs, settings such as local `mcp`, `functionToolCallbacks`, `functions`, `stop`, `seed`, or an output limit below 16 tokens select Chat Completions. Promptfoo also checks the prompt before sending the request and uses Chat for named messages, legacy `role: function` replies, or Chat-specific prompt settings. When Chat handles the request, Promptfoo translates `max_output_tokens` to the model's Chat limit and `reasoning.effort` to `reasoning_effort` on reasoning models. To verify the endpoint, check `openai.api.type` in the [trace](/docs/tracing/#example-trace-output).

On migrated shorthand IDs, assertions receive the assistant's answer and function calls in Chat format. Hosted tool activity is available in `raw.output`, alongside the full list of Responses items. Update transforms that read `raw.choices` to use `raw.output`. Use `openai:responses:<model>` for native [Responses tool output](#using-tools).

Migrated shorthand IDs, built-in OpenAI graders, and the suggestions provider default to `store: false` for stateless requests. With `previous_response_id`, `passthrough.conversation`, or `background: true`, storage follows OpenAI's default (`true`, subject to account data controls). The explicit Responses route and shorthand IDs that already used Responses, such as `openai:gpt-6-sol`, also use OpenAI's default. Set `config.store` explicitly to choose [storage behavior](#responses-specific-configuration-options).

To continue a stored response, set `previous_response_id` to its ID. To append turns to a conversation, set `passthrough.conversation` to the conversation ID. Each request to that conversation bypasses Promptfoo's local cache so OpenAI records the new turn. On native shorthand, combining either history setting with a Chat-only option such as `seed` produces an error before submission. [Conversation state](https://developers.openai.com/api/docs/guides/conversation-state)

Promptfoo rejects retired model IDs on OpenAI's API. See [OpenAI's deprecation schedule](https://developers.openai.com/api/docs/deprecations) for shutdown dates and recommended replacements.

On January 14, 2027, OpenAI retires `gpt-4o`, `gpt-4o-mini`, `gpt-4.1`, `gpt-4.1-mini` and their listed snapshots. Try `openai:gpt-6-luna`. On Chat Completions, set `reasoning_effort: none` for function tools. Recheck token budgets and grading thresholds. For `gpt-image-2`, scheduled to retire February 10, 2027, try `openai:image:gpt-image-2.6-flare`.

OpenAI retired the following text models and their dated snapshots on December 11, 2026.

- For `gpt-5` and `o3`, use `openai:gpt-6.2-sol`.
- For `gpt-5-mini`, use `openai:gpt-6.1-terra`. For `gpt-5-nano`, use `openai:gpt-6-luna`.
- For `gpt-5-pro` and `o3-pro`, use `openai:responses:gpt-6.2-sol` with `config.reasoning.mode` set to `pro`.

Check these additional settings when migrating older configurations.

| Existing configuration                                      | Migration                                                                                                                                                                                                                             |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openai:assistant:<id>`                                     | The native Assistants API shut down on August 26, 2026. Move instructions, tools, and state to Responses; assistant IDs are not response IDs. See the [migration guide](https://developers.openai.com/api/docs/assistants/migration). |
| `openai:completion:*`                                       | Native Babbage, Davinci, and GPT-3.5 Turbo Instruct models retired on September 28, 2026. Use Chat Completions or Responses with compatible prompts and options.                                                                      |
| `openai:video:*`                                            | The native Videos API and Sora 2 models retired on September 24, 2026. OpenAI lists no replacement API.                                                                                                                               |
| `dall-e-2`, `dall-e-3`, `gpt-image-1`                       | Choose a supported model with `openai:image:<model>`. When migrating from DALL·E, describe the style in the prompt and use `output_format` to choose the file type. See [generating images](#generating-images).                      |
| `gpt-image-1.5`, `gpt-image-1-mini`, `chatgpt-image-latest` | These models and the dated GPT Image 1.5 snapshot retired on December 1, 2026. Try `openai:image:gpt-image-2.6-flare` and check the supported sizes, quality levels, and background options.                                          |
| `tts-1`, `tts-1-hd`, `gpt-4o-mini-tts`                      | These speech models retire on January 6, 2027. Migrate new voice workflows to the Realtime endpoint using `gpt-realtime-2.1-mini`.                                                                                                    |
| Original `gpt-audio` and `gpt-realtime` families            | These native families retire on January 20, 2027. Use `gpt-audio-1.5` or `gpt-realtime-2.1` for new evals.                                                                                                                            |
| `functions` and `function_call`                             | Replace them with `tools` and `tool_choice`, using the selected endpoint's schema.                                                                                                                                                    |
| Retired deep-research, Codex, or chat snapshots             | For snapshots such as `gpt-4.5-preview-2025-02-27`, select an available model and re-run representative evals. Built-in research tools require the Responses endpoint.                                                                |

OpenAI-compatible services have their own lifecycle and API contracts. A provider implementation remaining in Promptfoo does not mean its model is still available from OpenAI.

## Agent providers {#agentic-providers}

{/* Preserve existing links to consolidated sections. */}
<Link id="agents-sdk" />
<Link id="codex-sdk" />
<Link id="codex-security-sdk" />
<Link id="codex-app-server" />

Choose a provider that matches the application you are testing:

| Application                                         | Provider guide                                                        |
| --------------------------------------------------- | --------------------------------------------------------------------- |
| Managed Codex sessions and hosted sandboxes         | [OpenAI Agents API](/docs/providers/openai-agents-api)                |
| TypeScript Agents SDK tools, handoffs, and sessions | [OpenAI Agents SDK](/docs/providers/openai-agents)                    |
| Python Agents SDK application                       | [Agents SDK Python guide](/docs/guides/evaluate-openai-agents-python) |
| Coding workflow with working-directory access       | [Codex SDK](/docs/providers/openai-codex-sdk)                         |
| Codex Security scan or finding validation           | [Codex Security SDK](/docs/providers/openai-codex-security)           |
| App-server events, approvals, and thread lifecycle  | [Codex app-server](/docs/providers/openai-codex-app-server)           |
