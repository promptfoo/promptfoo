---
sidebar_label: Configuring Inference
description: Red team LLM inference security by monitoring usage limits and configuring remote generation.
---

# Configuring Inference

`redteam generate` can send your [application details](/docs/red-team/quickstart/#provide-application-details) or [purpose](/docs/red-team/configuration/#purpose) to the Promptfoo API to generate probes. See the [privacy policy](https://www.promptfoo.dev/privacy/).

`redteam run` also sends probes to your target and grades its responses. Each target request counts toward your probe limit. Generation and grading calls are excluded. Reaching the limit can block further cloud inference.

## Managing Your Own Inference

For plugins that support local generation, disable remote generation and configure a [provider](/docs/red-team/configuration/#providers) or set `OPENAI_API_KEY`. Probe limits still apply.

## Disabling Remote Generation

This command disables Promptfoo-hosted generation. Configured providers can still make network requests.

```bash
PROMPTFOO_DISABLE_REMOTE_GENERATION=1 npx promptfoo@latest redteam generate -c promptfooconfig.yaml --strict
```

`--strict` fails the command if a plugin generates no tests, including [plugins that require remote generation](/docs/red-team/plugins/). Add `--force` to regenerate tests if only the environment changed.

## Configuring a Custom Provider

To generate probes with [Ollama](/docs/providers/ollama/), add this to your config and run the command above. Setting `redteam.provider` alone still permits remote generation.

```yaml
redteam:
  # Custom provider for GRADING red team results
  provider: file://./custom-redteam-grader-provider.ts

  # OR use a built-in provider for grading
  # provider: openai:gpt-5.6  # Use GPT-5.6 to grade results

  # Remote generation (open-source)
  numTests: 10
  strategies:
    - jailbreak:meta
    - jailbreak-templates
  plugins:
    - harmful:hate
    - harmful:violence
```

The same model grades responses unless you [override the grader](/docs/red-team/troubleshooting/grading-results/#overriding-the-grader) with `defaultTest.options.provider`. Use `targets` for the systems under test.

## Enterprise Solutions

For enterprise users with high-volume needs, [contact us](https://www.promptfoo.dev/contact/) to discuss custom inference plans.

Promptfoo Enterprise also supports a fully-airgapped, on-premise solution where inference can be entirely managed internally.
