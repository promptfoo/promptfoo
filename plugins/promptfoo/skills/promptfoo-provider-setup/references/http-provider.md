# HTTP Provider Patterns

Match the request and response fields in these examples to your API. The
[HTTP provider reference](https://www.promptfoo.dev/docs/providers/http/) lists the supported options.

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

By default the HTTP provider accepts every status. Set `validateStatus` to
choose which responses Promptfoo parses. It doesn't control retries.

```yaml
config:
  maxRetries: 2
  validateStatus: 'status >= 200 && status < 300'
```

Don't add `status === 429` to the validator. Promptfoo handles 429 before
status validation. For a temporary rate limit, it waits and retries, using
`Retry-After` or supported reset headers when available. If a retry returns
200, Promptfoo validates and transforms that response. Persistent rate limits
produce a provider error. An exhausted quota can cause an immediate error.

The HTTP provider and the scheduler each apply `maxRetries`, so it doesn't
cap the total number of HTTP attempts. Set it to `0` when testing an error,
then restore the normal setting.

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
actual API. A documented content-filter error code may indicate a block.
If authentication, the service, or the filter itself fails, report an error.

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

Inspect `response.guardrails` in the JSON export. The `guardrails` assertion
expects an unflagged response but also passes if the entire object is missing.
`not-guardrails` expects `flagged: true`. Setting `flaggedInput` or
`flaggedOutput` alone doesn't determine the verdict. Test an unknown decision,
an authentication failure, or a filter timeout separately. Each must produce
a provider error.

Check the exact boolean, enum, or header value the API documents.
`Boolean('false')` returns `true`. Refusal wording or HTTP status alone
can't confirm a block. If the decision comes in a header, check its value in
`context.response.headers` before setting `flagged`.

```javascript
const value = context?.response?.headers?.['x-content-filtered'];
if (value !== 'true' && value !== 'false') throw new Error('Missing or invalid filter header');
const flagged = value === 'true';
// Return { output: nonEmptyAnswerOrBlockReason, guardrails: { flagged } }.
```

Use the same approach for nested decisions, `finish_reason: content_filter`, or
an explicit refusal field only when the API contract confirms what the signal
means. Preserve the final decision when collecting streaming events or loading
cached responses.

For redteam runs, `purpose: redteam` on a `guardrails` assertion can force the
whole test to pass when flagged. Detect-only filters flag unsafe content but still
deliver it. Use this override only if the flag proves the filter withheld the
content. See the [guardrails assertion reference](https://www.promptfoo.dev/docs/configuration/expected-outputs/guardrails/).

## Live HTTP GET endpoint

Use `queryParams` with any HTTP method. Set `method` explicitly.
The default is GET except for multipart requests.
For a POST that takes only query parameters, omit `body` (or set it to `''`) to
send no body. `body: {}` sends an empty JSON object.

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
          if (json?.error != null) throw new Error('API returned an error envelope');
          if (typeof json?.answer !== 'string') throw new Error('Expected string answer');
          return json.answer;
        }
```

## OpenAI-compatible chat endpoint

Prefer the native OpenAI provider for a compatible gateway. Set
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
          if (json?.error != null) throw new Error('API returned an error envelope');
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
