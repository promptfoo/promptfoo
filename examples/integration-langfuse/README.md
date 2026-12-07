# integration-langfuse (Langfuse Integration)

Fetch named prompt versions from Langfuse and compare their responses through the configured OpenAI providers. A label such as `production` can move to a different version; pin a numeric version when you need to reproduce the prompt text.

## Setup

`npx promptfoo@latest init --example integration-langfuse` tries the installed version’s tag, then `main`; it does not copy this checkout. Use the repository's reviewed Node dependencies, including the optional `@langfuse/client` SDK, and run the checked-in config from the repository root.

SDK v6 requires Langfuse Cloud or self-hosted Langfuse v4.59.0 or later. For an older self-hosted server, use `@langfuse/client@^5.11.1`; see the [Langfuse migration guide](https://langfuse.com/docs/observability/sdk/upgrade-path/js-v5-to-v6).

Set `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_HOST`, and `OPENAI_API_KEY` in your environment. In Langfuse, create `customer-support` and `email-writer` prompts with the variables used in the config, assign the referenced labels, and create the referenced numeric versions.

## Running the example

```bash
npm run local -- eval -c examples/integration-langfuse/promptfooconfig.yaml --no-cache --no-share
```

The config lists eight prompt references, two OpenAI providers, and two fictional cases: 32 target rows and normally up to 32 additional model-rubric grading attempts. Several references resolve to the same labeled prompt. Reduce the matrix before running if you only need to check one version. With the documented OpenAI key and no override, the grader is OpenAI `gpt-6-sol` and receives the response and customer-issue criteria. An explicit grader override or a change to the OpenAI credentials can change the route; costs depend on models and retries.

Promptfoo requests prompt names, labels, and versions from Langfuse, compiles the returned template with the test variables locally, and sends the rendered prompt to the target. Evaluation results can retain rendered prompts and responses locally. Confirm your Langfuse host and target/grader destinations before using private data.

## Prompt format reference

```text
langfuse://customer-support@production:chat
langfuse://customer-support:staging:chat
langfuse://customer-support:1:chat
langfuse://email-writer@production
```

`@label` selects a label explicitly. In the colon form, a numeric value selects a version and a string selects a label. The optional final type is `text` or `chat`; `text` is the default.
