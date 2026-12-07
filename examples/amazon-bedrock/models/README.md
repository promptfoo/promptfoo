# amazon-bedrock/models (Amazon Bedrock Examples)

You can run this example with:

```bash
npx promptfoo@latest init --example amazon-bedrock/models
cd amazon-bedrock/models
```

> **Check availability before running:** Use the [model discovery and lifecycle guidance](https://www.promptfoo.dev/docs/providers/aws-bedrock/#discover-current-ids-and-lifecycle-state). Example IDs are pinned for reproducibility. Jamba 1.5 is Legacy; the original Nova Sonic configuration is retained as a retired-model reference.

> **Historical configurations:** Nova Premier (`amazon.nova-premier-v1:0`) and Nova Sonic (`amazon.nova-sonic-v1:0`) reached their [Bedrock end-of-life date on September 14, 2026](https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle.html). Do not run those configurations; select an Active model available in your region.

## Prerequisites

Bedrock receives the configured prompts and settings, and may route requests across regions when a selected profile permits it. Model-based grading, Knowledge Base retrieval, and MCP tools introduce additional recipients or calls. Local evaluation results and traces can retain prompts, responses, and tool results. Review each configuration before running; the combined example can make many paid requests.

1. Set up your AWS credentials:

   ```bash
   export AWS_ACCESS_KEY_ID="your_access_key"
   export AWS_SECRET_ACCESS_KEY="your_secret_key"
   ```

   See [authentication docs](https://www.promptfoo.dev/docs/providers/aws-bedrock/#authentication) for other auth methods, including SSO profiles.

2. Check the [AWS model catalog](https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html) for your target region, API, and account access requirements. Some providers require a use-case submission or Marketplace permissions. Listing a model does not establish permission to invoke it.
3. Install required dependencies:

   ```bash
   # For basic Bedrock models
   npm install @aws-sdk/client-bedrock-runtime

   # For Knowledge Base examples
   npm install @aws-sdk/client-bedrock-agent-runtime
   ```

## Available Examples

This directory contains several example configurations for different Bedrock models:

- [`promptfooconfig.claude.yaml`](promptfooconfig.claude.yaml) - Claude Opus, Sonnet, and Haiku, including adaptive thinking and inference profiles
- [`promptfooconfig.openai.yaml`](promptfooconfig.openai.yaml) - OpenAI GPT-OSS models (120B and 20B) with reasoning effort
- [`promptfooconfig.openai-responses.yaml`](promptfooconfig.openai-responses.yaml) - OpenAI GPT-OSS 120B through the Bedrock Responses API (AWS credentials or `AWS_BEARER_TOKEN_BEDROCK`)
- [`promptfooconfig.openai-frontier.yaml`](promptfooconfig.openai-frontier.yaml) - OpenAI GPT-6 Sol, GPT-5.6 Terra, and GPT-6 Luna with reasoning, explicit prompt caching, and streaming
- [`promptfooconfig.grok.yaml`](promptfooconfig.grok.yaml) - xAI Grok 4.3 on the Bedrock Mantle endpoint (AWS credentials or `AWS_BEARER_TOKEN_BEDROCK`)
- [`promptfooconfig.mantle.yaml`](promptfooconfig.mantle.yaml) - `bedrock:mantle:` Chat Completions with GLM 5 and DeepSeek V3.2 (AWS credentials or `AWS_BEARER_TOKEN_BEDROCK`)
- [`promptfooconfig.llama.yaml`](promptfooconfig.llama.yaml) - Llama 4 text models for accounts with access to the Legacy profiles
- [`promptfooconfig.converse-images.yaml`](promptfooconfig.converse-images.yaml) - Image evaluation with Qwen3 VL through Converse
- [`promptfooconfig.mistral.yaml`](promptfooconfig.mistral.yaml) - Mistral
- [`promptfooconfig.openai-compatible.yaml`](promptfooconfig.openai-compatible.yaml) - OpenAI-compatible families: Z.AI GLM, MiniMax, Moonshot Kimi, NVIDIA Nemotron, Google Gemma, Writer Palmyra
- [`promptfooconfig.nova.yaml`](promptfooconfig.nova.yaml) - Amazon's Nova models
- [`promptfooconfig.nova.tool.yaml`](promptfooconfig.nova.tool.yaml) - Nova with tool usage examples
- [`promptfooconfig.nova.multimodal.yaml`](promptfooconfig.nova.multimodal.yaml) - Nova with multimodal capabilities
- [`promptfooconfig.kb.yaml`](promptfooconfig.kb.yaml) - Knowledge Base RAG example with citations and contextTransform
- [`promptfooconfig.inference-profiles.yaml`](promptfooconfig.inference-profiles.yaml) - Comprehensive Application Inference Profiles example with multiple model types
- [`promptfooconfig.inference-profiles-simple.yaml`](promptfooconfig.inference-profiles-simple.yaml) - Simple inference profile setup for usage tracking and optional cross-region routing
- [`promptfooconfig.yaml`](promptfooconfig.yaml) - Combined evaluation across multiple providers
- [`promptfooconfig.nova-sonic.yaml`](promptfooconfig.nova-sonic.yaml) - Amazon Nova Sonic model for audio
- [`promptfooconfig.converse.yaml`](promptfooconfig.converse.yaml) - Converse API with extended thinking (ultrathink)
- [`promptfooconfig.converse-mcp.yaml`](promptfooconfig.converse-mcp.yaml) - Converse API with Model Context Protocol (MCP) tools

## Converse API Example

The Converse API example (`promptfooconfig.converse.yaml`) demonstrates the unified Bedrock Converse API with extended thinking (ultrathink) support.

### Key Features

- **Extended Thinking**: Claude Sonnet 5 uses adaptive thinking with `effort` to control reasoning depth
- **Unified Interface**: Single API format works across Claude, Nova, Llama, Mistral, and more
- **Show/Hide Thinking**: Control whether thinking content appears in output with `showThinking`

### Configuration

```yaml
providers:
  - id: bedrock:converse:us.anthropic.claude-sonnet-5
    label: Claude Sonnet 5 with Thinking
    config:
      region: us-west-2
      maxTokens: 20000
      thinking:
        type: adaptive
        display: summarized
      # Converse has no typed `effort` option; it is passed through as a raw field.
      additionalModelRequestFields:
        output_config:
          effort: high
      showThinking: true
```

Run the Converse API example with:

```bash
npx promptfoo@latest eval -c promptfooconfig.converse.yaml --no-share
```

## Converse MCP Example

The Converse MCP example (`promptfooconfig.converse-mcp.yaml`) demonstrates how to attach Model Context Protocol (MCP) servers to a Bedrock Converse provider. MCP tools are discovered from the configured server, converted to Bedrock Converse tool definitions, and executed when the model requests a tool call.

### Configuration

```yaml
providers:
  - id: bedrock:converse:us.anthropic.claude-sonnet-5
    label: Claude Sonnet 5 with MCP
    config:
      region: us-east-1
      maxTokens: 1024
      mcp:
        enabled: true
        servers:
          - name: deepwiki
            url: https://mcp.deepwiki.com/mcp
        tools:
          - ask_question
      toolChoice: auto
```

Run the Converse MCP example with:

```bash
npx promptfoo@latest eval -c promptfooconfig.converse-mcp.yaml --no-share
```

The shown DeepWiki server is an external recipient of executed MCP tool arguments. Replace it with an authorized server, and review its access and retention policy before sending repository names or other context. A local `command`/`args` server instead executes trusted local code.

> **Note:** When the model emits `tool_use`, the provider executes the requested
> MCP tool and returns the **raw tool result** as the eval output. There is no
> follow-up Converse turn that feeds the tool result back to the model for a
> synthesized answer, so the assertions in this example match substrings present
> in the MCP server's response. If you need a model-summarized answer, wrap the
> provider in an agent harness or run a second eval over the captured tool
> output.

## Knowledge Base Example

The Knowledge Base example (`promptfooconfig.kb.yaml`) demonstrates how to use AWS Bedrock Knowledge Base for Retrieval Augmented Generation (RAG).

### Knowledge Base Setup

For this example, you'll need to:

1. Create a Knowledge Base in AWS Bedrock
2. Configure it to crawl or ingest content (the example assumes promptfoo documentation content)
3. Use the Amazon Titan Embeddings model for vector embeddings
4. Update the config with your Knowledge Base ID:

```yaml
providers:
  - id: bedrock:kb:us.anthropic.claude-sonnet-5
    config:
      region: 'us-east-2' # Change to your region
      knowledgeBaseId: 'YOUR_KNOWLEDGE_BASE_ID' # Replace with your KB ID
```

When running the Knowledge Base example, you'll see:

- Responses from a Knowledge Base-enhanced model with citations
- Responses from a standard model for comparison
- Citations from source documents that show where information was retrieved from
- Example of `contextTransform` feature extracting context from citations for evaluation

The example includes questions about promptfoo configuration, providers, and evaluation techniques that work well with the embedded promptfoo documentation.

**Note**: You'll need to update the `knowledgeBaseId` with your actual Knowledge Base ID and ensure the Knowledge Base is configured to work with the selected Claude model.

For detailed Knowledge Base setup instructions, see the [AWS Bedrock Knowledge Base Documentation](https://docs.aws.amazon.com/bedrock/latest/userguide/knowledge-base.html).

## Application Inference Profiles Example

The Application Inference Profiles example (`promptfooconfig.inference-profiles.yaml`) illustrates profile identifiers and usage tracking. Cross-region routing depends on the backing profile, model, region, and AWS availability; an application profile does not automatically choose the cheapest model.

### Key Benefits of Inference Profiles

- **Usage tracking**: Attribute usage and cost to an application profile.
- **Profile identifier**: Reference a configured model or system profile through an ARN.
- **Cross-region routing**: Available only when the selected backing profile supports it; review AWS regional and data-transfer conditions.

### Configuration Requirements

For opaque inference-profile ARNs on the native InvokeModel route, specify `inferenceModelType`. The explicit `bedrock:converse:<profile-arn>` route does not require it:

```yaml
providers:
  - id: bedrock:converse:arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/my-profile
    config:
      region: 'us-east-1'
      maxTokens: 1024
```

These examples use Converse for opaque Claude profiles, so no `inferenceModelType` is required. Opaque profile ARNs also lack automatic cost estimates, so these examples do not use cost assertions.

### Supported Model Types

- `claude` - Anthropic Claude models
- `nova` - Amazon Nova models
- `llama` - Defaults to Llama 4
- `llama2`, `llama3`, `llama3.1`, `llama3.2`, `llama3.3`, `llama4` - Specific Llama versions
- `mistral` - Mistral models
- `cohere` - Cohere models
- `ai21` - AI21 models
- `titan` - Amazon Titan models
- `deepseek` - DeepSeek models (with thinking capability)
- `openai` - OpenAI GPT-OSS models
- `zai` - Z.AI GLM models
- `minimax` - MiniMax models
- `moonshot` - Moonshot Kimi models
- `nvidia` - NVIDIA Nemotron models
- `writer` - Writer Palmyra models
- `gemma` - Google Gemma models

### Running the Examples

We provide two inference profile examples:

1. **Comprehensive Example** (`promptfooconfig.inference-profiles.yaml`):

   ```bash
   npx promptfoo@latest eval -c promptfooconfig.inference-profiles.yaml --no-share
   ```

   This includes:
   - Multiple inference profiles for different model families
   - Comparison with a system inference profile
   - Use of inference profiles for grading assertions
   - Various model-specific configurations

2. **Simple Production Example** (`promptfooconfig.inference-profiles-simple.yaml`):
   ```bash
   npx promptfoo@latest eval -c promptfooconfig.inference-profiles-simple.yaml --no-share
   ```
   This demonstrates:
   - A realistic customer support use case
   - Profile configuration, without a measured availability or failover guarantee
   - Comparison between application and system inference profiles
   - Consistent grading using inference profiles

**Note**: Replace the example ARNs with your actual application inference profile ARNs. To create an inference profile, visit the AWS Bedrock console and navigate to the "Application inference profiles" section.

## OpenAI Models Example

The OpenAI example (`promptfooconfig.openai.yaml`) demonstrates OpenAI's GPT-OSS models available through AWS Bedrock:

- **openai.gpt-oss-120b-1:0** - 120 billion parameter model with strong reasoning capabilities
- **openai.gpt-oss-20b-1:0** - 20 billion parameter model, more cost-effective

### Key Features

- **Reasoning Effort**: Control reasoning depth with `low`, `medium`, or `high` settings
- **OpenAI API Format**: Uses familiar OpenAI parameters like `max_completion_tokens`
- **Available in us-west-2**: Ensure you have model access in the correct region

For the OpenAI-compatible Responses API variant, use
`promptfooconfig.openai-responses.yaml`. It targets the shorter mantle model id
`openai.gpt-oss-120b` through `bedrock:responses:`. Authenticate with either
`AWS_BEARER_TOKEN_BEDROCK` or standard AWS credentials (explicit keys, a named
profile, or the default credential chain). With AWS credentials, Promptfoo generates
short-lived bearer tokens for requests using the optional
`@aws/bedrock-token-generator` package. Explicit `config.accessKeyId` / `config.secretAccessKey`
or `config.profile` override environment bearer tokens. Unset `AWS_BEARER_TOKEN_BEDROCK`
when relying on environment AWS credentials or the default credential chain instead.

Run the OpenAI example with:

```bash
npx promptfoo@latest eval -c promptfooconfig.openai.yaml --no-share
```

Run the Responses API example with:

```bash
npx promptfoo@latest eval -c promptfooconfig.openai-responses.yaml --no-cache --no-share
```

## OpenAI Frontier Models Example

The frontier example (`promptfooconfig.openai-frontier.yaml`) demonstrates these OpenAI frontier models on Bedrock:

- **openai.gpt-6-sol** - Max reasoning in `us-east-1`
- **openai.gpt-5.6-terra** - Medium reasoning in `us-west-2`
- **openai.gpt-6-luna** - Low reasoning with streaming in `us-east-1`

### Key Features

- **Responses API**: Promptfoo routes these frontier model IDs through Bedrock's OpenAI-compatible Responses API (`https://bedrock-mantle.<region>.api.aws/openai/v1/responses`) and preserves the Bedrock model ID.
- **Authentication**: Use standard AWS credentials (explicit keys, a named profile, or the default credential chain) to generate short-lived bearer tokens with the optional `@aws/bedrock-token-generator` package. Alternatively, supply an Amazon Bedrock API key:

  ```bash
  export AWS_BEARER_TOKEN_BEDROCK="your_bedrock_api_key"
  ```

  Explicit AWS keys or `config.profile` override environment bearer tokens. Unset `AWS_BEARER_TOKEN_BEDROCK` when relying on environment AWS credentials or the default credential chain instead.

- **Prompt caching and streaming**: The example marks its stable system instructions with an explicit cache breakpoint, uses a stable `prompt_cache_key`, and enables streaming for Luna. Check the current model-specific AWS pricing for cache reads and writes.
- **Region-gated**: Request model access in a [supported region](https://developers.openai.com/api/docs/guides/amazon-bedrock#endpoint-differences) before running.

The providers use different reasoning efforts, output limits, and streaming settings. This configuration demonstrates controls rather than a controlled model-performance comparison; use matching settings for a comparison.

From this example directory, run:

```bash
npx promptfoo@latest eval -c promptfooconfig.openai-frontier.yaml --no-cache -o results.json --no-share
```

## New Converse API Features (SDK 3.943+)

The Converse API supports additional stop reason handling:

- `malformed_model_output`: Model produced invalid output
- `malformed_tool_use`: Model produced a malformed tool use request

These are returned as errors in the response with `metadata.isModelError: true`.

## Nova Sonic Configuration

Use `promptfooconfig.nova-2-5-sonic.yaml` for Nova 2.5 Sonic. Install FFmpeg and configure
AWS credentials in a supported region, then run:

```bash
npx promptfoo@latest eval -c promptfooconfig.nova-2-5-sonic.yaml --no-cache -o sonic-results.json
```

The prompt function converts the bundled WAV to mono PCM16 at 16 kHz before sending it.
Inspect the response text, user transcript, and returned WAV audio. This is a single-turn
speech smoke test; it does not execute model-requested tools. The older
`promptfooconfig.nova-sonic.yaml` is retained as a legacy reference for the retired model.

Sonic supports configurable timeouts:

```yaml
providers:
  - id: bedrock:nova-2-5-sonic
    config:
      region: us-east-1
      sessionTimeout: 300000 # 5 minutes (default)
      requestTimeout: 120000 # 2 minutes
```

Error responses include categorized error types in `metadata.errorType`:

- `connection`: Network/AWS connectivity issues
- `timeout`: Request or session timeout
- `api`: Authentication/authorization errors
- `parsing`: Response parsing failures
- `session`: Bidirectional stream session errors

The checked-in Nova Sonic v1 configuration is historical and must not be run after its September 14, 2026 end-of-life date. Consult AWS for a currently supported audio model and protocol before creating a new configuration.

## Text Embeddings

`promptfooconfig.embeddings.yaml` verifies Nova Multimodal Embeddings and TwelveLabs
Marengo 3 through text similarity assertions. It uses an echo target, so only embedding
requests are billed. Configure AWS credentials and model access in `us-east-1`, then run:

```bash
npx promptfoo@latest eval -c promptfooconfig.embeddings.yaml --no-cache -o embeddings-results.json
```

Both models grade the same pair of related phrases with a shared similarity threshold.
The Nova test requests a 256-dimensional vector. See the
[Bedrock embedding options](https://www.promptfoo.dev/docs/providers/aws-bedrock/#embeddings)
for the other dimensions, embedding purposes, and truncation settings.

## Getting Started

1. Run the evaluation:

   ```bash
   npx promptfoo@latest eval -c promptfooconfig.claude.yaml --no-share
   ```

2. View the results:

   ```bash
   npx promptfoo@latest view
   ```
