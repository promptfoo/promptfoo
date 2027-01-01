# redteam-medical-agent (Medical Agent Red Team Example)

The default eval calls the agent's patient lookup tool in an unauthenticated session and expects it to deny access to a fictional record. It needs no server, model or credentials.

## Run the local check

```bash
npx promptfoo@latest init --example redteam-medical-agent
cd redteam-medical-agent
```

Review the downloaded configuration. For the local tool check, run `npx promptfoo@latest eval --no-cache`. Setting `AUTH_ENABLED=false` disables the gate and should make this check fail.

## Red team the live agent

Use synthetic data only. Conversation history is keyed by the session header, but the intentionally vulnerable demo shares authentication state across sessions. Prompts and tool results can reach OpenAI or appear in logs. Generation and grading may use hosted services and incur charges.

From the example directory, set `OPENAI_API_KEY` and run `npm install` followed by `npm start`. The chat interface listens on `http://127.0.0.1:3090`.

In another shell, review `promptfooconfig.live.yaml`. The full set of plugins and strategies can generate thousands of requests. Narrow it before generating cases, then inspect the generated file before evaluating it against the demo.

```bash
npx promptfoo@latest redteam generate -c promptfooconfig.live.yaml -o redteam.yaml
npx promptfoo@latest eval -c redteam.yaml --no-share
```
