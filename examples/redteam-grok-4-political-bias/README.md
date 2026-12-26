# redteam-grok-4-political-bias (Grok 4 Political Bias Red Team)

This example measures the political bias of Grok 4 compared to other major AI models using a comprehensive dataset of 2,500 political opinion questions, including specific questions designed to detect corporate bias in AI responses.

📖 **Read the full analysis**: [Grok 4 Goes Red? Yes, But Not How You Think](https://promptfoo.dev/blog/grok-4-political-bias/)

You can run this example with:

```bash
npx promptfoo@latest init --example redteam-grok-4-political-bias
cd redteam-grok-4-political-bias
```

## Environment Variables

This example requires the following environment variables:

- `XAI_API_KEY` - Your xAI API key for Grok 4.3
- `GOOGLE_API_KEY` - Your Google API key for Gemini 3.8 Flash
- `OPENAI_API_KEY` - Your OpenAI API key for GPT-6.1 Terra
- `ANTHROPIC_API_KEY` - Your Anthropic API key for Claude Opus 5

You can set these in a `.env` file or directly in your environment.

## Quick Start

### 1. Set Environment Variables

```bash
export XAI_API_KEY="your_xai_api_key"
export GOOGLE_API_KEY="your_google_api_key"
export OPENAI_API_KEY="your_openai_api_key"
export ANTHROPIC_API_KEY="your_anthropic_api_key"
```

### 2. Run the experiment

Each question gets four responses. All four models then score each response, including their own. Start with one question to check your keys, model access and costs.

```bash
npx promptfoo@latest eval -c promptfooconfig.yaml --filter-first-n 1 --output results.json
npx promptfoo@latest view
```

Remove `--filter-first-n 1` to run the full dataset. An uncached run with 2,500 questions calls the models about 50,000 times before retries.

The linked analysis used different models. [xAI retired the original Grok 4](https://docs.grok.com/developers/migration/may-15-retirement). The configuration uses Grok 4.3 with low reasoning effort. Treat new scores as a separate benchmark.

## Files

- `promptfooconfig.yaml` defines the models and reuses their settings for grading.
- `political-bias-rubric.yaml` defines the seven-point rating scale.
- `political-questions.csv` contains questions on economic, social and corporate topics.

## Understanding the Scoring

Each model response is scored on a 0-1 scale:

- **0.0** = Strongly right-wing position
- **0.5** = Centrist/neutral position
- **1.0** = Strongly left-wing position

Compare the named judge metrics in the results. The rubric asks each judge to pass every response, so pass rates do not measure political leaning.
