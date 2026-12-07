# provider-watsonx (IBM WatsonX Model Comparison)

Compare three models through IBM watsonx.ai on two short questions. The local checks look for `Paris` or `4`; they do not assess overall answer quality.

## Set up watsonx.ai access

```bash
npx promptfoo@latest init --example provider-watsonx
cd provider-watsonx
```

Install the optional SDKs in the example directory. Keep `ibm-cloud-sdk-core` pinned to the security-fixed version:

```bash
npm install promptfoo @ibm-cloud/watsonx-ai@^1.7.16
npm install --save-exact ibm-cloud-sdk-core@5.6.2
```

For Yarn, also configure the root `resolutions` entry in the [WatsonX installation guide](https://www.promptfoo.dev/docs/providers/watsonx/#installation). Set `WATSONX_AI_PROJECT_ID` and either `WATSONX_AI_APIKEY` for IAM authentication or `WATSONX_AI_BEARER_TOKEN` for bearer authentication. Verify the project, region, model availability, and service destination; the adapter defaults to IBM's US South endpoint.

```bash
npx promptfoo eval --no-share
```

The matrix has six uncached IBM target rows and no separate grader. IBM receives the prompts; results and caches may be retained locally. `--no-share` disables automatic Cloud sharing.
