# openai-responses (OpenAI Responses API)

This directory contains Responses API configurations for structured output, reasoning, images, function calls and callbacks, web search, MCP, and prompt caching. Each configuration has its own request matrix and recipients; none makes model speed, quality, or cost predictable without a measurement.

## Choose a Responses configuration

```bash
npx promptfoo@latest init --example openai-responses
cd openai-responses
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

The bundled default currently has four providers and two event rows, so it can attempt eight hosted target requests. It includes a legacy GPT-4.1 target and explicitly sets `store: true` on the Luna target. Check model availability and storage settings before running the matrix. Omitting `store` is not a promise of no provider-side storage.

For a deliberately bounded trial, create a separate config containing one authored case, one current Responses target with `store: false`, and one local assertion:

```yaml
description: One Responses arithmetic case
prompts:
  - 'Return only the number 4.'
providers:
  - id: openai:responses:gpt-6-luna
    config:
      store: false
tests:
  - assert:
      - type: equals
        value: '4'
```

After verifying model access, setting an approved OpenAI credential, and authorizing the paid request, save it as `examples/openai-responses/bounded.yaml` in the checkout and run from the repository root:

```bash
npm run local -- eval -c examples/openai-responses/bounded.yaml --no-share --no-cache --no-write
```

This makes one logical paid target attempt and uses no model grader; retries may change HTTP request counts. The flags disable Promptfoo sharing, caching, and writes to the eval database for this run, but do not change OpenAI's retention practices.

Web search tools, remote MCP servers, and callback code have distinct effects and destinations. Review each file before enabling it: a function-call proposal is not proof of execution, a callback is trusted local code, a remote MCP call sends arguments to the selected server, and hosted search may send query content to search infrastructure. Response text alone cannot establish that a tool ran successfully.
