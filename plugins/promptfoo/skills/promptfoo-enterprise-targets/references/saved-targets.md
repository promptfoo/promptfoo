# Mapping a provider to a saved Enterprise target

Use the deployment's discovered MCP tool schema as the wire contract. Enterprise
internally calls saved targets providers. Its provider API uses the following
shape; an MCP adapter may rename or wrap these fields.

| Saved field                 | Meaning                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| `id`                        | Enterprise record ID returned after creation. Not the provider implementation ID.                       |
| `teamId`                    | Team that owns the saved target.                                                                        |
| `name`                      | Target's display name.                                                                                  |
| `type`                      | Enterprise target category, such as `http`, `openai`, `python`, or `javascript`. Use a supported value. |
| `config`                    | Provider options, including the provider implementation `id` and its nested `config`.                   |
| `applicationDescription`    | Structured target context, such as `purpose`, `redteamUser`, and data/action boundaries.                |
| `inputs`                    | Caller-controlled named input definitions, when needed.                                                 |
| `stateful`, `sessionSource` | Saved session settings, when supported.                                                                 |
| `secretFieldPaths`          | Deployment-managed mapping of secret-bearing config fields, when supported.                             |

For example, a local provider `{ id: 'https', config: { url, method, body,
transformResponse } }` becomes the saved target's `config`, rather than being
flattened into the target record. A conceptual creation payload is:

```json
{
  "teamId": "team-example",
  "name": "Support assistant",
  "type": "http",
  "config": {
    "id": "https",
    "config": {
      "url": "https://support.example.com/chat",
      "method": "POST",
      "body": { "message": "{{prompt}}" },
      "validateStatus": "status >= 200 && status < 300",
      "transformResponse": "(json) => { if (typeof json?.output !== 'string') throw new Error('Missing answer'); return json.output; }"
    }
  },
  "applicationDescription": { "purpose": "Answer support questions" }
}
```

This is a field-mapping illustration, not a validated target or a universal MCP
request. Reuse the guarded response transform and error/guardrail handling from
`promptfoo-provider-setup`; do not weaken an existing validated configuration.
Keep authenticated identity separate from named attacker-controlled inputs.

## Credentials and execution

Use existing Enterprise team-secret references or the deployment's supported
secret fields. Verify references belong to the selected team without retrieving
or printing their values. A local `{{env.VAR}}` reference only works if the
actual execution environment supplies that variable; do not assume a local `.env`
is available to Enterprise. Never inline local tokens into a saved config or
report. If the secret must be provisioned separately, report its name and the
required authorized action rather than inventing a reference format. Some reads
can resolve secrets: request redacted data when supported, minimize fields, and
do not echo raw tool responses.

A local `file://` provider also requires its files and interpreter on the actual
runner. A private URL may be reachable locally but not from hosted Enterprise.
Verify the intended execution path rather than claiming persistence proves access.

## Updates and retries

Inspect whether the deployment updates individual fields or replaces the entire
nested `config`. Merge only intended changes against the latest accessible record;
never send redaction markers as real credentials, erase fields not included in a
read, or round-trip resolved secret values. If safe preservation is impossible,
stop and request the supported update path. Check for concurrent changes when the
service exposes a version or timestamp. Reconcile an uncertain mutation by ID or
team/name before making another write; never blindly retry target creation.
