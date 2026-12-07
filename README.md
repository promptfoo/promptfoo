# Promptfoo: LLM evals & red teaming

<p align="center">
  <a href="https://npmjs.com/package/promptfoo"><img src="https://img.shields.io/npm/v/promptfoo" alt="npm"></a>
  <a href="https://npmjs.com/package/promptfoo"><img src="https://img.shields.io/npm/dm/promptfoo" alt="npm"></a>
  <a href="https://github.com/promptfoo/promptfoo/actions/workflows/main.yml"><img src="https://img.shields.io/github/actions/workflow/status/promptfoo/promptfoo/main.yml" alt="GitHub Workflow Status"></a>
  <a href="https://github.com/promptfoo/promptfoo/blob/main/LICENSE"><img src="https://img.shields.io/github/license/promptfoo/promptfoo" alt="MIT license"></a>
  <a href="https://discord.gg/gHPS9jjfbs"><img src="https://img.shields.io/discord/1146610656779440188?logo=discord&label=promptfoo" alt="Discord"></a>
</p>

<p align="center">
  <code>promptfoo</code> is a CLI and library for evaluating model responses and running red-team tests against LLM-based apps.
</p>

<p align="center">
  <a href="https://www.promptfoo.dev">Website</a> ·
  <a href="https://www.promptfoo.dev/docs/getting-started/">Getting Started</a> ·
  <a href="https://www.promptfoo.dev/docs/red-team/">Red Teaming</a> ·
  <a href="https://www.promptfoo.dev/docs/">Documentation</a> ·
  <a href="https://discord.gg/gHPS9jjfbs">Discord</a>
</p>

> Promptfoo is now part of OpenAI. Promptfoo remains open source and MIT licensed. Read the [company update](https://www.promptfoo.dev/blog/promptfoo-joining-openai/).

## Quick Start

```sh
npm install -g promptfoo
promptfoo init --example getting-started
```

Also available via `brew install promptfoo` or `npx promptfoo@latest`. npm and npx require Node.js 22.x from 22.22.2, 24.x from 24.15.0, or 26 or later; npx downloads and caches the package if it is not already available.

Most LLM providers require an API key. Set yours as an environment variable:

```sh
export OPENAI_API_KEY='YOUR_OPENAI_API_KEY'
```

Run an eval and view results:

```sh
cd getting-started
promptfoo eval --no-share
promptfoo view
```

The starter sends two test prompts to each of two OpenAI models (four target requests on an uncached run). OpenAI receives the rendered prompts, and API charges may apply. Promptfoo stores results locally; `--no-share` disables result sharing, not provider requests or other network activity. Review the [telemetry](https://www.promptfoo.dev/docs/configuration/telemetry/) and [sharing](https://www.promptfoo.dev/docs/usage/sharing/) settings for your workflow.

> **See [Getting Started](https://www.promptfoo.dev/docs/getting-started/) (evals) or [Red Teaming](https://www.promptfoo.dev/docs/red-team/) (vulnerability scanning) for more!**

## What can you do with Promptfoo?

- **Test your prompts and models** with [automated evaluations](https://www.promptfoo.dev/docs/getting-started/)
- **Probe LLM apps for weaknesses** with [red teaming](https://www.promptfoo.dev/docs/red-team/) and vulnerability scanning
- **Compare models** side-by-side (OpenAI, Anthropic, Azure, Bedrock, Ollama, and [more](https://www.promptfoo.dev/docs/providers/))
- **Automate checks** in [CI/CD](https://www.promptfoo.dev/docs/integrations/ci-cd/)
- **Review pull requests** for potential LLM-related security issues with [code scanning](https://www.promptfoo.dev/docs/code-scanning/)
- **Share reviewed results** with your team

Red-team generators and model graders can receive application context, test inputs, or responses; some plugins require hosted services. Code scans normally allow the hosted service to request repository files beyond a pull request diff. Direct CLI `--diffs-only` skips that filesystem bridge but still sends the diff and repository metadata. Check recipients and retention before using private data.

Here's what it looks like in action:

<img src="site/static/img/claude-vs-gpt-example@2x.png" alt="prompt evaluation matrix - web viewer" width="700">

It works on the command line too:

<img src="https://www.promptfoo.dev/img/docs/self-grading.gif" alt="promptfoo command line" width="700">

It also can generate [security vulnerability reports](https://www.promptfoo.dev/docs/red-team/):

<img src="https://www.promptfoo.dev/img/redteam-vulnerability-report-hero@2x.png" alt="gen ai red team" width="700">

## Why Promptfoo?

- **Local orchestration**: Run evals from the CLI or library, with live reload and caching
- **Provider choice**: Use local models or send prompts to configured hosted targets and graders
- **Integrations**: Connect supported APIs or write a custom provider
- **Results**: Compare outputs and assertion scores across runs
- **Open source**: MIT licensed, with an active community

## Learn More

- [Examples and source-checkout workflow](examples/README.md)
- [Getting Started](https://www.promptfoo.dev/docs/getting-started/)
- [Full Documentation](https://www.promptfoo.dev/docs/intro/)
- [Red Teaming Guide](https://www.promptfoo.dev/docs/red-team/)
- [CLI Usage](https://www.promptfoo.dev/docs/usage/command-line/)
- [Node.js Package](https://www.promptfoo.dev/docs/usage/node-package/)
- [Supported Models](https://www.promptfoo.dev/docs/providers/)
- [Code Scanning Guide](https://www.promptfoo.dev/docs/code-scanning/)

## Contributing

We welcome contributions! Check out our [contributing guide](https://www.promptfoo.dev/docs/contributing/) to get started.

Join our [Discord community](https://discord.gg/gHPS9jjfbs) for help and discussion.

<a href="https://github.com/promptfoo/promptfoo/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=promptfoo/promptfoo" />
</a>
