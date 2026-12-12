---
sidebar_label: Configuring Inference
description: Red team LLM inference security by monitoring usage limits and configuring remote generation.
---

# Configuring Inference

Promptfoo uses models to generate probes and grade responses. Use of the open-source red teaming service is subject to Promptfoo’s [privacy policy](https://www.promptfoo.dev/privacy/).

By default, `redteam generate` uses the Promptfoo API to generate tests from the [application details](/docs/red-team/quickstart/#provide-application-details) you enter in the UI or the [purpose](/docs/red-team/configuration/#purpose) you set in YAML.

`redteam run` generates tests, sends probes to your target, and grades the responses. You can view the results in the local UI.

Each request to your target during a red team eval counts as a probe. Internal generation and grading calls do not count as probes. When you reach your probe limit, you may see a warning or an error that prevents further cloud inference.

## Managing Your Own Inference

For plugins that support local generation, first disable remote generation. Then configure your own [provider](/docs/red-team/configuration/#providers) or set `OPENAI_API_KEY`. Probe limits still apply.

## Disabling Remote Generation

Set [`PROMPTFOO_DISABLE_REMOTE_GENERATION=1`](/docs/usage/command-line/#environment-variables) to disable Promptfoo-hosted generation. Your configured providers can still make network requests.

```bash
PROMPTFOO_DISABLE_REMOTE_GENERATION=1 npx promptfoo@latest redteam generate -c promptfooconfig.yaml
```

If you only changed the environment variable, add `--force` to regenerate tests from an unchanged config.

[Plugins that require remote generation](/docs/red-team/plugins/) can leave you with an empty test suite even when the command exits successfully. Check the generation report or add `--strict` to fail the command when a plugin generates no tests.

## Configuring a Custom Provider

`redteam.provider` selects the model for local generation. Setting it alone can still send your application purpose to the Promptfoo API. To generate probes with [Ollama](/docs/providers/ollama/), add this to your config and run the command above with `PROMPTFOO_DISABLE_REMOTE_GENERATION=1`.

```yaml
redteam:
  provider: ollama:chat:llama3.3
```

Promptfoo also uses this provider for model grading unless you [override the grader](/docs/red-team/troubleshooting/grading-results/#overriding-the-grader) with `defaultTest.options.provider`. The top-level `targets` list specifies the systems under test.

## Enterprise Solutions

For enterprise users with high-volume needs, [contact us](https://www.promptfoo.dev/contact/) to discuss custom inference plans.

Promptfoo Enterprise also supports a fully-airgapped, on-premise solution where inference can be entirely managed internally.
