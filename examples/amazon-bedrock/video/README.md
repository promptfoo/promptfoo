# amazon-bedrock/video (Amazon Bedrock Video Examples)

This directory preserves two configurations for asynchronous Bedrock video generation. They can create billable jobs and write output to an S3 bucket; neither configuration is a local preview.

## Status

- `promptfooconfig.nova-reel.yaml` is historical. Amazon Nova Reel reached end of life on September 30, 2026. Do not run it as a current Bedrock model or treat an accepted configuration as evidence that the service still supports it.
- `promptfooconfig.luma-ray.yaml` describes a separate Luma Ray route. Its current model availability, region, account access, request format, pricing, and output-bucket permissions must be verified with AWS before use. It is not a replacement for Nova Reel merely because both produce video.

See the [Amazon Bedrock model lifecycle](https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle.html) and the current model's API documentation. Use an existing private test bucket and least-privilege permissions for the specific model, invocation, and output prefix; verify the actual resource ARN formats in AWS documentation instead of copying speculative IAM policies.

For inspection only, copy the example with:

```bash
npx promptfoo@latest init --example amazon-bedrock/video
cd amazon-bedrock/video
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../../README.md#run-the-checked-in-version).

Do not submit a video job until its destination, budget, storage retention, and cleanup plan have been reviewed. A successful request or output file does not establish video quality.
