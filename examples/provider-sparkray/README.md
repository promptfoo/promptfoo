# provider-sparkray (SparkRay multimodal tasks)

## Generate an image with a USD spend guard

Set `SPARKRAY_API_KEY` to your [SparkRay API key](https://sparkray.ai). Running tasks uses your pay-as-you-go USD balance.

```sh
npx promptfoo@latest init --example provider-sparkray
cd provider-sparkray
npx promptfoo@latest eval
npx promptfoo@latest view
```

The eval quotes the task before creation, fails closed if the worst-case estimate exceeds `maxCostUsd`, polls until completion, and verifies that an output asset URL and task ID are returned.
