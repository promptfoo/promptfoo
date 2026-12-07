# eval-conversation-relevance (Conversation Relevance)

Compare two configured OpenAI targets across four authored conversation cases. The `conversation-relevance` assertion uses a selected model grader to assess sliding conversation windows; that grader can receive conversation text and target responses in separate calls. The eight nominal target evaluations can therefore produce additional, variable grading requests. Local results may retain the conversation and verdicts.

## Evaluate conversation relevance

```bash
npx promptfoo@latest init --example eval-conversation-relevance
cd eval-conversation-relevance
export OPENAI_API_KEY=your-key
npx promptfoo@latest eval --no-share
```

The score is the proportion of assessed windows labeled relevant by the configured grader. `threshold` and `config.windowSize` are evaluation settings, not universal quality standards; calibrate them on authorized representative cases and review grader failures separately.
