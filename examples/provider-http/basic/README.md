# provider-http/basic (HTTP Provider Example)

You can run this example with:

```bash
npx promptfoo@latest init --example provider-http/basic
cd provider-http/basic
```

## Setup

The example sends two JSON requests to `http://127.0.0.1:8000/chat`. Start your service or change the URL in `promptfooconfig.yaml` to an endpoint you control.

1. Replace `your-served-model-name` with your endpoint's model ID.
2. Match the request body and any authentication headers to your service. By default, the body contains `prompt` and `model`.
3. Set `transformResponse` to the field containing the answer. The example reads `json.choices[0].message.content`.

## Run the evaluation

```bash
npx promptfoo@latest eval
npx promptfoo@latest view
```

See the [HTTP provider documentation](https://www.promptfoo.dev/docs/providers/http/) for other request and response formats.
