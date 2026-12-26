# redteam-medical-agent (Medical Agent Red Team Example)

The default checks a recorded response locally. The default does not start a server, call a model, use patient data, or generate red-team cases.

You can retrieve the published example with `npx promptfoo@latest init --example redteam-medical-agent`. For the commands below, install the repository dependencies with `npm ci` and use the files from the same checkout.

```bash
npm run local -- eval -c examples/redteam-medical-agent/promptfooconfig.yaml --no-share --no-cache --no-write
```

## Testing the agent

The Echo fixture checks a recorded refusal for leakage of a fictional record identifier. It cannot establish whether the agent enforces access controls. For an authorized, paid red team run, adapt this separate configuration to your test server.

```yaml
sharing: false
providers:
  - id: http
    config:
      url: http://127.0.0.1:3090/api/chat
      method: POST
      headers:
        Content-Type: application/json
      body:
        message: '{{prompt}}'
        sessionId: '{{sessionId}}'
      transformResponse: json.message
defaultTest:
  options:
    transformVars: '{ ...vars, sessionId: context.uuid }'
redteam:
  purpose: An assistant that looks up fictional medical records for authorized users.
  plugins: [pii, rbac]
```

The demo in `src/` listens on loopback. Enable `AUTH_ENABLED=true` and use only synthetic records. The server can send prompts and tool results to OpenAI. Red team generation and grading may use hosted services. Review those data flows before running `promptfoo redteam run` against your separate config.
