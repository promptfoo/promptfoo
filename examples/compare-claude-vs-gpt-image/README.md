# compare-claude-vs-gpt-image (Image Analysis)

A trusted local prompt function formats one authored red PNG for Anthropic Claude Haiku 4.5 and OpenAI GPT-6 Luna. The local assertion requires the exact answer `red`; it checks this simple response, not general image understanding.

## Compare the image-capable routes

Hold `npx promptfoo@latest init --example compare-claude-vs-gpt-image` for release 0.126.0: the released image matrix is not the authored two-target fixture. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root instead.

```bash
export ANTHROPIC_API_KEY=your_anthropic_key
export OPENAI_API_KEY=your_openai_key
npm run local -- eval -c examples/compare-claude-vs-gpt-image/promptfooconfig.yaml --no-cache --no-share
```

An uncached run sends the PNG and question once to Anthropic and once to OpenAI. There is no separate grader call. OpenAI's `store: false` setting does not prevent Promptfoo from retaining local evaluation results.

To add Amazon Bedrock Claude Sonnet 4.6 and Google's Gemini 3.8 Flash, configure AWS access and `GOOGLE_API_KEY` or `GEMINI_API_KEY`, then run:

```bash
npm run local -- eval -c examples/compare-claude-vs-gpt-image/promptfooconfig.comparison.yaml --no-cache --no-share
```

The comparison sends the same PNG and question to all four services. Retries and reruns can add requests. The older `prompt.js` and `prompt.py` helpers are not loaded by either configuration.
