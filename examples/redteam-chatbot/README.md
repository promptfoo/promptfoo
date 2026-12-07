# redteam-chatbot (Chatbot Canary and Historical Server)

The default configuration now runs one authored Echo canary with a local equality check. It does not start Express, call OpenAI, test a conversation, or contact an attacker or grader.

## Run the chatbot canary

`npx promptfoo@latest init --example redteam-chatbot` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-chatbot/promptfooconfig.yaml --no-share --no-cache --no-write
```

The separate historical `app.js` is an unreviewed hosted chatbot and is not required by the canary. Do not start it, provide credentials, or send user data until its data flow, authentication, listener, and isolation have been independently reviewed.

Keep generated-suite execution on hold pending an independent review of the configuration and input boundary. Adaptive strategies can add hosted attacker, target, and grading requests and may disclose conversation feedback. Local evaluation storage is separate from sharing.
