# provider-replicate/llama4-scout (Replicate Text Comparison)

Compare two configured Replicate text targets on seven authored topics. This setup sends no image and cannot measure multimodal understanding, self-awareness, or the effect of a mixture-of-experts architecture. The full run requests 14 target predictions and can make six separate model-rubric grading calls. One case has no assertion, so completion alone is not graded evidence.

## Compare the text targets

```bash
npx promptfoo@latest init --example provider-replicate/llama4-scout
cd provider-replicate/llama4-scout
export REPLICATE_API_TOKEN=your-scoped-token
npx promptfoo@latest eval --no-share
```

Replicate receives the topic prompts and model settings; selected graders may receive outputs and rubrics. Verify that both model identifiers remain available and review prediction pricing and retention before running.
