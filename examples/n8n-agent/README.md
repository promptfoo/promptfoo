# n8n-agent (n8n AI Agent Evaluation)

Send three authored requests to a webhook-triggered n8n workflow and check its
responses locally. The workflow may call models, services, or tools of its
own; use a test workflow that cannot change production data.

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate it with a credential. This command retrieves the release only for inspection:

```bash
npx promptfoo@latest init --example n8n-agent
```

## Prerequisites

1. A self-hosted n8n instance with a webhook-triggered workflow
2. An AI agent workflow that accepts messages and returns responses

## Setup

1. Create an n8n workflow with a Webhook trigger node
2. Add your AI agent logic (e.g., AI Agent node, OpenAI node)
3. Configure the workflow to return the agent's response
4. Replace the reserved placeholder in `promptfooconfig.yaml` with a verified
   HTTPS webhook URL you control. The bearer credential and test messages will
   be sent to that origin initially. Use a webhook that does not redirect; the
   provider does not pin a redirected request to the original origin, and a
   redirect can forward the message body elsewhere:

```yaml
providers:
  - id: n8n:https://n8n.example.invalid/webhook/your-agent-id
```

### Environment Variables

Set `N8N_API_KEY` to a credential dedicated to this webhook. If the webhook is
unauthenticated, remove the Authorization header from the config.

## Running the Example

```bash
npm run local -- eval -c examples/n8n-agent/promptfooconfig.yaml --no-share
```

Run this from the repository root after the [checkout setup](../README.md#run-the-checked-in-version) and after replacing the placeholder in the checked-in config with the verified test webhook.

## Configuration Options

- `url`: Webhook URL (alternative to specifying in provider path)
- `method`: HTTP method (default: `POST`); `GET` sends rendered body fields as query parameters
- `headers`: Additional request headers
- `body`: Custom request body template with Nunjucks support; prefer object form for JSON payloads
- `transformResponse`: JavaScript expression to extract output
- `sessionHeader`: Request header name for the session ID
- `sessionParser`: JavaScript expression to extract a session ID
- `sessionField`: Request body field for a supplied session ID

For multi-turn runs, pass `sessionId` in test variables or use a multi-turn strategy so sessions
remain scoped to one conversation. Keep webhook credentials in environment-backed headers rather
than embedding them in webhook URLs. The provider uses a fingerprinted display ID and skips
response caching so tokenized URLs and session-bearing requests do not enter response-cache
diagnostics or storage; URLs still remain in configuration and outbound requests.

## Response Formats

The provider automatically handles common n8n response formats:

```javascript
{ "output": "Response text" }
{ "response": "Agent response" }
{ "message": { "content": "Hello" } }
[{ "json": { "output": "Result" } }]
```

For custom formats, use `transformResponse`:

```yaml
config:
  transformResponse: 'json.data.agentMessage'
```

The three checks do not inspect downstream workflow effects or establish
response quality. There is no separate model grader in the default config.
The workflow and its downstream services can incur charges; retries or reruns can add calls.
Workflow-provided tool metadata is a report, not independent evidence that a
tool ran. Response data may be retained in Promptfoo results or exports.
`--no-share` disables Cloud sharing for this run; it does not remove local results.

See the [n8n provider documentation](https://www.promptfoo.dev/docs/providers/n8n/).
