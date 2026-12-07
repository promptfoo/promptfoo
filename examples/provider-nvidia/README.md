# provider-nvidia (NVIDIA NIM)

Compare three NVIDIA-hosted text targets on two authored summarization cases. NVIDIA receives the input text and settings; the six target responses are checked with local keyword assertions, with no separate model grader. These checks do not establish summary accuracy or comparative model quality.

## Compare the NVIDIA targets

```bash
npx promptfoo@latest init --example provider-nvidia
cd provider-nvidia
export NVIDIA_API_KEY=your-scoped-key
npx promptfoo@latest eval --no-share
```

Review current model availability and pricing in the [NVIDIA provider guide](https://promptfoo.dev/docs/providers/nvidia/). Local evaluation results can retain the summaries.
