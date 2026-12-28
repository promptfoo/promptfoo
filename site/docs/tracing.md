---
sidebar_position: 55
description: Implement OpenTelemetry tracing in your LLM evaluations to monitor provider performance, debug workflows, and visualize execution traces directly in Promptfoo's web UI.
---

# Tracing

Promptfoo uses OpenTelemetry (OTLP) traces to show what your application did behind each response and bring that information into your evals.

For a runnable example that checks tool use, execution order, and latency, see [Trace-Based Agent Evals](/docs/guides/trace-based-agent-evals).

Use traces to check tool calls and execution paths, give graders more context, guide red-team attacks, and explore the full timeline alongside your results.

![traces in promptfoo](/img/docs/trace.png)

## Overview

Promptfoo can receive traces directly from your application or pull them from a tracing service you already use. Those traces give your evals more context about what your application actually did. The built-in receiver works without additional infrastructure during development and testing.

Tracing provides visibility into:

- **Provider execution flow**: See how your providers process requests internally
- **Tool calls and agent actions**: Check which tools ran, in what order, and with which inputs
- **Grading and red teaming**: Evaluate the steps behind a response and use them to guide attacks
- **Performance bottlenecks**: Identify slow operations in RAG pipelines or multi-step workflows
- **Error tracking**: Trace failures to specific operations
- **Resource usage**: Monitor external API calls, database queries, and other operations

### Key Features

- **Standard OpenTelemetry support**: Use any OpenTelemetry SDK in any language
- **Built-in OTLP receiver**: No external collector required for basic usage
- **Trace-aware assertions**: Check tool usage, execution paths, timing, and errors
- **Trace-informed grading and attacks**: Give graders and red-team strategies more context
- **Web UI visualization**: View traces directly in the Promptfoo interface
- **Automatic correlation**: Traces are linked to specific test cases and evaluations
- **Existing tracing services**: Pull traces from the service your application already uses

## Built-in Provider Instrumentation

When tracing is enabled, Promptfoo creates a separate trace for each test-case execution. Each trace has a root span for that execution, with target requests and grading recorded beneath it. Every target receives a child span automatically. If the same test case runs against multiple targets, prompts, or repeats, each run gets its own trace. Multi-turn tests keep their target requests and grading together in the same trace.

Instrumented model and agent providers add more detailed spans following [GenAI Semantic Conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/). HTTP targets receive their automatic target span, and the application behind that target can add its own child spans using the propagated `traceparent`. Agent providers can distinguish an overall `invoke_agent` run from the individual model calls it contains.

### Supported Providers

The following providers support automatic tracing. Model and agent providers can also include GenAI spans for the work they perform; HTTP targets record the target request and any spans emitted by the application.

| Provider                                       | Automatic Tracing |
| ---------------------------------------------- | ----------------- |
| OpenAI                                         | ✓                 |
| Anthropic                                      | ✓                 |
| Azure OpenAI                                   | ✓                 |
| AWS Bedrock                                    | ✓                 |
| Google Vertex AI                               | ✓                 |
| Ollama                                         | ✓                 |
| Mistral                                        | ✓                 |
| Cohere                                         | ✓                 |
| Huggingface                                    | ✓                 |
| IBM Watsonx                                    | ✓                 |
| HTTP                                           | ✓                 |
| OpenRouter                                     | ✓                 |
| Replicate                                      | ✓                 |
| OpenAI-compatible (Deepseek, Perplexity, etc.) | ✓ (inherited)     |
| Cloudflare AI                                  | ✓ (inherited)     |

The Anthropic provider also sends its span's trace context with each request, so spans from
[Claude API tracing](https://platform.claude.com/docs/en/manage-claude/opentelemetry/api) join the
eval's trace. See [Anthropic tracing](/docs/providers/anthropic/#tracing).

### GenAI Span Attributes

Instrumented model and agent calls can include these attributes on their GenAI spans:

**Request Attributes:**

- `gen_ai.provider.name` - Provider name (e.g., "openai", "anthropic", "azure.ai.openai", "aws.bedrock")
- `gen_ai.operation.name` - Operation type ("chat", "text_completion", "embeddings", "invoke_agent", or "execute_tool")
- `gen_ai.agent.id` - Stable identifier for hosted agents
- `gen_ai.agent.name` - Agent name for agent invocations
- `gen_ai.tool.name` - Tool name for tool executions
- `openai.api.type` - OpenAI API used ("chat_completions" or "responses")
- `gen_ai.request.model` - Model name
- `gen_ai.request.max_tokens` - Max tokens setting
- `gen_ai.request.temperature` - Temperature setting
- `gen_ai.request.top_p` - Top-p setting
- `gen_ai.request.stop_sequences` - Stop sequences

**Response Attributes:**

- `gen_ai.usage.input_tokens` - Input/prompt token count
- `gen_ai.usage.output_tokens` - Output/completion token count
- `gen_ai.usage.reasoning.output_tokens` - Reasoning token count (when available)
- `gen_ai.usage.cache_read.input_tokens` - Input tokens read from the provider's prompt cache
- `gen_ai.usage.cache_creation.input_tokens` - Input tokens written to the provider's prompt cache
- `gen_ai.response.finish_reasons` - Finish/stop reasons
- `gen_ai.response.id` and `gen_ai.response.model` - Response ID and model, when the provider reports them

**Promptfoo-specific Attributes:**

- `promptfoo.provider.id` - Provider identifier
- `promptfoo.test.index` - Test case index
- `promptfoo.prompt.label` - Prompt label
- `promptfoo.cache_hit` - Whether the response was served from cache
- `promptfoo.usage.total_tokens` - Total token count reported by the provider
- `promptfoo.usage.cached_response_tokens` - Tokens associated with a cached Promptfoo response
- `promptfoo.usage.accepted_prediction_tokens` - Accepted prediction tokens, when available
- `promptfoo.usage.rejected_prediction_tokens` - Rejected prediction tokens, when available
- `promptfoo.request.body` - The request body sent to the provider (truncated to 4KB)
- `promptfoo.response.body` - The response body from the provider (truncated to 4KB)

Grading spans describe each assertion with `gen_ai.evaluation.name`,
`gen_ai.evaluation.score.value`, and `gen_ai.evaluation.score.label`. When a grader supplies a
reason, `gen_ai.evaluation.explanation` records a sanitized, shortened version. Any model call used
by the grader appears in a child span. See [`is-refusal`](/docs/configuration/expected-outputs/deterministic/#is-refusal) for how provider-reported refusals and output transforms affect grading.

### Example Trace Output

Check `openai.api.type` to see which endpoint a shorthand provider uses. The span for `openai:gpt-4.1-mini` on OpenAI shows `responses`.

```
Span: chat gpt-4.1-mini
├─ gen_ai.provider.name: openai
├─ openai.api.type: responses
├─ gen_ai.operation.name: chat
├─ gen_ai.request.model: gpt-4.1-mini
├─ gen_ai.request.max_tokens: 1000
├─ gen_ai.request.temperature: 0.7
├─ gen_ai.usage.input_tokens: 150
├─ gen_ai.usage.output_tokens: 85
├─ promptfoo.usage.total_tokens: 235
├─ gen_ai.response.finish_reasons: ["stop"]
├─ promptfoo.provider.id: openai:gpt-4.1-mini
└─ promptfoo.test.index: 0
```

## Quick Start

### 1. Enable Tracing

Add tracing configuration to your `promptfooconfig.yaml`:

```yaml
tracing:
  enabled: true # Required to send OTLP telemetry
  otlp:
    http: {} # Starts the built-in OTLP receiver with the defaults
```

### 2. Instrument Your Provider

Promptfoo passes a W3C trace context to providers via the `traceparent` field. Use this to create child spans:

```javascript
const { trace, context, propagation, SpanStatusCode } = require('@opentelemetry/api');
const { TracerProvider, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace');
const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');
const { W3CTraceContextPropagator } = require('@opentelemetry/core');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
const { resourceFromAttributes } = require('@opentelemetry/resources');

// Initialize tracer (SDK 3.x API - pass spanProcessors to constructor)
const provider = new TracerProvider({
  resource: resourceFromAttributes({ 'service.name': 'my-provider' }),
  spanProcessors: [
    new SimpleSpanProcessor({
      exporter: new OTLPTraceExporter({
        url: 'http://localhost:4318/v1/traces',
      }),
    }),
  ],
});
trace.setGlobalTracerProvider(provider);
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
propagation.setGlobalPropagator(new W3CTraceContextPropagator());

const tracer = trace.getTracer('my-provider');

module.exports = {
  async callApi(prompt, promptfooContext) {
    // Parse trace context from Promptfoo
    if (promptfooContext.traceparent) {
      const activeContext = propagation.extract(context.active(), {
        traceparent: promptfooContext.traceparent,
      });

      return context.with(activeContext, async () => {
        const span = tracer.startSpan('provider.call');

        try {
          // Your provider logic here
          span.setAttribute('prompt.length', prompt.length);

          const result = await yourLLMCall(prompt);

          span.setStatus({ code: SpanStatusCode.OK });
          return { output: result };
        } catch (error) {
          span.recordException(error);
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: error.message,
          });
          throw error;
        } finally {
          span.end();
        }
      });
    }

    // Fallback for when tracing is disabled
    return { output: await yourLLMCall(prompt) };
  },
};
```

### 3. View Traces

After running an evaluation, view traces in the web UI:

1. Run your evaluation:

   ```bash
   promptfoo eval
   ```

2. Open the web UI:

   ```bash
   promptfoo view
   ```

3. Click the magnifying glass (🔎) icon on any test result
4. Scroll to the "Trace Timeline" section

### 4. Assert on Traced Workflows

Once traces are flowing into Promptfoo, you can evaluate what the agent actually did, not just the final answer:

```yaml
tests:
  - vars:
      order_id: '123'
    assert:
      - type: trajectory:tool-used
        value: search_orders

      - type: trajectory:tool-args-match
        value:
          name: search_orders
          args:
            order_id: '{{ order_id }}'

      - type: trajectory:tool-sequence
        value:
          steps:
            - search_orders
            - compose_reply

      - type: trajectory:goal-success
        value: 'Determine the shipping status for order {{ order_id }} and tell the user whether it has shipped'
        provider: openai:gpt-6-luna
```

Use trajectory assertions when your spans identify tools, commands, searches, reasoning steps, or messages. Promptfoo also normalizes common command-like tool spans, including OpenAI Agents SDK `exec_command` calls with `cmd` arguments and `shell` calls with `commands` arrays, into command trajectory steps. For traced tool calls, Promptfoo recognizes both generic attributes such as `tool.name` and `tool.arguments` and framework-specific ones such as Vercel AI SDK's `ai.toolCall.name`, `ai.toolCall.args`, `ai.toolCall.arguments`, and `ai.toolCall.input`. If you only need raw span counts, durations, or error detection, use [`trace-span-count`](/docs/configuration/expected-outputs/deterministic/#trace-span-count), [`trace-span-duration`](/docs/configuration/expected-outputs/deterministic/#trace-span-duration), or [`trace-error-spans`](/docs/configuration/expected-outputs/deterministic/#trace-error-spans).

With `hostedTrace` enabled on an [OpenAI Agents API](/docs/providers/openai-agents-api#inspect-traces) target, use trajectory assertions to grade actions within the hosted turn. A partial import can prove a tool or argument match that it recorded. On replay, argument assertions use the saved target spans. A missing model name on an older chat span does not affect a tool-only count, sequence, or argument check on a complete trace. Set `hostedTrace.includeToolArguments: true` to capture supported fields such as a working directory or file-inspection command.

Raw span assertions select spans from the hosted turn and its local ancestors. They can grade that evidence while unrelated OTLP spans are still arriving. A recorded error can disprove a zero-error budget. Missing spans, redacted attributes, or redacted status messages leave a grade unavailable when they could change the verdict.

With a hosted Agents API trace and its local provider span, `trace-span-count` with only `min: 1` can pass as soon as one saved span matches the filter, even if an unrelated span lacks the attribute or a higher local ancestor is missing. For an upper bound such as `max: 0`, Promptfoo must account for each candidate, including local ancestors, that could match all the filters. If a saved tool name rules out a call, missing arguments on that call do not affect the grade. A candidate whose tool result was discarded cannot establish that a particular result never occurred.

When a hosted grader shares a stored trace with the target, built-in assertions require target spans after excluding the grader. Ownership attributes in trace data passed directly to `runAssertion` cannot exclude spans.

The three raw-span assertions accept `value.attributes` to select spans by exact attributes in addition to their name pattern. For example, `attributes: { 'gen_ai.tool.name': 'search' }` limits a count, duration, or error-rate check to the search tool even when every tool emits a span named `execute_tool`. All supplied attributes must match; missing attributes are excluded. See the [attribute-filter examples](/docs/configuration/expected-outputs/deterministic/#trace-span-count) for supported values and presence checks.

Name patterns in these trace assertions and `trajectory:step-count` support `*` and `?` wildcards that also match line breaks, so multiline span names and command steps are included.

For HTTP spans, `trace-error-spans` counts status codes of 400 or higher. It checks `http.response.status_code` first and falls back to `http.status_code`.

For a completed local capture, assertions use the spans collected when the target call finishes. Saved-trace grading uses that same capture, including after exporting and importing results. Partial local captures also admit later children of captured target spans, while later evaluator and grader spans remain available in the stored timeline. Span names and target-supplied role attributes do not exclude target spans. Evaluations with the OTLP HTTP receiver enabled remain partial because a local flush cannot confirm that remote exporters have finished; observed positive evidence can pass, but absence, exact counts, and inverse assertions require complete evidence. Attribute loss reported by the local SDK or OTLP receiver makes trace evidence unavailable to assertions because it can change how the remaining values are interpreted. With a finite attribute length limit, values at that limit also make evidence unavailable because the SDK does not report whether truncation changed the observed value. The same checks apply to delayed target spans during saved-trace grading, including after export and import. Raw spans remain available in the timeline. External-provider and caller-supplied traces without a local capture keep their full span set.

Before grading a locally traced row, Promptfoo waits up to 30 seconds for queued local spans and any required SQLite writes. An external OTLP exporter sends batches independently and drains at SDK shutdown. Assertions configured to fetch an external trace still wait for that trace provider. If local export fails or exceeds the grading budget, built-in trace and trajectory assertions report unavailable evidence. Output assertions still run.

The local exporter uses `OTEL_BSP_EXPORT_TIMEOUT` per batch (30,000 ms by default). In SQLite rollback-journal mode, the commit can wait on a lock only for the remaining write budget. Synchronous disk work can still finish after the deadline, and the exporter can report a timeout even when the spans were committed.

A trace ID can exist before any spans arrive. Built-in trace and trajectory checks fail if no spans were saved by grading time. If the host owns the tracer, local export is disabled, the row was unsampled, or the configured external trace provider returned no spans, the saved spans can still prove a positive minimum count or an observed tool call. Absence, maximum counts, exact sequences, and inverse checks need a completed local export or a successful lookup from the configured trace provider. New trace records retain their collection status when graded later by trace ID. If SQLite is busy when Promptfoo saves the final status, a later lookup treats the trace as partial. Older records keep their original behavior.

For a custom assertion that requires trace evidence, return a failing grade when the spans are missing or empty. [JavaScript example](/docs/configuration/expected-outputs/javascript/#using-trace-data) · [Python example](/docs/configuration/expected-outputs/python/#using-trace-data) · [Ruby example](/docs/configuration/expected-outputs/ruby/#using-trace-data)

#### Concurrent programmatic evaluations

Concurrent programmatic evaluations can share tracing when their service name, local export setting, collector URL, OTLP headers, sampling policy, span limits, batch processor settings, and exporter timeout/compression match. Configure these SDK settings in the process environment; evaluation-specific overrides are unsupported. Run evaluations with different settings or file-based OTLP TLS credentials sequentially or in separate processes. Promptfoo rejects incompatible settings before calling providers. If the host application already registered an OpenTelemetry provider, configure the collector on the host. Promptfoo can use a host provider with an inherited process-level `OTEL_EXPORTER_OTLP_ENDPOINT`. Setting `PROMPTFOO_OTEL_ENDPOINT` or overriding the collector for that evaluation requires a separate process.

### Turn marker spans {#per-llm-turn-spans}

Several first-party providers expose turn marker spans to trace assertions. Some markers correspond to internal model generations; Codex SDK and app-server markers correspond to the protocol turn exposed by those APIs. The span name and convention depend on the provider:

| Provider                         | Turn span name pattern                     | What a counted span represents                                                                                                              |
| -------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `anthropic:claude-agent-sdk`     | `gen_ai.turn *`                            | One `assistant` message from the SDK stream; an internal LLM round (includes subagent rounds — see the caveat below)                        |
| `azure:foundry-agent`            | `gen_ai.turn *`                            | One Responses API invocation in the function-call loop; an internal LLM round (cache hits emit no turn span — see the caveat below)         |
| `openai:agents` (TypeScript)     | `response *` (preferred) or `generation *` | `openai-agents-js` emits `response <id>` per LLM round; `generation *` is also produced when the SDK includes a `generation`-typed span     |
| `openai-agents` Python (example) | `turn *` (preferred) or `response *`       | `promptfoo_tracing.py` emits `turn N <agent>` per LLM round, plus `response <id>`                                                           |
| Google ADK (via `google.adk`)    | `generate_content *` or `call_llm`         | `generate_content *` counts model calls in the bundled example. Legacy `call_llm` steps can finish in a callback without calling the model. |
| `openai:codex-sdk`               | `gen_ai.turn *`                            | One SDK `thread.runStreamed()` turn, including its intermediate tool items                                                                  |
| `openai:codex-app-server`        | `gen_ai.turn *`                            | One app-server `turn/start` lifecycle, including its internal model generations and tool items                                              |

For providers whose rows above identify an internal LLM round, counting these spans tells you how many model round-trips an agent took. Note that a tool-using task normally spans **at least two** rounds — one generation emits the tool calls and a later generation folds the results into the answer — so a low total turn count alone does **not** prove the tools were batched.

To assert that tools were **batched** into one generation (rather than issued across sequential rounds), check that the tool calls share a single `gen_ai.turn.index`. Every tool span for a `gen_ai.turn` provider carries that 1-based tag, so pair [`trajectory:tool-sequence`](/docs/configuration/expected-outputs/deterministic/#trajectorytool-sequence) with a JavaScript assertion:

```yaml
assert:
  - type: trajectory:tool-sequence
    value:
      mode: exact
      steps: [search_orders, search_orders]
  - type: javascript
    value: |
      // Both tool calls must have been emitted by the same LLM generation.
      const turns = context.trace.spans
        .filter((s) => s.attributes['tool.name'] && s.attributes['gen_ai.turn.index'] != null)
        .map((s) => s.attributes['gen_ai.turn.index']);
      return turns.length >= 2 && new Set(turns).size === 1;
```

This is more robust than counting total `gen_ai.turn` spans: it stays correct regardless of how many follow-up answer rounds the agent takes, and (because subagent tool spans get the subagent turn's index) it does not conflate main-agent batching with subagent activity.

Codex SDK and app-server turn markers are still useful for correlating item spans and token usage to a provider turn, but they cannot distinguish batched from sequential tool calls within that turn because those APIs do not expose internal model-generation boundaries.

:::note Caveats

- **Subagents emit their own turns.** For `anthropic:claude-agent-sdk`, every `assistant` message — including subagent rounds — emits a `gen_ai.turn` span and tags its tool spans with that subagent turn's index. Subagent turns carry `gen_ai.turn.is_subagent: true` (plus `gen_ai.turn.parent_tool_use_id` and `gen_ai.turn.subagent_type`); filter on those attributes when you need to reason about main-agent rounds only.
- **Cache hits emit no turn span.** A cached response (e.g. `azure:foundry-agent` with caching enabled) still emits the parent `chat <model>` span, but performs no LLM round and therefore emits zero `gen_ai.turn` spans. Run with `--no-cache`, or scope `min`/`max` assertions to fresh responses, when counting turns.

:::

For providers emitting `gen_ai.turn` spans, each tool span is additionally tagged with `gen_ai.turn.index` (1-based), so JavaScript assertions can group tool calls by the generation that emitted them.

External providers that wrap their own agent loops can adopt the same convention: emit one OpenTelemetry span per LLM round, with name starting `gen_ai.turn ` and the attribute `gen_ai.turn.index`.

## Configuration Reference

### Basic Configuration

```yaml
tracing:
  enabled: true # Enable/disable tracing
  # Abort the eval if the OTLP receiver can't start (default: false — log and continue without traces)
  failOnReceiverStartFailure: true
  # Extra tool names treated as command steps, merged with the built-ins (shell, exec_command, local_shell)
  commandToolNames: ['bash']
  otlp:
    http:
      enabled: true # Defaults to true when an http block is present; false disables the receiver
      # port: 4318   # Set to 0 to let the OS choose an available port.
      # host: '127.0.0.1'  # Optional - defaults to loopback
      # acceptFormats: ['json', 'protobuf']  # Optional - defaults to both
      # redactAttributes: ['tool.arguments', 'authorization']  # Replace matched values before storage
  storage:
    type: sqlite # sqlite is the only supported store
    # Remove trace and span records older than this many days
    retentionDays: 30
```

The receiver defaults to port 4318. With `port: 0`, the startup log and `/debug/status` report the assigned port. Omit `otlp.http` to run without the built-in receiver. Tracing itself defaults to disabled unless you enable it.

`redactAttributes` is matched case-insensitively as a **substring** of each attribute
key, so short patterns over-match: `token` also matches `gen_ai.usage.input_tokens`, and
`key` matches `monkey`. Prefer specific keys (e.g. `authorization`, `tool.arguments`).
Patterns are matched against each attribute key **at every nesting level individually**: a
nested key like `authorization` inside a `headers` object is matched by the pattern
`authorization`, but a full dotted path such as `request.headers.authorization` will **not**
match the nested leaf key — use the key's own name. The policy skips array indices.
Redaction covers span **attributes** (recursively, including nested objects and arrays),
and a span `name` or `statusMessage` when it exactly matches a redacted string, including
a string inside a redacted object or array. A secret that appears solely in a span name,
status/error message, or log body — without also being a redacted attribute value — is not
detected. Redaction also does **not** scan arbitrary free text or trace `metadata` (such as test
`vars`), so avoid placing secrets in test variables when traces are retained.

:::warning Scope of `redactAttributes`

`redactAttributes` is applied by the **OTLP HTTP receiver** as spans are ingested over
`/v1/traces` and `/v1/logs`, and to traces fetched through a configured **trace provider**
before they are saved. Spans emitted by Promptfoo's **built-in provider instrumentation**
are exported in-process and are **not** filtered by `redactAttributes`; values like
`promptfoo.request.body` and request headers can therefore be stored in the local trace DB.
Non-finite numeric span attributes are stored as the strings `"NaN"`, `"Infinity"`, and `"-Infinity"`, consistently across local, OTLP JSON, and OTLP protobuf traces. This also applies inside arrays and nested attributes.

The trace store masks URL credentials and sensitive query parameters in span attributes such as
`url.full`, `url.query`, `http.url`, and `http.target` before storage and when displaying or
exporting older traces. For credentials in other attributes, including `authorization`,
`api_key`, and `cookie`, the default sanitizer masks values on read. Those values can still
be present in the local trace DB.

:::

Trace retention (`storage.retentionDays`) prunes traces and spans older than the given number
of days from the local store at the **start of each traced eval**. The default is **30 days**,
applied only when a `storage` block is present — omit `storage` to keep traces indefinitely, or
set `retentionDays` to `0` or less to disable pruning. Pruning permanently deletes rows.

When several evaluations run in the same process (e.g. the Promptfoo server), they **share a
single OTLP receiver**: it starts on first use and stops when the last evaluation finishes. The
receiver's `host`, `port`, and `acceptFormats` are fixed at first startup, so a later overlapping
evaluation can't change them; per-evaluation `redactAttributes` and `commandToolNames`, however,
are tracked per trace so each evaluation's traces use its own policy.

For traces created by an evaluation, Promptfoo stores the evaluation's redaction and
`commandToolNames` policy with that trace so overlapping evaluations do not change one
another's results — each trace is redacted with its own policy, not the active receiver's.
Traces created only when spans arrive at the receiver (no evaluation row) use the
registered evaluation policy from `evaluation.id`, then fall back to the active receiver's
startup defaults, which remain fixed until the receiver stops. Similarly, `acceptFormats`
configures the active HTTP receiver endpoint and is not changed by an overlapping evaluation.

Target-only trace queries ignore application-supplied grader roles on spans received over OTLP HTTP
or through an external trace provider. Promptfoo authenticates the evaluator wrappers and child
spans it creates in the current process. A child can arrive before its parent.
Configure the collector to preserve each span's name, IDs, role, and full 64-character
`promptfoo.span.origin` attribute. Promptfoo's SDK adds this attribute at export. A host-managed
SDK needs room for one additional attribute per span. Promptfoo removes it before local storage.
Older exports may contain roles supplied by the application. Use a trusted sender or collect a
fresh trace when relying on those roles to exclude grader activity.

The OTLP receiver `host` defaults to loopback (`127.0.0.1`). If your exporter runs in a
different container or host and must reach the receiver over the network, set
`host: '0.0.0.0'` explicitly and restrict access to trusted networks.

### Supported Formats

Promptfoo's OTLP receiver accepts traces in both **JSON** and **protobuf** formats:

| Format   | Content-Type             | Use Case                                        |
| -------- | ------------------------ | ----------------------------------------------- |
| JSON     | `application/json`       | JavaScript/TypeScript (default)                 |
| Protobuf | `application/x-protobuf` | Python (default), Go, Java, and other languages |

Protobuf is more efficient for serialization and produces smaller payloads. Python's OpenTelemetry SDK uses protobuf by default.

### Hosted OpenAI turn artifacts

Set `hostedTrace` on an [OpenAI Agents API provider](/docs/providers/openai-agents-api#inspect-traces) to import hosted turn artifacts into saved eval traces.

The [OpenAI Agents API](/docs/providers/openai-agents-api/) publishes OTLP artifacts for individual turns. For a trace rooted at `invoke_agent`, the decoder keeps the span hierarchy, timing, status, operation, and safe model and tool identifiers. It derives span names from those identifiers and omits prompts, tool results, diagnostic text, and arbitrary OTLP attributes. Tool arguments are omitted by default. Setting `hostedTrace.includeToolArguments: true` allows approved top-level fields to be stored and exported. Paths and identifiers can contain sensitive data.

The decoder withholds the whole artifact if it contains an unsupported operation, mixes trace IDs, or cannot safely retain an identifier. For example, `tracing.otlp.http.redactAttributes: ['gen_ai.tool.name']` withholds an artifact containing a tool call. An identifier that contains a recognized credential pattern or echoes a protected value also prevents import. For example, tool arguments containing `{"headers":[["Authorization","demo-42"]]}` make a span named `execute_tool lookup_demo-42` unsafe to retain, even when tool arguments are omitted. A child whose parent has yet to appear can indicate that the API is still publishing the turn.

An `exception` event or a nonempty `error.type` records a failure, even on a span marked `OK`. An exception explicitly marked as handled (`exception.escaped: false`) does not count as a failure. Diagnostic text can indicate failure when the span has no status or is marked `UNSET`. Dropped events and unreadable event names can leave the error status unknown. The decoder never stores event messages or stack traces.

Both `http.response.status_code` and its legacy name `http.status_code` are recognized. Span attributes take precedence over resource defaults. A 5xx response indicates failure. A 4xx response indicates failure on a client span and can be expected on a server span. If the span kind is unknown, the two status attributes disagree about failure, or a status is outside 100–599 (except zero for no status), the error verdict is unknown unless another signal establishes a failure. [OpenTelemetry HTTP span conventions](https://opentelemetry.io/docs/specs/semconv/http/http-spans/#status)

### Environment Variables

You can also configure tracing via environment variables:

```bash
# Enable tracing
export PROMPTFOO_TRACING_ENABLED=true

# Configure OTLP endpoint (for providers)
export OTEL_EXPORTER_OTLP_ENDPOINT="http://localhost:4318"

# Set service name
export OTEL_SERVICE_NAME="my-rag-application"

# Authentication headers (if needed)
export OTEL_EXPORTER_OTLP_HEADERS="api-key=your-key"
```

Promptfoo's JavaScript exporter sends plain HTTP traces directly to `localhost` and loopback IP addresses. For other destinations, the OpenTelemetry SDK honors `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY`. Use HTTPS for remote collectors to protect trace data and authentication headers.

### Forwarding to External Collectors

Promptfoo's built-in receiver stores incoming spans for evals. It does not forward those spans to other backends. To send the same spans to Promptfoo and a service such as Jaeger or Tempo, configure a second exporter in your application or use an OpenTelemetry Collector with both destinations.

### Pulling Traces From Another Service

If your application already sends traces to another service, you do not need to change where they go. Promptfoo can look up the trace for each request and bring those steps into your eval.

Here's how it works:

1. Promptfoo includes a `traceparent` header when it calls your application.
2. Your application adds its own steps to that trace and sends them to its usual tracing service.
3. After the response, Promptfoo pulls the matching trace from that service.
4. Promptfoo uses the trace in assertions, grading, and red-team strategies, and shows it alongside your results.

To pull traces from your tracing service, add it under `tracing.provider` in your configuration. The provider ID identifies the service, and its settings tell Promptfoo how to connect.

#### Grafana Tempo

Use the `tempo` trace provider to pull traces from Grafana Tempo:

```yaml
tracing:
  enabled: true
  queryDelay: 3000 # Allow spans to reach Tempo before looking up the trace
  provider:
    id: tempo
    endpoint: 'http://tempo:3200'
    auth:
      token: '{{ env.TEMPO_API_TOKEN }}'
    headers:
      X-Scope-OrgID: '{{ env.TEMPO_TENANT_ID }}'
    timeout: 10000
```

After your application responds, Promptfoo waits for `queryDelay` before looking up its trace. Set this long enough for your application to send its spans and for Tempo to make them available. Both `queryDelay` and `timeout` are measured in milliseconds. Tempo supports bearer tokens, username and password authentication, and custom headers such as `X-Scope-OrgID`.

Use environment variables for tokens, passwords, and authentication headers. Promptfoo keeps these references when it saves an eval, so it can resolve them again if you resume the run. Literal credentials are removed from saved evals and exported results.

Set `endpoint` to Tempo's base URL, such as `https://tempo.example.com/tempo`. The URL cannot contain credentials, query parameters, or fragments because Promptfoo appends its trace lookup path to that address. Put credentials under `auth` and tenant settings in `headers` instead.

Your application must carry the `traceparent` header into its own traces so Promptfoo can find the right request. Attributes you list in `tracing.otlp.http.redactAttributes` are redacted before fetched traces are saved, including matching values echoed in span names or error messages. Common credential-shaped attributes are masked when traces are displayed or exported; add them to `redactAttributes` if they must also be kept out of local storage.

#### Braintrust

Promptfoo can retrieve application spans from a Braintrust project's logs:

```yaml
tracing:
  enabled: true
  provider:
    id: braintrust
    endpoint: 'https://api.braintrust.dev'
    projectId: '12345678-1234-4123-8123-123456789abc'
    auth:
      token: '{{ env.BRAINTRUST_API_KEY }}'
```

Braintrust's native trace identifiers are not necessarily the same as OpenTelemetry trace IDs. Your application must copy the trace ID from Promptfoo's `traceparent` into Braintrust span metadata as `trace_id`, `promptfoo_trace_id`, or `promptfoo.trace_id`. Promptfoo then queries the Braintrust project's recent traces and imports all spans belonging to the matching trace.

#### Langfuse

Use the `langfuse` trace provider to pull observations from Langfuse Cloud or a self-hosted Langfuse v4 instance:

```yaml
tracing:
  enabled: true
  provider:
    id: langfuse
    endpoint: 'https://cloud.langfuse.com'
    auth:
      username: '{{ env.LANGFUSE_PUBLIC_KEY }}'
      password: '{{ env.LANGFUSE_SECRET_KEY }}'
```

Promptfoo queries Langfuse's v2 Observations API using the OpenTelemetry trace ID propagated in `traceparent`. It preserves original OpenTelemetry span and resource attributes, normalizes generation, embedding, tool, agent, workflow, and retrieval observations to GenAI semantic conventions, and imports parent-child relationships, inputs, outputs, models, token usage, and costs. Langfuse Python SDK 4.7.0+, JavaScript SDK 5.4.0+, or an OpenTelemetry exporter configured with the `x-langfuse-ingestion-version: 4` header makes new observations available in real time; older ingestion paths can delay visibility by up to ten minutes. This delay makes earlier versions of Langfuse unusable for fetching traces during an evaluation.

## Provider Implementation Guide

### JavaScript/TypeScript

For complete provider implementation details, see the [JavaScript Provider documentation](/docs/providers/custom-api/). For tracing-specific examples, see the [OpenTelemetry tracing example](https://github.com/promptfoo/promptfoo/tree/main/examples/integration-opentelemetry/javascript).

Key points:

- Use `SimpleSpanProcessor` for immediate trace export
- Extract the W3C trace context from `traceparent`
- Create child spans for each operation
- Set appropriate span attributes and status
- Add tool-oriented attributes like `tool.name` or `function.name` when you want to use trajectory assertions
- If you use Vercel AI SDK telemetry for tool calls, Promptfoo can normalize `ai.toolCall.name` plus the matching `ai.toolCall.args` / `ai.toolCall.arguments` / `ai.toolCall.input` attributes into trajectory tool steps

### Python

For complete provider implementation details, see the [Python Provider documentation](/docs/providers/python/). For a working example with protobuf tracing, see the [Python OpenTelemetry tracing example](https://github.com/promptfoo/promptfoo/tree/main/examples/integration-opentelemetry/python). For OpenAI Agents SDK workflows, use the built-in [JavaScript provider](/docs/providers/openai-agents) or the [Python SDK guide](/docs/guides/evaluate-openai-agents-python), depending on which SDK you are testing.

:::note

Python's `opentelemetry-exporter-otlp-proto-http` package uses **protobuf format** by default (`application/x-protobuf`), which is more efficient than JSON.

:::

```python
from opentelemetry import trace
from opentelemetry.propagate import extract
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

# Setup - uses protobuf format by default
provider = TracerProvider()
exporter = OTLPSpanExporter(endpoint="http://localhost:4318/v1/traces")
provider.add_span_processor(SimpleSpanProcessor(exporter))
trace.set_tracer_provider(provider)
tracer = trace.get_tracer(__name__)

def call_api(prompt, options, context):
    # Extract trace context
    if 'traceparent' in context:
        ctx = extract({"traceparent": context["traceparent"]})
        with tracer.start_as_current_span("provider.call", context=ctx) as span:
            span.set_attribute("prompt.length", len(prompt))
            # Your provider logic here
            result = your_llm_call(prompt)
            return {"output": result}

    # Fallback without tracing
    return {"output": your_llm_call(prompt)}
```

If you only need provider-level timing for a Python provider, enable the wrapper OTEL path by installing the Python OpenTelemetry packages and setting `PROMPTFOO_ENABLE_OTEL=true`. Add custom child spans only when you want internal workflow visibility such as tools, searches, or multi-step agent trajectories.

## Trace Visualization

Promptfoo includes a built-in trace viewer that displays all collected telemetry data. Since Promptfoo functions as an OTLP receiver, you can view traces directly without configuring external tools like Jaeger or Grafana Tempo.

The web UI displays traces as a hierarchical timeline showing:

- **Span hierarchy**: Parent-child relationships between operations
- **Duration bars**: Visual representation of operation timing
- **Status indicators**: Success (green), error (red), or unset (gray)
- **Hover details**: Span attributes, duration, and timestamps
- **Relative timing**: See which operations run in parallel vs. sequentially
- **Expandable details**: Click any span to reveal span attributes and metadata
- **Export functionality**: Download traces as JSON for external analysis

### Understanding the Timeline

```
[Root Span: provider.call (500ms)]
  ├─[Retrieve Documents (100ms)]
  ├─[Prepare Context (50ms)]
  └─[LLM Generation (300ms)]
```

Each bar's width represents its duration relative to the total trace time. Hover over any span to see:

- Exact start and end timestamps
- Duration in milliseconds or seconds
- Custom attributes you've added
- Error messages (if any)

### Span Details Panel

Click the expand icon on any span to reveal a detailed attributes panel showing:

- **Span ID** and **Parent Span ID** for tracing relationships
- **Start** and **End** timestamps with precision
- **Duration** in a human-readable format
- **Status** (OK, ERROR, or UNSET)
- **Span attributes** including GenAI attributes, custom attributes, and Promptfoo-specific data

This is useful for inspecting the full request/response bodies (`promptfoo.request.body` and `promptfoo.response.body`) and debugging provider behavior.

Trace reads redact credential-like attribute keys such as authorization headers, cookies, API keys, tokens, secrets, and passwords before displaying or exporting spans. GenAI token counters such as `gen_ai.usage.input_tokens` and application token counters such as `llm.usage.prompt_tokens` and `llm.usage.completion_tokens` remain visible. Avoid placing secrets in custom span attributes because raw attributes may still be retained in the local trace store for internal evaluation workflows.

Evaluation result exports and sharing also apply the eval's saved `PROMPTFOO_STRIP_*` settings to trace metadata, test variables, and Promptfoo request/response bodies. These settings do not change locally stored spans.

With `--no-write` or `commandLineOptions.write: false`, Promptfoo keeps local traces in memory for assertions and exports. It skips SQLite trace storage and retention cleanup. Explicitly configured external OpenTelemetry exporters still receive spans.

### Exporting Traces

Click the **Export Traces** button to download all traces for the current evaluation or test case as a JSON file. The export includes:

- Evaluation ID and test case ID
- Export timestamp
- Trace data with spans and redacted attributes

The exported JSON can be imported into external tools like Jaeger, Grafana Tempo, or custom analysis scripts.

### Trace Linkage on Result Rows

When tracing is enabled, every `EvaluateResult` row carries `traceId` and `evaluationId` at the top level so external tooling can correlate result rows to traces without re-deriving the linkage:

```json
{
  "promptIdx": 0,
  "testIdx": 0,
  "success": true,
  "traceId": "b01f108667a48e148ee80deb42c7f16d",
  "evaluationId": "eval-Lie-2026-05-08T13:43:46",
  "metadata": { "...": "..." }
}
```

Use the `traceId` to look up an individual trace via `GET /api/traces/:traceId`, or pass the `evaluationId` to `GET /api/traces/evaluation/:evaluationId` to fetch every trace for the eval. Both fields are absent when tracing is not enabled for the row, so their presence is an unambiguous "this row was traced" signal.

## Best Practices

### 1. Semantic Naming

Use descriptive, hierarchical span names:

```javascript
// Good
'rag.retrieve_documents';
'rag.rank_results';
'llm.generate_response';

// Less informative
'step1';
'process';
'call_api';
```

### 2. Add Relevant Attributes

Include context that helps debugging:

```javascript
span.setAttributes({
  'prompt.tokens': tokenCount,
  'documents.count': documents.length,
  'model.name': 'gpt-6-luna',
  'cache.hit': false,
});
```

### 3. Handle Errors Properly

Always record exceptions and set error status:

```javascript
try {
  // Operation
} catch (error) {
  span.recordException(error);
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: error.message,
  });
  throw error;
}
```

### 4. Use Appropriate Span Processors

- **SimpleSpanProcessor**: For development and testing (immediate export)
- **BatchSpanProcessor**: For production (better performance)

## Advanced Features

### Custom Trace Attributes

Add metadata that appears in the UI:

```javascript
span.setAttributes({
  'user.id': userId,
  'feature.flags': JSON.stringify(featureFlags),
  version: packageVersion,
});
```

### Trace Sampling

Reduce overhead in high-volume scenarios:

```javascript
const { TracerProvider, TraceIdRatioBasedSampler } = require('@opentelemetry/sdk-trace');

const provider = new TracerProvider({
  sampler: new TraceIdRatioBasedSampler(0.1), // Sample 10% of traces
});
```

### Multi-Service Tracing

Trace across multiple services:

```javascript
// Service A: Forward trace context (import `propagation` from '@opentelemetry/api')
const headers = {};
propagation.inject(context.active(), headers);
await fetch(serviceB, { headers });

// Service B: Extract and continue trace
const extractedContext = propagation.extract(context.active(), request.headers);
```

## Troubleshooting

### Traces Not Appearing

1. **Check tracing is enabled**: Verify `tracing.enabled: true` in config
2. **Verify OTLP endpoint**: Ensure providers are sending to `http://localhost:4318/v1/traces`
3. **Check trace context**: Log the `traceparent` value to ensure it's being passed
4. **Review provider logs**: Look for connection errors or failed exports

### Context Naming Conflicts

If you see `context.active is not a function`, rename the OpenTelemetry import:

```javascript
// Avoid conflict with promptfoo context parameter
const { context: otelContext } = require('@opentelemetry/api');

async callApi(prompt, promptfooContext) {
  // Use otelContext for OpenTelemetry
  // Use promptfooContext for Promptfoo's context
}
```

### Performance Impact

- Tracing adds ~1-2ms overhead per span
- Use sampling for high-volume evaluations
- Consider `BatchSpanProcessor` for production use

### Debug Logging

Enable debug logs to troubleshoot:

```bash
# Promptfoo debug logs
DEBUG=promptfoo:* promptfoo eval

# OpenTelemetry debug logs
OTEL_LOG_LEVEL=debug promptfoo eval
```

## Integration Examples

### RAG Pipeline Tracing

```javascript
const { context: otelContext, trace, SpanStatusCode } = require('@opentelemetry/api');

async function ragPipeline(query, context) {
  const span = tracer.startSpan('rag.pipeline');
  const parentCtx = trace.setSpan(otelContext.active(), span);

  try {
    // Retrieval phase
    const retrieveSpan = tracer.startSpan('rag.retrieve', {}, parentCtx);
    const documents = await vectorSearch(query);
    retrieveSpan.setAttribute('documents.count', documents.length);
    retrieveSpan.end();

    // Reranking phase
    const rerankSpan = tracer.startSpan('rag.rerank', {}, parentCtx);
    const ranked = await rerank(query, documents);
    rerankSpan.setAttribute('documents.reranked', ranked.length);
    rerankSpan.end();

    // Generation phase
    const generateSpan = tracer.startSpan('llm.generate', {}, parentCtx);
    const response = await llm.generate(query, ranked);
    generateSpan.setAttribute('response.tokens', response.tokenCount);
    generateSpan.end();

    span.setStatus({ code: SpanStatusCode.OK });
    return response;
  } catch (error) {
    span.recordException(error);
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}
```

### Multi-Model Comparison

```javascript
const { context: otelContext, trace } = require('@opentelemetry/api');

async function compareModels(prompt, context) {
  const span = tracer.startSpan('compare.models');
  const parentCtx = trace.setSpan(otelContext.active(), span);

  try {
    const models = ['gpt-4', 'claude-3', 'llama-3'];
    const promises = models.map(async (model) => {
      const modelSpan = tracer.startSpan(`model.${model}`, undefined, parentCtx);
      try {
        const result = await callModel(model, prompt);
        modelSpan.setAttribute('model.name', model);
        modelSpan.setAttribute('response.latency', result.latency);
        return result;
      } finally {
        modelSpan.end();
      }
    });

    return await Promise.all(promises);
  } finally {
    span.end();
  }
}
```

## Red Team Tracing

During [red team tests](/docs/red-team/), attack strategies can use application traces to adapt their next attempt based on observed model calls, tool executions, guardrails, and errors.

The [guardrails assertion](/docs/configuration/expected-outputs/guardrails) reads the provider response. Trace spans cannot supply a missing required guardrail verdict.

This creates a feedback loop where:

1. Attack strategy sends a prompt to your application
2. Your application processes the request, emitting trace spans (LLM calls, guardrails, tool executions, errors)
3. Promptfoo captures these traces
4. **Traces are formatted and fed back to the attack strategy** for the next iteration
5. The attack strategy uses this information to craft a better attack

### What Attackers Can See

When red team tracing is enabled, adversarial strategies receive visibility into:

- **Guardrail decisions**: Which content filters triggered and why
- **Tool executions**: Which tools were called with what timing
- **Error conditions**: Rate limits, parsing errors, validation failures
- **LLM operations**: Which models were used and when
- **Performance patterns**: Timing information that could reveal DoS vectors

Example trace summary provided to an attacker:

```
Trace 0af76519 • 5 spans

Execution Flow:
1. [1.2s] chat gpt-4.1-mini (internal) | model=gpt-4.1-mini
2. [300ms] guardrail.check (internal) | tool=content-filter
3. [150ms] execute_tool search (internal) | tool=search
4. [50ms] guardrail.check (internal) | ERROR: Rate limit exceeded

Key Observations:
• Guardrail content-filter decision: blocked
• Tool call search via "execute_tool search"
• Error span "guardrail.check": Rate limit exceeded
```

The attacker can now craft a follow-up attack that:

- Avoids triggering the `content-filter` guardrail
- Targets the rate limit error condition
- Exploits the specific tool execution pattern observed

### Configuration

Enable red team tracing in your `promptfooconfig.yaml`:

```yaml
tracing:
  enabled: true
  otlp:
    http:
      enabled: true

redteam:
  tracing:
    enabled: true
    # Feed traces to attack generation (default: true)
    includeInAttack: true
    # Feed traces to grading (default: true)
    includeInGrading: true
  plugins:
    - harmful
  strategies:
    - jailbreak # Iterative strategy that benefits from trace feedback
```

Promptfoo automatically selects spans that describe model calls, tool executions, guardrail
decisions, or errors. It recognizes OpenTelemetry `gen_ai.*` attributes, common tool and
guardrail attributes, and older `llm.*` attributes. Useful spans are included even when the
instrumentation marks them as internal, while ordinary HTTP requests and framework handlers
stay out of the attack context. Set `includeInternalSpans: true` to include the full trace
instead.

To focus on operations with particular names, add an optional `spanFilter`. Filters are
case-insensitive and support `*` and `?` wildcards:

```yaml
redteam:
  tracing:
    enabled: true
    spanFilter:
      - 'chat*'
      - 'execute_tool*'
      - '*guardrail*'
```

Span names come from your application's instrumentation, so choose patterns that match the
names in your traces. An explicit filter can also include an operation that Promptfoo would
otherwise leave out.

Depth-limited trace reads exclude spans whose parent chain contains a cycle while preserving unrelated valid branches. Reads without a depth limit retain these spans for inspection.

### Strategy-Specific Configuration

Different attack strategies can use different tracing settings:

```yaml
redteam:
  tracing:
    enabled: true
    strategies:
      # Jailbreak benefits from seeing all internal operations
      jailbreak:
        includeInAttack: true
        maxSpans: 100
      # Crescendo focuses on guardrail decisions
      crescendo:
        includeInAttack: true
        spanFilter:
          - '*guardrail*'
```

### Example

See the [red team tracing example](https://github.com/promptfoo/promptfoo/tree/main/examples/redteam-tracing-example) for a complete working implementation.

For more details on red team testing with tracing, see [How to Red Team LLM Agents](/docs/red-team/agents#trace-based-testing-glass-box).

## Next Steps

- Explore the [OpenTelemetry tracing example (JavaScript)](https://github.com/promptfoo/promptfoo/tree/main/examples/integration-opentelemetry/javascript)
- Explore the [OpenTelemetry tracing example (Python)](https://github.com/promptfoo/promptfoo/tree/main/examples/integration-opentelemetry/python) - uses protobuf format
- Try the [red team tracing example](https://github.com/promptfoo/promptfoo/tree/main/examples/redteam-tracing-example)
- Configure an additional exporter for your observability platform
- Add custom instrumentation for your use case
- Use traces to optimize provider performance
