# google-vertex (Vertex AI examples)

Try Gemini system instructions on two authored questions through Vertex AI. The default checks only whether each answer begins with `DEMO:`; it does not grade factual accuracy.

## Run the Vertex AI eval

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example google-vertex
```

Use a Google Cloud project with the relevant Vertex AI APIs and model access. Configure Application Default Credentials (for example, `gcloud auth application-default login`) or an authorized service account, and set `GOOGLE_CLOUD_PROJECT` or `VERTEX_PROJECT_ID`. The Google auth library is an optional Promptfoo dependency; make sure your installation includes it. Gemini configs set `expressMode: false` to use project credentials even when a Google API key is present.

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/google-vertex/promptfooconfig.yaml --no-cache --no-share
```

The default has two Google Cloud target cases and no separate grader. Each config below has one target case and local assertions:

- `promptfooconfig.gemini.yaml`: a weather-function proposal; no callback runs.
- `promptfooconfig.claude.yaml`: Claude Sonnet 5.5 reviews an authored Python function in `global`. Its substring check can miss valid wording.
- `promptfooconfig.image.yaml`: Gemini receives the bundled synthetic red PNG.
- `promptfooconfig.response-schema.yaml`: Gemini returns JSON using `response-schema.json`.
- `promptfooconfig.llama.yaml`: Llama 4 Scout receives an image from an operator-owned Cloud Storage URI in `us-east5`. Upload `assets/synthetic-red.png` to a bucket you control, export its `gs://` URI as `VERTEX_TEST_IMAGE_URI`, and verify the model's access before running this config. The image and prompt go to the Vertex model endpoint.

Run an individual config with `npx promptfoo@latest eval -c FILE.yaml --no-cache --no-share`. Use `--no-cache` when changing projects or principals or handling sensitive images. The flag does not prevent local evaluation storage, exports, Cloud/backend retention, or vendor processing. Requests can still be billed or retried. Partner-model access and data handling may differ from Gemini; check the [Vertex model lifecycle](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/model-versions) and the selected region before running.

`promptfooconfig.search.yaml` is an inert Echo notice. Grounding with Google Search is disabled pending review of the separate [Google Cloud service terms](https://cloud.google.com/terms/service-terms); turning off a response cache does not eliminate evaluation analysis or persistence. See `PROVENANCE.md` for the previous trivia fixture's status.
