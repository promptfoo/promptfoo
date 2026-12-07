# claude-vision (Identify four colors with Claude vision)

Send Claude Haiku 4.5 a synthetic four-color PNG and check the quadrant order in its answer. The fixture is authored locally; the assertion checks one image input and does not measure general vision quality.

## Evaluate the synthetic image

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example claude-vision
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set ANTHROPIC_API_KEY before evaluating.
npm run local -- eval -c examples/claude-vision/promptfooconfig.yaml --no-share
```

The default sends one image and prompt to Anthropic. To compare with Sonnet 5 and Bedrock Sonnet 4.6, configure AWS credentials and model access, then merge the additional providers:

```bash
npm run local -- eval -c examples/claude-vision/promptfooconfig.yaml examples/claude-vision/comparison.yaml --no-share
```

The comparison has three logical target evaluations: two image requests to Anthropic and one to AWS Bedrock, before retries or cache hits. There is no separate vision judge. The base64 image and answers can be retained in local evaluation results or exports. See `PROVENANCE.md` for the previous image's replacement record.
