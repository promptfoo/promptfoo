# azure/claude (Claude on Azure)

Compare three deployed Claude routes on three explanation prompts. The bundled hosts use the reserved `azure-deployment.example.invalid` placeholder; replace each `apiHost` and deployment ID with the endpoint and deployment you control before running.

## Review the Azure Claude routes

Hold `npx promptfoo@latest init --example azure/claude` for release 0.126.0: the released configuration uses unverified Azure hosts rather than the reserved placeholders in this checkout. With the [source-checkout prerequisites](../../README.md) installed, run the checked-in configuration from the repository root instead.

```bash
export AZURE_API_KEY=your_azure_key
export OPENAI_API_KEY=your_openai_key
npm run local -- eval -c examples/azure/claude/promptfooconfig.yaml --grader openai:responses:gpt-6-luna --no-cache --no-share
```

The configuration requests Opus 5, Sonnet 5, and Haiku 4.5. Availability and API-version support depend on your Azure deployment. An uncached run normally makes nine Azure target requests and nine separate OpenAI GPT-6 Luna rubric-grading requests. Azure receives the explanation prompts; OpenAI receives each answer and grading criterion. Results can persist locally. Configure a different explicit grader if those recipients do not fit your data policy.

Opus 5 and Sonnet 5 reject `temperature`, `top_p`, and `top_k`. The example uses `azure:chat`; see the [Azure Claude provider documentation](https://www.promptfoo.dev/docs/providers/azure/#using-claude-models) for the separate Anthropic Messages route and its thinking controls.
