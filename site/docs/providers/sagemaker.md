---
sidebar_label: Amazon SageMaker AI
title: Amazon SageMaker AI Provider
description: Evaluate Amazon SageMaker AI endpoints with promptfoo, including JumpStart, Hugging Face, custom container, tuned model, and hosted inference deployments.
---

# Amazon SageMaker AI

Send prompts or embedding inputs to an endpoint deployed in your AWS account through the SageMaker Runtime API. The endpoint's container receives the request; AWS endpoint, instance, and inference charges are separate from Promptfoo's estimates. For AWS-managed foundation models without a custom endpoint, use [Bedrock](./aws-bedrock.md).

:::warning[Current transformation and retention limits]
Do not use the provider's prompt transform as a privacy or redaction boundary. An inline-string or file transform can fail and send the original prompt; unusable results also fall back to the original. Transformed requests can retain the original prompt or embedding text in response metadata, while successful text responses retain the full endpoint body in `raw`. Failed response-path extraction can return the whole body. Debug and error diagnostics may contain payload excerpts or upstream text.

The response cache does not identify the effective AWS principal, so identical requests can be reused across accounts or roles. Use `--no-cache --no-share` when changing AWS identities or handling sensitive input, and use `--no-write` and no export if local result persistence is also unwanted. These flags do not control AWS retention or billing.
:::

## Setup

1. Ensure you have deployed the desired models as SageMaker AI endpoints.

2. Install the `@aws-sdk/client-sagemaker-runtime` package:

   ```bash
   npm install promptfoo @aws-sdk/client-sagemaker-runtime
   ```

3. The AWS SDK will automatically pull credentials from the following locations:
   - IAM roles on EC2, Lambda, or SageMaker Studio
   - `~/.aws/credentials` or `~/.aws/config` files
   - `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` environment variables

   :::info

   See [setting node.js credentials (AWS)](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html) for more details.

   :::

4. Edit your configuration file to point to the SageMaker provider. Here's an example:

   ```yaml
   providers:
     - id: sagemaker:custom:my-sagemaker-endpoint
   ```

   The provider ID is `sagemaker:`, the model type, then the name of your SageMaker
   endpoint. Completion endpoints require a model type; see
   [Provider Syntax](#provider-syntax) for the available types.

5. Additional config parameters are passed like so:

   ```yaml
   providers:
     - id: sagemaker:my-sagemaker-endpoint
       config:
         region: 'us-west-2'
         modelType: 'jumpstart'
         maxTokens: 256
         temperature: 0.7
   ```

## Authentication

Prefer the AWS SDK v3 default credential chain, including environment credentials, workload roles, or a named profile selected through `AWS_PROFILE`. Set the region to the deployed endpoint's region. For an SSO profile selected through `config.profile`, install `@aws-sdk/credential-provider-sso`; this provider explicitly calls `fromSSO`, so do not assume that field loads every ordinary shared-credentials profile.

```yaml
providers:
  - id: sagemaker:custom:YOUR_ENDPOINT_NAME
    config:
      region: us-east-1
```

The provider also accepts literal `accessKeyId`, `secretAccessKey`, and `sessionToken` fields, but those values can enter persisted configuration. Avoid putting resolved credentials in YAML. See the [AWS SDK v3 credential guide](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html).

## Provider Syntax

The SageMaker provider supports several syntax patterns:

1. Model type specification (the usual form):

   ```yaml
   sagemaker:model-type:my-endpoint-name
   ```

   The model type selects a format handler that structures requests and parses responses for
   the model container deployed on your endpoint.

   :::tip
   For non-embedding models the model type is **required**, either as the middle segment of the
   provider ID or as `config.modelType`. `sagemaker:my-endpoint-name` on its own fails with
   `Model type must be set either in config.modelType or as part of the Provider ID`.
   :::

2. Model type in `config` instead of the ID:

   ```yaml
   providers:
     - id: sagemaker:my-endpoint-name
       config:
         modelType: 'jumpstart'
   ```

3. Embedding endpoint specification:

   ```yaml
   sagemaker:embedding:my-embedding-endpoint
   ```

   For endpoints that generate embeddings rather than text completions.

4. JumpStart model specification:
   ```yaml
   sagemaker:jumpstart:my-jumpstart-endpoint
   ```
   For AWS JumpStart foundation models that require specific input/output formats.

The endpoint name does not determine the model type. For example,
`sagemaker:huggingface:my-jumpstart-endpoint` uses the `huggingface` format. If you use the
two-segment form, set `config.modelType`.

## Examples

### Standard Example

Replace `YOUR_ENDPOINT_NAME` with an endpoint you own and verify its container format before running:

```yaml title="promptfooconfig.yaml"
providers:
  - id: sagemaker:custom:YOUR_ENDPOINT_NAME
    config:
      region: us-east-1
prompts:
  - 'Reply with exactly: ready'
tests:
  - assert:
      - type: equals
        value: ready
```

Run `npx promptfoo eval --no-cache --no-share`. An uncached run normally invokes one SageMaker endpoint and no hosted grader; AWS SDK retries can add attempts. The equality check measures only this fixture response.

### Llama Model Example (JumpStart)

For Llama 3 models deployed via JumpStart:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Generate a creative name for a coffee shop that specializes in {{flavor}} coffee.'

providers:
  - id: sagemaker:jumpstart:llama-3-2-1b-instruct
    label: 'Llama 3.2 (1B) on SageMaker'
    delay: 500 # Add 500ms delay between requests to prevent endpoint saturation
    config:
      region: us-west-2
      modelType: jumpstart # Use the JumpStart format handler
      temperature: 0.7
      maxTokens: 256
      topP: 0.9
      contentType: 'application/json'
      acceptType: 'application/json'
      responseFormat:
        path: 'json.generated_text' # Extract this field from the response

tests:
  - vars:
      flavor: caramel
  - vars:
      flavor: pumpkin spice
  - vars:
      flavor: lavender
```

### Advanced Response Processing Example

This example demonstrates advanced response processing with a file-based transform:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Who won the World Series in {{year}}?'

providers:
  - id: sagemaker:jumpstart:my-custom-endpoint
    label: 'Custom Model with Response Processing'
    config:
      region: us-west-2
      modelType: jumpstart
      # Use a custom transform file to extract and process the response
      responseFormat:
        path: 'file://transforms/extract-baseball-info.cjs'

tests:
  - vars:
      year: 2023
  - vars:
      year: 2000
```

With a custom transform file that extracts and enhances the response:

```javascript
// transforms/extract-baseball-info.cjs
module.exports = function (json) {
  if (typeof json.generated_text !== 'string') throw new Error('Missing generated text');
  const match = json.generated_text.match(/the\s+([A-Za-z\s]+)\s+won/i);
  return match ? match[1].trim() : 'No matching team';
};
```

This is a format-specific parser, not a confidence or factuality measure. A parser failure can expose the unprojected endpoint body through the current fallback, and `raw` retains the original response even on success.

### Mistral Model Example (Hugging Face)

For Mistral 7B models deployed via Hugging Face:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Generate a creative name for a coffee shop that specializes in {{flavor}} coffee.'

providers:
  - id: sagemaker:huggingface:mistral-7b-v3
    label: 'Mistral 7B v3 on SageMaker'
    delay: 500 # Add 500ms delay between requests to prevent endpoint saturation
    config:
      region: us-west-2
      modelType: huggingface # Use the Hugging Face format handler
      temperature: 0.7
      maxTokens: 256
      topP: 0.9
      contentType: 'application/json'
      acceptType: 'application/json'
      responseFormat:
        path: 'json[0].generated_text' # JavaScript expression to access array element

tests:
  - vars:
      flavor: caramel
  - vars:
      flavor: pumpkin spice
  - vars:
      flavor: lavender
```

### Comparing Multiple Models

To compare two deployed containers, list two endpoint providers under `providers` and use one shared synthetic prompt. One test then makes two endpoint invocations on an uncached run, before retries. Confirm that each model type matches its container's request and response format; endpoint names alone do not establish that format or model availability.

## Model Types

The SageMaker provider supports various model types to properly format requests and parse responses. Specify the model type in the provider ID or in the configuration:

```yaml
# In provider ID
providers:
  - id: sagemaker:huggingface:my-endpoint
```

```yaml
# Or in config
providers:
  - id: sagemaker:my-endpoint
    config:
      modelType: 'huggingface'
```

Supported model types:

| Model Type    | Description                        | JavaScript Expression for Results |
| ------------- | ---------------------------------- | --------------------------------- |
| `openai`      | OpenAI-compatible chat containers  | `json.choices[0].message.content` |
| `llama`       | Llama-compatible interface models  | Standard format                   |
| `huggingface` | Hugging Face models (like Mistral) | `json[0].generated_text`          |
| `jumpstart`   | AWS JumpStart foundation models    | `json.generated_text`             |
| `custom`      | Custom model formats               | Depends on model                  |

Hugging Face and JumpStart responses with an empty `generated_text` value return an empty string, so assertions can evaluate it without an explicit response path.

:::info Important clarification about model types

The `modelType` setting helps format requests and responses according to specific patterns expected by different model containers deployed on SageMaker.

Different model types return results in different response formats. Configure the appropriate JavaScript expression for extraction:

- **JumpStart models** (Llama): Use `responseFormat.path: "json.generated_text"`
- **Hugging Face models** (Mistral): Use `responseFormat.path: "json[0].generated_text"`

For more complex extraction logic, use file-based transforms as described in the [Response Path Expressions](#response-path-expressions) section.
:::

## Input/Output Format

SageMaker endpoints expect the request in the format that the model container was designed for. For most text-generation models (e.g., Hugging Face Transformers or JumpStart LLMs), this means sending a JSON payload with an `"inputs"` key (and optional `"parameters"` for generation settings).

For example:

- A Hugging Face LLM container typically expects: `{"inputs": "your prompt", "parameters": {...}}`
- A JumpStart model expects a similar structure, often returning `{"generated_text": "the output"}`

The provider's `modelType` setting will try to format the request appropriately, but ensure your input matches what the model expects. You can provide a custom transformer if needed (see [Transforming Prompts](#transforming-prompts)).

## Configuration Options

Common configuration options for SageMaker endpoints:

| Option          | Description                                  | Default            |
| --------------- | -------------------------------------------- | ------------------ |
| `endpoint`      | SageMaker endpoint name                      | (from provider ID) |
| `region`        | AWS region                                   | `us-east-1`        |
| `modelType`     | Model type for request/response formatting   | **required**       |
| `maxTokens`     | Maximum number of tokens to generate         | `1024`             |
| `temperature`   | Controls randomness (0.0 to 1.0)             | `0.7`              |
| `topP`          | Nucleus sampling parameter                   | `1.0`              |
| `stopSequences` | Array of sequences where generation stops    | `[]`               |
| `contentType`   | Content type for SageMaker request           | `application/json` |
| `acceptType`    | Accept type for SageMaker response           | `application/json` |
| `delay`         | Delay between API calls in milliseconds      | `0`                |
| `transform`     | Function to transform prompts before sending | N/A                |
| `basePath`      | Base directory for `file://` references      | (config file dir)  |

### Stop Sequences Example

```yaml
providers:
  - id: sagemaker:jumpstart:my-llama-endpoint
    config:
      region: us-east-1
      maxTokens: 100
      stopSequences: ["\nHuman:", '<|endoftext|>'] # examples of stop sequences
```

These will be passed to the model (if supported) to halt generation when encountered. For instance, JumpStart Hugging Face LLM containers accept a `stop` parameter as a list of strings.

## Content Type and Accept Headers

Ensure the `contentType` and `acceptType` match your model's expectations:

- For most LLM endpoints, use `application/json` (the default)
- If your model consumes raw text or returns plain text, use `text/plain`

The default is JSON because popular SageMaker LLM containers (Hugging Face, JumpStart) use JSON payloads. If your endpoint returns a non-JSON response, you may need to adjust these settings accordingly.

## Response Parsing with JavaScript Expressions

For endpoints with unique response formats, you can use JavaScript expressions to extract specific fields from the response:

```yaml
providers:
  - id: sagemaker:custom:my-custom-endpoint
    config:
      responseFormat:
        path: 'json.custom.nested.responseField'
```

This will extract the value at the specified path from the JSON response using JavaScript property access. The JSON response is available as the `json` variable in your expression.

For more complex parsing needs, you can use a file-based transformer:

```yaml
providers:
  - id: sagemaker:custom:my-custom-endpoint
    config:
      responseFormat:
        path: 'file://transforms/custom-parser.cjs'
```

See the [Response Path Expressions](#response-path-expressions) section for more details on using JavaScript expressions and file-based transformers.

## Embeddings

To use SageMaker embedding endpoints:

```yaml
providers:
  - id: sagemaker:embedding:my-embedding-endpoint
    config:
      region: 'us-east-1'
      modelType: 'huggingface' # Helps format the request appropriately
```

When using an embedding endpoint, the request should typically be formatted similarly to a text model (JSON with an input string). Ensure your SageMaker container returns embeddings in a JSON format (e.g., a list of floats). For example, a Hugging Face sentence-transformer model will output a JSON array of embeddings.

If the model returns a specific structure, you may need to specify a path:

```yaml
providers:
  - id: sagemaker:embedding:my-embedding-endpoint
    config:
      region: us-west-2
      contentType: application/json
      acceptType: application/json
      # if the model returns {"embedding": [..]} for instance:
      responseFormat:
        path: 'json.embedding'
```

For a flat numeric array use `json`; for a single nested vector such as `[[0.1, 0.2]]`, use `json[0]`:

```yaml
responseFormat:
  path: 'json' # a flat vector such as [0.1, 0.2]
```

A configured embedding path is a preferred extraction attempt, not an enforced boundary: if it is missing or invalid, the provider may try other response fields. It can also accept an empty array or nonfinite numeric values. Validate that the resulting vector is nonempty and contains only finite numbers before using it.

The `embedding:` prefix tells Promptfoo to treat the output as an embedding vector rather than text. This is useful for similarity metrics. You should deploy an embedding model to SageMaker that outputs numerical vectors.

For assertions that require embeddings (like similarity comparisons), you can specify a SageMaker embedding provider:

```yaml
defaultTest:
  options:
    provider:
      embedding:
        id: sagemaker:embedding:my-embedding-endpoint
        config:
          region: us-east-1
```

## Environment Variables

Promptfoo will also read certain environment variables to set default generation parameters:

- `AWS_REGION` or `AWS_DEFAULT_REGION`: Default region for SageMaker API calls
- `AWS_SAGEMAKER_MAX_TOKENS`: Default maximum number of tokens to generate
- `AWS_SAGEMAKER_TEMPERATURE`: Default temperature for generation
- `AWS_SAGEMAKER_TOP_P`: Default top_p value for generation
- `AWS_SAGEMAKER_MAX_RETRIES`: Number of retry attempts for failed API calls (default: 3)

These serve as global defaults for your eval runs. You can use them to avoid repetition in config files. Any values set in the provider's YAML config will override these environment defaults.

## Caching Support

Use approved data and a trusted SageMaker endpoint configuration. Review authentication, logs, stored results, and AWS charges before a live run. Disable caching when responses should not be reused.

```bash
npx promptfoo eval --no-cache --no-share
```

A cache miss or disabled cache can incur a fresh endpoint invocation. Text token counts are rough character-based estimates, not service-reported usage or measured dollar cost; cached usage fields are not a billing receipt.

## Rate Limiting with Delays

SageMaker endpoints will process requests as fast as the underlying instance allows. If you send too many requests in rapid succession, you may saturate the endpoint's capacity and get latency spikes or errors. To avoid this, you can configure a delay between calls.

For example, `delay: 1000` waits 1 second between each request to the endpoint. This helps prevent hitting concurrency limits on your model or invoking autoscaling too aggressively.

```yaml
providers:
  - id: sagemaker:custom:my-endpoint
    config:
      region: us-east-1
      delay: 1000 # Add a 1000ms (1 second) delay between API calls
```

You can also specify the delay directly at the provider level:

```yaml
providers:
  - id: sagemaker:custom:my-endpoint
    delay: 1000 # 1 second delay
    config:
      region: us-east-1
```

Spacing out requests can help avoid bursty usage that might scale up more instances (or, if using a pay-per-request model, it simply spreads out the load). It does not reduce the per-call cost, but it can make the usage more predictable.

Note that delays are only applied for actual API calls, not when responses are retrieved from cache.

## Transforming Prompts

The SageMaker provider supports transforming prompts before they're sent to the endpoint. This is useful for:

- Formatting prompts specifically for a particular model type
- Adding system instructions or context
- Converting between different prompt formats
- Preprocessing text for specialized models

You can specify a transform function in your configuration:

```yaml
providers:
  - id: sagemaker:custom:my-endpoint
    config:
      region: us-east-1
      transform: |
        // Transform the prompt before sending to SageMaker
        return `<s>[INST] ${prompt} [/INST]`
```

For more complex transformations, use a file:

```yaml
providers:
  - id: sagemaker:custom:my-json-endpoint
    config:
      region: us-west-2
      transform: file://transform.cjs
```

The transform context contains `vars`, `prompt`, and `uuid`; it does not expose `context.config`. The `custom` format parses the JSON-stringified transform result as the request payload. For a custom container that expects this shape, `transform.cjs` might contain:

```javascript
// Transform function for a custom container
module.exports = function (prompt, context) {
  return {
    inputs: prompt,
    parameters: {
      max_new_tokens: context.vars.maxTokens ?? 256,
      temperature: context.vars.temperature ?? 0.7,
      top_p: context.vars.topP ?? 0.9,
      do_sample: true,
    },
  };
};
```

You can specify the transform at the provider's top level or within the `config`. Both achieve the same effect; use whatever makes your config clearer. In YAML, using a `file://` path is recommended for complex logic.

```yaml
providers:
  - id: sagemaker:custom:my-endpoint
    transform: file://transforms/format-prompt.js
    config:
      region: us-east-1
```

Transform code runs locally as trusted code. Inline/file failure may send the original input, and metadata may retain that original input. Do not use these transforms to enforce redaction.

## Response Path Expressions

The `responseFormat.path` configuration option allows you to extract specific fields from the SageMaker endpoint response using JavaScript expressions or custom transformer functions from files.

### JavaScript Expressions

You can use JavaScript expressions to access nested properties in the response. Use `json` to refer to the response JSON object in the path expression:

```yaml
providers:
  - id: sagemaker:jumpstart:your-jumpstart-endpoint
    label: 'JumpStart model'
    config:
      region: us-east-1
      modelType: jumpstart
      temperature: 0.7
      maxTokens: 256
      responseFormat:
        path: 'json.generated_text'
```

### Response Format Issues

If you're getting unusual responses from your endpoint, try:

1. Setting `modelType` to match your model (or `custom` if unique)
2. Using the `responseFormat.path` option to extract the correct field:
   - For Llama models (JumpStart): Use `responseFormat.path: "json.generated_text"`
   - For Mistral models (Hugging Face): Use `responseFormat.path: "json[0].generated_text"`
3. Checking that your endpoint is correctly processing the input format
4. Adding a delay parameter (for example, `delay: 500`) to space requests; this does not guarantee quota or saturation protection
