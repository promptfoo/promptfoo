---
sidebar_label: Custom Ruby
description: 'Run a trusted Ruby script as a Promptfoo provider, handle target responses and measured usage, and configure local or hosted API integrations for your eval.'
---

# Ruby Provider

A Ruby provider runs a trusted local script and uses the returned hash as the target response. The script can access the host environment, files, and network with the permissions of the Ruby process; it is not sandboxed.

## Prerequisites

Use a supported Ruby installation and install the dependencies your script needs.

## Quick Start

Create a local echo provider and check one synthetic response.

### Step 1: Create your Ruby script

```ruby title="echo_provider.rb"
# echo_provider.rb
def call_api(prompt, options, context)
  # Simple provider that echoes the prompt with a prefix
  config = options['config'] || {}
  prefix = config['prefix'] || 'Tell me about: '

  {
    'output' => "#{prefix}#{prompt}"
  }
end
```

### Step 2: Configure Promptfoo

```yaml title="promptfooconfig.yaml"
providers:
  - id: file://echo_provider.rb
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

This check runs locally. Eval results may still be written to the local database.

## How It Works

When Promptfoo evaluates a test case with a Ruby provider:

1. **Promptfoo** prepares the prompt based on your configuration
2. **Promptfoo** invokes `call_api` in your Ruby script with three parameters:
   - `prompt`: The final prompt string
   - `options`: Provider configuration from your YAML
   - `context`: Variables and metadata for the current test
3. **Your Code** processes the prompt and returns a response
4. **Promptfoo** validates the response and continues evaluation

```text
┌─────────────┐     ┌──────────────┐     ┌─────────────┐
│ Promptfoo   │────▶│ Your Ruby    │────▶│ Your Logic  │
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

Your Ruby script must implement one or more of these functions:

```ruby
def call_api(prompt, options, context)
  # Main function for text generation tasks
end

def call_embedding_api(prompt, options)
  # For embedding generation tasks
end

def call_classification_api(prompt, options)
  # For classification tasks
end
```

`context` is passed to `call_api` only. Embedding and classification handlers receive `prompt` and
`options`.

### Understanding Parameters

#### The `prompt` Parameter

The prompt can be either:

- A simple string: `"What is the capital of France?"`
- A JSON-encoded conversation: `'[{"role": "user", "content": "Hello"}]'`

```ruby
require 'json'

def call_api(prompt, options, context)
  # Check if prompt is a conversation
  begin
    messages = JSON.parse(prompt)
    # Handle as chat messages
    messages.each do |msg|
      puts "#{msg['role']}: #{msg['content']}"
    end
  rescue JSON::ParserError
    # Handle as simple string
    puts "Prompt: #{prompt}"
  end
end
```

#### The `options` Parameter

Contains your provider configuration and metadata:

```ruby
{
  'id' => 'file://my_provider.rb',
  'config' => {
    # Your custom configuration from promptfooconfig.yaml
    'model' => 'gpt-4.1-mini',
    'temperature' => 0.7,
    'max_tokens' => 100,

    # Automatically added by promptfoo:
    'basePath' => '/absolute/path/to/config'  # Directory containing your config (promptfooconfig.yaml)
  }
}
```

#### The `context` Parameter

For `call_api`, this provides information about the current test case:

```ruby
{
  'vars' => {
    'user_input' => 'Hello world',
    'system_prompt' => 'You are a helpful assistant'
  },
  'prompt' => {
    'raw' => '...',
    'label' => '...',
  },
  'test' => {
    'vars' => { ... },
    'metadata' => {
      'pluginId' => '...',   # Redteam plugin (e.g. "promptfoo:redteam:harmful:hate")
      'strategyId' => '...',  # Redteam strategy (e.g. "jailbreak", "jailbreak-templates")
    },
  },
}
```

For redteam evals, use `context['test']['metadata']['pluginId']` and `context['test']['metadata']['strategyId']` to identify which plugin and strategy generated the test case.

:::note

Non-serializable fields (`logger`, `getCache`, `filters`, `originalProvider`) are removed before passing context to Ruby. Additional fields like `evaluationId`, `testCaseId`, `testIdx`, `promptIdx`, and `repeatIndex` are also available.

:::

### Return Format

Your function must return a hash containing `output` or `error`, plus any optional fields:

```ruby
def call_api(prompt, options, context)
  if something_went_wrong
    return { 'error' => 'Description of what went wrong' }
  end

  {
    'output' => 'Your response here',
    'tokenUsage' => { 'total' => 150, 'prompt' => 50, 'completion' => 100 },
    'cost' => 0.0025, # in dollars
    'cached' => false,
    'logProbs' => [-0.5, -0.3, -0.1],
    'guardrails' => { 'flagged' => false }
  }
end
```

### Types

The types passed into the Ruby script function and the `ProviderResponse` return type are defined as follows:

```ruby
# ProviderOptions
{
  'id' => String (optional),
  'config' => Hash (optional)
}

# CallApiContextParams
{
  'vars' => Hash[String, String],
  'prompt' => Hash (optional),       # Prompt template (raw, label, config)
  'test' => Hash (optional),         # Full test case including metadata
}

# TokenUsage
{
  'total' => Integer (optional),
  'prompt' => Integer (optional),
  'completion' => Integer (optional),
  'numRequests' => Integer (optional)
}

# GuardrailResponse
{
  'flagged' => Boolean (optional),
  'flaggedInput' => Boolean (optional),
  'flaggedOutput' => Boolean (optional),
  'reason' => String (optional)
}

# ProviderResponse
{
  'output' => String or Hash (optional),
  'error' => String (optional),
  'tokenUsage' => TokenUsage (optional),
  'cost' => Float (optional),
  'cached' => Boolean (optional),
  'logProbs' => Array[Float] (optional),
  'guardrails' => GuardrailResponse (optional),
  'metadata' => Hash (optional)
}

# ProviderEmbeddingResponse
{
  'embedding' => Array[Float],
  'tokenUsage' => TokenUsage (optional),
  'cached' => Boolean (optional)
}

# ProviderClassificationResponse
{
  'classification' => Hash,
  'tokenUsage' => TokenUsage (optional),
  'cached' => Boolean (optional)
}
```

:::tip

Return at least one of `output` or `error`. Represent an expected safety block as a non-empty `output` plus `guardrails`; use `error` for provider or guardrail execution failures.

:::

## Complete Examples

### Example 1: OpenAI-Compatible Provider

This script sends a prompt directly to the fixed OpenAI Chat Completions endpoint. `Net::HTTP` does not automatically follow redirects, and the script makes one attempt. The request can incur charges; outputs and usage returned by the script may be persisted in evaluation results.

```ruby title="openai_provider.rb"
require 'json'
require 'net/http'
require 'uri'

def call_api(prompt, options, context)
  key = ENV['OPENAI_API_KEY']
  return { 'error' => 'OPENAI_API_KEY is required' } if key.nil? || key.empty?

  begin
    parsed = JSON.parse(prompt)
    messages = parsed.is_a?(Array) ? parsed : [{ 'role' => 'user', 'content' => prompt }]
  rescue JSON::ParserError
    messages = [{ 'role' => 'user', 'content' => prompt }]
  end

  uri = URI('https://api.openai.com/v1/chat/completions')
  http = Net::HTTP.new(uri.host, uri.port)
  http.use_ssl = true
  http.open_timeout = 10
  http.read_timeout = 30
  request = Net::HTTP::Post.new(uri.request_uri)
  request['Content-Type'] = 'application/json'
  request['Authorization'] = "Bearer #{key}"
  request.body = JSON.generate({
    model: (options['config'] || {}).fetch('model', 'gpt-6-luna'),
    messages: messages,
    reasoning_effort: 'none',
    max_completion_tokens: 150,
    store: false
  })

  response = http.request(request)
  return { 'error' => "OpenAI request failed (HTTP #{response.code.to_i})" } unless response.is_a?(Net::HTTPSuccess)

  data = JSON.parse(response.body)
  output = data.dig('choices', 0, 'message', 'content')
  return { 'error' => 'OpenAI returned no text response' } unless output.is_a?(String)

  result = { 'output' => output }
  usage = data['usage']
  if usage.is_a?(Hash)
    result['tokenUsage'] = {
      'total' => usage['total_tokens'],
      'prompt' => usage['prompt_tokens'],
      'completion' => usage['completion_tokens']
    }.compact
  end
  result
rescue StandardError
  { 'error' => 'OpenAI request failed' }
end
```

A custom gateway needs a separate destination-specific key. Do not replace the URL while continuing to attach the ambient OpenAI key.

### Example 2: Mock Provider for Testing

```ruby
# mock_provider.rb
def call_api(prompt, options, context)
  # Mock provider for testing evaluation pipelines
  config = options['config'] || {}

  # Simulate processing time
  delay = config['delay'] || 0.1
  sleep(delay)

  # Simulate different response types
  if prompt.downcase.include?('error')
    return {
      'output' => '',
      'error' => 'Simulated error for testing'
    }
  end

  # Generate mock response
  responses = config['responses'] || [
    'This is a mock response.',
    'Mock provider is working correctly.',
    'Test response generated successfully.'
  ]

  response = responses.sample
  mock_tokens = prompt.split.size + response.split.size

  {
    'output' => response,
    'tokenUsage' => {
      'total' => mock_tokens,
      'prompt' => prompt.split.size,
      'completion' => response.split.size
    },
    'cost' => mock_tokens * config.fetch('cost', 0)
  }
end
```

### Example 3: Local Processing with Preprocessing

```ruby
# text_processor.rb
def preprocess_prompt(prompt, context)
  # Add context-specific preprocessing
  template = context['vars']['template'] || '{prompt}'
  template.gsub('{prompt}', prompt)
end

def call_api(prompt, options, context)
  # Provider with custom preprocessing
  config = options['config'] || {}

  # Preprocess
  processed_prompt = preprocess_prompt(prompt, context)

  # Simulate processing
  result = "Processed: #{processed_prompt.upcase}"

  {
    'output' => result,
    'cached' => false
  }
end
```

## Configuration

### Basic Configuration

```yaml
providers:
  - id: 'file://my_provider.rb'
    label: 'My Custom Provider' # Optional display name
    config:
      # Any configuration your provider needs
      endpoint: https://api.example.invalid
      model_params:
        temperature: 0.7
        max_tokens: 100
```

Read a destination-specific credential from `ENV` in your script instead of embedding its resolved value in provider configuration. Replace the reserved endpoint only with an origin you control and trust.

### Using External Configuration Files

You can load configuration from external files:

```yaml
providers:
  - id: 'file://my_provider.rb'
    config:
      # Load entire config from JSON
      settings: file://config/model_settings.json

      # Load from YAML with specific function
      prompts: file://config/prompts.yaml

      # Nested file references
      models:
        primary: file://config/primary_model.json
        fallback: file://config/fallback_model.yaml
```

Supported formats:

- **JSON** (`.json`) - Parsed as objects/arrays
- **YAML** (`.yaml`, `.yml`) - Parsed as objects/arrays
- **Text** (`.txt`, `.md`) - Loaded as strings

### Environment Configuration

#### Custom Ruby Executable

You can specify a custom Ruby executable in several ways:

**Option 1: Per-provider configuration**

```yaml
providers:
  - id: 'file://my_provider.rb'
    config:
      rubyExecutable: /path/to/ruby
```

**Option 2: Global environment variable**

```bash
# Use specific Ruby version globally
export PROMPTFOO_RUBY=/usr/local/bin/ruby
npx promptfoo@latest eval
```

#### Ruby Detection Process

Promptfoo automatically detects your Ruby installation in this priority order:

1. **Provider config**: `rubyExecutable` in your config
2. **Environment variable**: `PROMPTFOO_RUBY` (if set)
3. **Windows detection**: Uses `where ruby` (Windows only)
4. **Smart detection**: Uses `ruby -e "puts RbConfig.ruby"` to find the actual Ruby path
5. **Fallback commands**:
   - Windows: `ruby`
   - macOS/Linux: `ruby`

## Advanced Features

### Custom Function Names

Override the default function name:

```yaml
providers:
  - id: 'file://my_provider.rb:generate_response'
    config:
      model: 'custom-model'
```

```ruby
# my_provider.rb
def generate_response(prompt, options, context)
  # Your custom function
  { 'output' => 'Custom response' }
end
```

### Handling Different Input Types

```ruby
require 'json'

def call_api(prompt, options, context)
  # Handle various prompt formats

  # Text prompt
  if prompt.is_a?(String)
    begin
      # Try parsing as JSON
      data = JSON.parse(prompt)
      if data.is_a?(Array)
        # Chat format
        return handle_chat(data, options)
      elsif data.is_a?(Hash)
        # Structured prompt
        return handle_structured(data, options)
      end
    rescue JSON::ParserError
      # Plain text
      return handle_text(prompt, options)
    end
  end
end
```

### Implementing Guardrails

```ruby
def call_api(prompt, options, context)
  # Provider with safety guardrails
  config = options['config'] || {}

  # Check for prohibited content
  prohibited_terms = config['prohibited_terms'] || []
  prohibited_terms.each do |term|
    if prompt.downcase.include?(term.downcase)
      return {
        'output' => 'I cannot process this request.',
        'guardrails' => {
          'flagged' => true,
          'flaggedInput' => true,
          'flaggedOutput' => false,
          'reason' => 'Prohibited content detected'
        }
      }
    end
  end

  # Process normally
  result = generate_response(prompt)

  # Post-process checks
  if check_output_safety(result)
    {
      'output' => result,
      'guardrails' => { 'flagged' => false }
    }
  else
    {
      'output' => '[Content filtered]',
      'guardrails' => {
        'flagged' => true,
        'flaggedInput' => false,
        'flaggedOutput' => true,
        'reason' => 'Generated content failed output safety checks'
      }
    }
  end
end
```

Set the aggregate `flagged` field explicitly; the directional fields do not control the [`guardrails` assertion](/docs/configuration/expected-outputs/guardrails) by themselves. Return guardrail service failures through `error` rather than treating them as unflagged.

## Troubleshooting

### Common Issues and Solutions

| Issue                          | Solution                                                             |
| ------------------------------ | -------------------------------------------------------------------- |
| "Ruby not found" errors        | Set `PROMPTFOO_RUBY` env var or use `rubyExecutable` in config       |
| "cannot load such file" errors | Ensure required gems are installed with `gem install` or use bundler |
| Script not executing           | Check file path is relative to `promptfooconfig.yaml`                |
| No output visible              | Use `LOG_LEVEL=debug` to see print statements                        |
| JSON parsing errors            | Ensure prompt format matches your parsing logic                      |
| Timeout errors                 | Optimize initialization code, load resources once                    |

### Debugging Tips

Use synthetic prompts when debugging. Log a fixed stage or count to stderr rather than the prompt, request headers, resolved configuration, or raw exception. Returned output and metadata may also appear in the local eval database, exports, and Cloud shares.

```ruby
$stderr.puts 'Provider request started'
```

## Migration Guide

### From HTTP Provider

If the built-in [HTTP provider](/docs/providers/http) already matches your API, configure it directly. Write a Ruby wrapper only when you need Ruby-specific request or response handling. Pin the destination, use a dedicated credential, set timeouts, reject redirects, and return a `ProviderResponse` hash rather than an arbitrary API response.

### From Python Provider

The Ruby provider follows the same interface as Python providers:

```python
# Python
def call_api(prompt, options, context):
    return {"output": f"Echo: {prompt}"}
```

```ruby
# Ruby equivalent
def call_api(prompt, options, context)
  { 'output' => "Echo: #{prompt}" }
end
```

## See Also

- [Custom assertions](/docs/configuration/expected-outputs/) - Define expected outputs and validation rules
- [Python Provider](/docs/providers/python) - Similar scripting provider for Python
- [Custom Script Provider](/docs/providers/custom-script) - JavaScript/TypeScript provider alternative
