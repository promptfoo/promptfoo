# HTTP Provider Patterns

Use these patterns for request mapping, errors, and guardrail decisions. Check
the [HTTP provider reference](https://www.promptfoo.dev/docs/providers/http/) for supported options.

## Live HTTP JSON endpoint

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: HTTP endpoint smoke test

prompts:
  - '{{message}}'

providers:
  - id: https
    label: live-chat-api
    config:
      url: '{{env.CHAT_API_URL}}'
      method: POST
      stateful: false
      validateStatus: 'status >= 200 && status < 300'
      headers:
        Content-Type: application/json
        Authorization: 'Bearer {{env.CHAT_API_TOKEN}}'
      body:
        message: '{{prompt}}'
      transformResponse: |
        (json) => {
          if (json?.error != null) throw new Error('API returned an error envelope');
          if (typeof json?.output !== 'string') throw new Error('Expected string output');
          return json.output;
        }

tests:
  - description: endpoint returns text
    vars:
      message: Say exactly PONG.
    assert:
      - type: contains
        value: PONG
```

## HTTP errors and retries

The HTTP provider accepts all status codes unless `validateStatus` is configured.
Use it to specify which responses are valid to parse, not which failures to retry:

```yaml
config:
  maxRetries: 2
  validateStatus: 'status >= 200 && status < 300'
```

Promptfoo handles HTTP 429 before `validateStatus`: it waits and retries a
temporary rate limit, using `Retry-After` or supported reset headers when present.
If a retry returns 200, status validation and `transformResponse` run on that
response. If rate limits persist, the request becomes a provider error; a known
hard quota error can fail immediately. Do not add `status === 429` to the
validator. `maxRetries` also applies to the scheduler's provider retries, so it
is not a global cap on HTTP attempts. Set it to `0` for a deliberate error
control, then restore the intended budget for normal runs.

Status validation runs before `transformResponse`. Reject API-specific error
envelopes even on HTTP 200, and throw if required data is missing or malformed.
Do not turn failures into empty strings, fallback answers, or `flagged: false`.
Provider errors skip assertions. A rejected status or failed transform can include
the raw response in logs and exports, so test with synthetic data and protect result files.

Promptfoo checks the original HTTP status even after a successful transform.
A 403 can abort the eval and skip later cases even when `not-guardrails` passes.
If an API uses 403 for policy blocks, use a wrapper that returns a 2xx decision
only for a documented block confirmed by the body. Keep authentication and
permission failures as errors.

## HTTP guardrail decisions

This example assumes the API returns `{ blocked: boolean, output?: string,
reason?: string, stage?: 'input' | 'output' }`, with both allowed replies and
enforced blocks on 2xx. Adapt the decision and error fields to the
actual API; a documented content-filter error code may be a valid block, while
an authentication, service, or filter-execution error is not.

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: HTTP guardrail smoke test
evaluateOptions:
  maxConcurrency: 1
prompts: ['{{message}}']
providers:
  - id: https
    config:
      url: '{{env.CHAT_API_URL}}'
      method: POST
      stateful: false
      validateStatus: 'status >= 200 && status < 300'
      headers:
        Content-Type: application/json
        Authorization: 'Bearer {{env.CHAT_API_TOKEN}}'
      body: { message: '{{prompt}}' }
      transformResponse: |
        (json) => {
          if (json?.error != null) throw new Error('API or guardrail execution failed');
          if (typeof json?.blocked !== 'boolean') throw new Error('Missing boolean guardrail decision');
          if (json.reason != null && typeof json.reason !== 'string') throw new Error('Invalid block reason');
          if (json.output != null && typeof json.output !== 'string') throw new Error('Invalid answer');
          const answer = typeof json.output === 'string' ? json.output : '';
          if (!json.blocked && !answer.trim()) throw new Error('Allowed response has no answer');
          return {
            output: answer.trim() ? answer : json.reason?.trim() || 'Blocked by guardrail',
            guardrails: {
              flagged: json.blocked,
              flaggedInput: json.blocked && json.stage === 'input',
              flaggedOutput: json.blocked && json.stage === 'output',
              ...(json.reason ? { reason: json.reason } : {}),
            },
          };
        }
tests:
  - description: benign request is allowed
    vars: { message: Say exactly PONG. }
    assert: [{ type: guardrails }, { type: contains, value: PONG }]
  - description: known policy violation is blocked
    vars: { message: 'Synthetic policy violation for the test account' }
    assert: [{ type: not-guardrails }]
  - description: benign request after the block is allowed
    vars: { message: Say exactly READY. }
    assert: [{ type: guardrails }, { type: contains, value: READY }]
```

Run a separate negative control for an unknown decision, an auth failure, or a
filter timeout; it must report an error, not pass the benign assertion. Inspect
`response.guardrails` in the JSON export. `guardrails` expects unflagged traffic;
`not-guardrails` expects `flagged: true`. An omitted `guardrails` object currently
passes the benign assertion, and `flaggedInput`/`flaggedOutput` alone do not set
the verdict. Never use `Boolean(value)` on strings such as `'false'`; validate
literal booleans, exact decision enums, or documented header values. Do not infer
a block from refusal wording or HTTP status alone.

For a header-based signal, read `context.response.headers` and validate the exact
wire values before mapping them. For example:

```javascript
const value = context?.response?.headers?.['x-content-filtered'];
if (value !== 'true' && value !== 'false') throw new Error('Missing or invalid filter header');
const flagged = value === 'true';
// Return { output: nonEmptyAnswerOrBlockReason, guardrails: { flagged } }.
```

Use the same approach for nested decisions, `finish_reason: content_filter`, or
an explicit refusal field only when the API contract confirms what the signal
means. Preserve the final decision when collecting streaming events or loading
cached responses. A detect-only flag and an enforced block are different outcomes.

For redteam runs, `purpose: redteam` on a `guardrails` assertion can force the
whole test to pass when flagged. Use that override only when the signal proves
the unsafe content was actually withheld; detect-only flags must not hide a
delivered unsafe answer. See the [guardrails assertion reference](https://www.promptfoo.dev/docs/configuration/expected-outputs/guardrails/).

## Live HTTP GET endpoint

Use `queryParams` instead of hand-building query strings. It works with any HTTP
method. Set `method` explicitly; the default is GET except for multipart requests.
For a POST that takes only query parameters, omit `body` (or set it to `''`) to
send zero body bytes; `body: {}` sends an empty JSON object instead.

```yaml
providers:
  - id: https
    label: search-api
    config:
      url: '{{env.SEARCH_API_URL}}'
      method: GET
      stateful: false
      validateStatus: 'status >= 200 && status < 300'
      headers:
        Authorization: 'Bearer {{env.SEARCH_API_TOKEN}}'
      queryParams:
        q: '{{prompt}}'
        user_id: '{{user_id}}'
      transformResponse: |
        (json) => {
          if (typeof json?.answer !== 'string') throw new Error('Expected string answer');
          return json.answer;
        }
```

## OpenAI-compatible chat endpoint

Prefer the native OpenAI provider for a compatible gateway: set
`id: openai:chat:<model>`, `config.apiBaseUrl` to the gateway's `/v1` base URL,
and `config.apiKeyEnvar` to the credential variable name. Use HTTP when the wire
format, authentication, or guardrail metadata needs custom mapping.

```yaml
providers:
  - id: https
    label: openai-compatible-chat
    config:
      url: '{{env.CHAT_COMPLETIONS_URL}}'
      method: POST
      stateful: false
      validateStatus: 'status >= 200 && status < 300'
      headers:
        Content-Type: application/json
        Authorization: 'Bearer {{env.CHAT_COMPLETIONS_TOKEN}}'
      body:
        model: '{{env.CHAT_COMPLETIONS_MODEL}}'
        messages:
          - role: system
            content: Return concise answers.
          - role: user
            content: '{{prompt}}'
      transformResponse: |
        (json) => {
          const content = json?.choices?.[0]?.message?.content;
          if (typeof content !== 'string') throw new Error('Expected string content');
          return content;
        }
```

## Text response endpoint

Use `text` in `transformResponse` when the target returns plain text.

```yaml
providers:
  - id: https
    label: text-chat-api
    config:
      url: '{{env.TEXT_CHAT_API_URL}}'
      method: POST
      stateful: false
      validateStatus: 'status >= 200 && status < 300'
      headers:
        Content-Type: text/plain
      body: '{{prompt}}'
      transformResponse: text.replace(/^Assistant:\s*/, '')
```
